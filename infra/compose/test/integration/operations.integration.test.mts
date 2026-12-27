// Runs the versioned external R2-style backup, local backup and local-retention Compose services
// against disposable PostgreSQL 18 and MinIO (Spec 004, 8.1/T13/T14/T44). It uses the derived
// runtime-operations image, the pinned PostgreSQL 18 pg_dump/pg_restore binaries and disposable
// credentials; no production bucket or secret is contacted.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { expectedRemoteBackupManifestCount } from "../helpers/backup-calendar.mts"
import { productionCompose } from "../helpers/compose.mts"
import {
  bindMountUser,
  buildReleaseImages,
  compose,
  docker,
  dockerText,
  removeDirectory,
  sandbox,
  uniqueName,
  useFreeSubnets,
  waitFor,
  writeComposeFixture,
} from "../helpers/fixture.mts"

const POSTGRES_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
const MINIO_IMAGE =
  "pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372"
const TMPFILES_SOURCE = join(import.meta.dirname, "../../../tmpfiles.d/portfolio.conf")
const PASSWORD = "backup-test-password"
const MINIO_USER = "backupuser"
const MINIO_PASSWORD = "backup-secret-123"
const BUCKET = "portfolio-backups"
const DAY_MS = 24 * 60 * 60 * 1000
const BACKUP_PASSWORD = "backup-role-password"
// Every job uses the login of production, never the superuser.
const DATABASE_URL = `postgres://portfolio_backup:${BACKUP_PASSWORD}@postgres:5432/portfolio`
const BACKUP_ACCESS = join(import.meta.dirname, "../../../../packages/db/sql/backup-access.sql")
const INIT_SQL = `
create schema app;
create schema auth;
create schema pgboss;
create schema drizzle;
create sequence app.erasure_registry_sequence;
create unlogged table app.contact_rate_limit (
  client_key text primary key, hits integer not null default 0,
  expires_at timestamptz not null default now()
);
create table app.organization (id text primary key, name text not null);
create table app.erasure_registry (
  organization_id text not null, operation_id text not null, message_id text not null,
  occurred_at timestamptz not null default now(), state text not null,
  state_version integer not null, reason text,
  sequence bigint not null default nextval('app.erasure_registry_sequence'),
  primary key (organization_id, operation_id)
);
create table app.operation (
  organization_id text not null, id text not null, action text not null,
  resource_id text not null, status text not null,
  completed_at timestamptz, created_at timestamptz not null default now()
);
create table app.domain_event (
  organization_id text not null, operation_id text, subject_id text,
  type text not null, occurred_at timestamptz not null default now()
);
create table drizzle.__drizzle_migrations (
  id serial primary key, hash text not null, created_at bigint
);
create role portfolio_backup login password '${BACKUP_PASSWORD}'
  nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create schema clock_test;
grant usage on schema clock_test to portfolio_backup;
create function clock_test.clock_timestamp() returns timestamptz
language sql volatile as $$ select pg_catalog.clock_timestamp() - interval '8 days' $$;
`

const must = <T,>(value: T | undefined, message = "missing item"): T => {
  if (value === undefined) throw new Error(message)
  return value
}

const lastLine = (text: string): string =>
  must(text.trim().split("\n").at(-1), "missing output line")

const privateTree = (): string => {
  const root = sandbox("tmpfiles-clean")
  mkdirSync(join(root, "etc/tmpfiles.d"), { recursive: true })
  const uid = process.getuid?.() ?? 0
  const gid = process.getgid?.() ?? 0
  const fixture = readFileSync(TMPFILES_SOURCE, "utf8")
    .split("\n")
    .map((line) => {
      if (!line.startsWith("d ")) return line
      const parts = line.split(/\s+/)
      parts[3] = String(uid)
      parts[4] = String(gid)
      return parts.join(" ")
    })
    .join("\n")
  writeFileSync(join(root, "etc/tmpfiles.d/portfolio.conf"), fixture)
  const result = spawnSync("systemd-tmpfiles", [`--root=${root}`, "--create"], {
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  return root
}

const keys = (
  image: string
): { recipient: string; identity: string; privateKey: string; publicKey: string } => {
  const script = `
import { generateKeyPairSync } from "node:crypto";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
const identity = await generateX25519Identity();
const recipient = await identityToRecipient(identity);
const pair = generateKeyPairSync("ed25519");
console.log(JSON.stringify({
  recipient,
  identity,
  privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
}));
`
  const output = dockerText([
    "run",
    "--rm",
    "--entrypoint",
    "node",
    "-w",
    "/app",
    image,
    "--input-type=module",
    "-e",
    script,
  ])
  return JSON.parse(output) as {
    recipient: string
    identity: string
    privateKey: string
    publicKey: string
  }
}

describe(
  "external R2 backup and local-retention Compose services with PostgreSQL 18 (T13/T14)",
  {
    timeout: 600_000,
  },
  () => {
    it("runs the external backup job against MinIO, verifies it remotely and prunes local residue", async () => {
      const image = `portfolio-p3q-operations:${process.pid}`
      buildReleaseImages({ "runtime-operations": image })
      const project = uniqueName("backup")
      const directory = sandbox("backup-service")
      const containerUser = bindMountUser()
      const generated = keys(image)
      const tree = privateTree()
      try {
        const prefix = uniqueName("net")
        const rendered = productionCompose({}, { PORTFOLIO_NET_PREFIX: prefix })
        useFreeSubnets(rendered.networks)
        const backupDirectory = join(tree, "var/lib/portfolio/backups")
        const erasureDirectory = join(tree, "var/lib/portfolio/erasures")
        const initDirectory = join(directory, "init")
        mkdirSync(initDirectory, { recursive: true })
        writeFileSync(join(initDirectory, "1-init.sql"), INIT_SQL)
        writeFileSync(join(initDirectory, "2-backup-access.sql"), readFileSync(BACKUP_ACCESS))

        const backupTemplate = structuredClone(rendered.services.backup)
        assert.ok(backupTemplate, "production Compose must define the backup service")
        delete backupTemplate.env_file
        delete backupTemplate.profiles
        assert.ok(
          Array.isArray(backupTemplate.command) &&
            backupTemplate.command.some((part) => String(part).includes("external-backup")),
          "the rendered backup service must run the compiled external-backup CLI"
        )
        // The jobs and their environment as versioned; the credentials come from the host files.
        const localBackupJob = (
          name: string,
          env: Record<string, string>,
          envFile?: string
        ): Record<string, unknown> => {
          const { profiles, ...job } = rendered.services[name] ?? {}
          assert.ok(profiles, `production Compose must define ${name}`)
          return {
            ...job,
            image,
            user: containerUser,
            ...(envFile ? { env_file: [envFile] } : {}),
            environment: { ...job.environment, ...env },
            volumes: [
              `${backupDirectory}:/var/lib/portfolio/backups`,
              `${erasureDirectory}:/var/lib/portfolio/erasures`,
            ],
          }
        }
        const localRetentionTemplate = structuredClone(rendered.services["local-retention"])
        assert.ok(localRetentionTemplate, "production Compose must define local-retention")
        delete localRetentionTemplate.env_file
        delete localRetentionTemplate.profiles
        const erasureExportTemplate = structuredClone(rendered.services["erasure-export"])
        assert.ok(erasureExportTemplate, "production Compose must define erasure-export")
        delete erasureExportTemplate.env_file
        delete erasureExportTemplate.profiles
        const configUploadTemplate = structuredClone(rendered.services["config-upload"])
        assert.ok(configUploadTemplate, "production Compose must define config-upload")
        assert.equal(
          configUploadTemplate.user,
          "10005:10005",
          "production config-upload must run as UID 10005"
        )
        delete configUploadTemplate.env_file
        delete configUploadTemplate.profiles
        const backupVerifyTemplate = structuredClone(rendered.services["backup-verify"])
        assert.ok(backupVerifyTemplate, "production Compose must define backup-verify")
        delete backupVerifyTemplate.env_file
        delete backupVerifyTemplate.profiles

        const r2Env = {
          PORTFOLIO_R2_ENDPOINT: "http://minio:9000",
          PORTFOLIO_R2_BUCKET: BUCKET,
          PORTFOLIO_R2_ACCESS_KEY_ID: MINIO_USER,
          PORTFOLIO_R2_SECRET_ACCESS_KEY: MINIO_PASSWORD,
        }
        const backupEnv = {
          DATABASE_URL,
          PORTFOLIO_BACKUP_DIRECTORY: "/var/lib/portfolio/backups",
          PORTFOLIO_AGE_RECIPIENT: generated.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: generated.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "test-key",
          PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({ "test-key": generated.publicKey }),
          PORTFOLIO_CONFIG_VERSION: "1",
          PORTFOLIO_CONFIG_SHA256: "a".repeat(64),
          PORTFOLIO_CONFIG_SIZE: "128",
          ...r2Env,
          HOME: "/tmp",
        }
        const localBackupEnv = {
          DATABASE_URL,
          PORTFOLIO_AGE_RECIPIENT: generated.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: generated.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "test-key",
          PORTFOLIO_CONFIG_VERSION: "1",
          PORTFOLIO_CONFIG_SHA256: "a".repeat(64),
          PORTFOLIO_CONFIG_SIZE: "128",
          HOME: "/tmp",
        }
        // The host file of the previous guide names the manual job and still has the four R2 variables.
        const oldLocalBackupFile = join(directory, "local-backup.env")
        writeFileSync(
          oldLocalBackupFile,
          Object.entries({
            ...localBackupEnv,
            ...r2Env,
            PORTFOLIO_BACKUP_KIND: "pre-migration",
            PORTFOLIO_BACKUP_DIRECTORY: "/tmp/wrong",
            PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: "/tmp/wrong",
          })
            .map(([name, value]) => `${name}=${value}\n`)
            .join(""),
          { mode: 0o644 }
        )
        const verifyScript = `
import { decryptAge } from "/app/dist/index.js";
import { S3Storage, verifyRemoteBackupSet, createS3ErasureDestination, verifyStoredErasureBatch } from "/app/dist/index.js";
const storage = new S3Storage({
  endpoint: process.env.R2_ENDPOINT,
  bucket: process.env.R2_BUCKET,
  region: "us-east-1",
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  checksum: "content-md5",
});
const dailyKeys = (await storage.listKeys("daily/")).filter((key) => key.endsWith("/backup-manifest.json")).sort();
if (dailyKeys.length < 1) throw new Error("expected at least one daily manifest");
let manifest;
for (const dailyKey of dailyKeys) {
  manifest = await verifyRemoteBackupSet({
    storage,
    manifestKey: dailyKey,
    signingPublicKeys: { "test-key": process.env.TEST_PUBLIC_KEY },
  });
}
const destination = createS3ErasureDestination(storage);
const batches = await destination.list();
if (batches.length < 1) throw new Error("expected at least one erasure batch");
for (const batchKey of batches) {
  await verifyStoredErasureBatch({ destination, key: batchKey, signingPublicKey: process.env.TEST_PUBLIC_KEY });
}
const configKeys = await storage.listKeys("config/");
if (configKeys.length > 0) {
  const ciphertext = await storage.getObject(configKeys.at(-1));
  const clear = JSON.parse(new TextDecoder().decode(await decryptAge(ciphertext, process.env.TEST_AGE_IDENTITY)));
  if (clear.version !== Number(process.env.EXPECTED_CONFIG_VERSION)) throw new Error("config version mismatch");
}
console.log(JSON.stringify({ id: manifest.id, kind: manifest.kind, key: dailyKeys.at(-1), batches: batches.length, configKeys: configKeys.length, dailyKeys: dailyKeys.length }));
`
        const configPayloadFile = join(directory, "config-payload.json")
        const configPayload = {
          version: 1,
          secrets: { SYNTHETIC_SECRET: "synthetic-secret-value-0000000000000000" },
          signingPublicKeys: { "test-key": generated.publicKey },
        }
        writeFileSync(configPayloadFile, JSON.stringify(configPayload), { mode: 0o600 })
        // These jobs only mount the firewall gate, which has its own test.
        const withoutGate: unknown[] = []
        const fixture = writeComposeFixture(directory, {
          name: project,
          services: {
            postgres: {
              image: POSTGRES_IMAGE,
              environment: {
                POSTGRES_USER: "postgres",
                POSTGRES_PASSWORD: PASSWORD,
                POSTGRES_DB: "portfolio",
              },
              volumes: [`${initDirectory}:/docker-entrypoint-initdb.d:ro`],
              networks: { "net-migration-pg": {} },
            },
            minio: {
              image: MINIO_IMAGE,
              command: ["server", "/data", "--address", ":9000", "--console-address", ":9001"],
              environment: {
                MINIO_ROOT_USER: MINIO_USER,
                MINIO_ROOT_PASSWORD: MINIO_PASSWORD,
              },
              tmpfs: ["/data:rw,mode=1777,size=512m"],
              networks: { "net-egress-r2": {} },
            },
            backup: {
              ...backupTemplate,
              image,
              user: containerUser,
              environment: { ...backupTemplate.environment, ...backupEnv },
              networks: { "net-migration-pg": {}, "net-egress-r2": {} },
              volumes: [`${backupDirectory}:/var/lib/portfolio/backups`],
            },
            "local-backup": localBackupJob("local-backup", {}, oldLocalBackupFile),
            "pre-migration-backup": localBackupJob("pre-migration-backup", {
              ...localBackupEnv,
              ...r2Env,
            }),
            "verify-remote": {
              image,
              user: containerUser,
              entrypoint: ["node"],
              command: ["--input-type=module", "-e", verifyScript],
              working_dir: "/app",
              environment: {
                R2_ENDPOINT: "http://minio:9000",
                R2_BUCKET: BUCKET,
                R2_ACCESS_KEY_ID: MINIO_USER,
                R2_SECRET_ACCESS_KEY: MINIO_PASSWORD,
                TEST_PUBLIC_KEY: generated.publicKey,
                TEST_AGE_IDENTITY: generated.identity,
                EXPECTED_CONFIG_VERSION: "1",
                HOME: "/tmp",
              },
              networks: { "net-egress-r2": {} },
              tmpfs: ["/tmp:rw,noexec,nosuid,nodev,mode=1777,size=8m"],
            },
            "local-retention": {
              ...localRetentionTemplate,
              image,
              user: containerUser,
              environment: {
                ...localRetentionTemplate.environment,
                DATABASE_URL,
                PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
                  "test-key": generated.publicKey,
                }),
                HOME: "/tmp",
              },
              networks: { "net-migration-pg": {} },
              volumes: [
                `${backupDirectory}:/var/lib/portfolio/backups`,
                `${erasureDirectory}:/var/lib/portfolio/erasures`,
              ],
            },
            "erasure-export": {
              ...erasureExportTemplate,
              image,
              volumes: withoutGate,
              user: containerUser,
              environment: {
                ...erasureExportTemplate.environment,
                DATABASE_URL,
                PORTFOLIO_AGE_RECIPIENT: generated.recipient,
                PORTFOLIO_SIGNING_PRIVATE_KEY: generated.privateKey,
                PORTFOLIO_SIGNING_KEY_REF: "test-key",
                ...r2Env,
                HOME: "/tmp",
              },
              networks: { "net-migration-pg": {}, "net-egress-r2": {} },
            },
            "config-upload": {
              ...configUploadTemplate,
              image,
              user: containerUser,
              environment: {
                ...configUploadTemplate.environment,
                PORTFOLIO_AGE_RECIPIENT: generated.recipient,
                ...r2Env,
                HOME: "/tmp",
              },
              volumes: [
                {
                  type: "bind",
                  source: configPayloadFile,
                  target: "/run/portfolio-config/config-payload.json",
                  read_only: true,
                },
              ],
              networks: { "net-egress-r2": {} },
            },
            "config-upload-production-user": {
              ...configUploadTemplate,
              image,
              environment: {
                ...configUploadTemplate.environment,
                PORTFOLIO_AGE_RECIPIENT: generated.recipient,
                ...r2Env,
                HOME: "/tmp",
              },
              volumes: [
                {
                  type: "bind",
                  source: configPayloadFile,
                  target: "/run/portfolio-config/config-payload.json",
                  read_only: true,
                },
              ],
              networks: { "net-egress-r2": {} },
            },
            "backup-verify": {
              ...backupVerifyTemplate,
              image,
              volumes: withoutGate,
              user: containerUser,
              environment: {
                ...backupVerifyTemplate.environment,
                DATABASE_URL,
                PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
                  "test-key": generated.publicKey,
                }),
                PORTFOLIO_MAX_BACKUP_AGE_SECONDS: "172800",
                PORTFOLIO_MAX_COVERAGE_DELAY_SECONDS: "7200",
                ...r2Env,
                HOME: "/tmp",
              },
              networks: { "net-migration-pg": {}, "net-egress-r2": {} },
            },
          },
          networks: rendered.networks,
        })
        const env = { PORTFOLIO_NET_PREFIX: prefix }
        compose(fixture, project, ["up", "-d", "--remove-orphans", "postgres", "minio"], {
          env,
          timeout: 300_000,
        })
        const postgres = compose(fixture, project, ["ps", "-q", "postgres"], { env }).stdout.trim()
        await waitFor(
          () =>
            docker(
              [
                "exec",
                postgres,
                "psql",
                "-U",
                "postgres",
                "-d",
                "portfolio",
                "-Atc",
                "select to_regclass('app.erasure_registry') is not null",
              ],
              { allowFailure: true, timeout: 10_000 }
            ).stdout.trim() === "t"
              ? true
              : undefined,
          30_000,
          "PostgreSQL init"
        )
        const minio = compose(fixture, project, ["ps", "-q", "minio"], { env }).stdout.trim()
        await waitFor(
          () =>
            docker(
              [
                "exec",
                minio,
                "/usr/bin/mc",
                "alias",
                "set",
                "local",
                "http://127.0.0.1:9000",
                MINIO_USER,
                MINIO_PASSWORD,
              ],
              { allowFailure: true, timeout: 10_000 }
            ).status === 0
              ? true
              : undefined,
          30_000,
          "MinIO ready"
        )
        docker(["exec", minio, "/usr/bin/mc", "mb", "--ignore-existing", `local/${BUCKET}`])
        const psql = (sql: string): string =>
          docker([
            "exec",
            postgres,
            "psql",
            "-U",
            "postgres",
            "-d",
            "portfolio",
            "-Atc",
            sql,
          ]).stdout.trim()
        psql(
          `insert into app.organization (id, name) values ('0190d5a0-0000-7000-8000-00000000e001', 'Example')`
        )
        psql(
          `insert into app.operation (organization_id, id, action, resource_id, status, created_at)
            values ('0190d5a0-0000-7000-8000-00000000e001', '0190d5a0-0000-7000-8000-00000000e002',
              'contact-message.erase', '0190d5a0-0000-7000-8000-00000000e003', 'pending', now())`
        )

        const external = compose(fixture, project, ["run", "--rm", "--no-deps", "backup"], {
          env,
          allowFailure: true,
          timeout: 300_000,
        })
        assert.equal(external.status, 0, `${external.stderr}\n${external.stdout}`)
        const completed = /^external backup completed: (\S+) \((.+)\)$/m.exec(external.stdout)
        assert.ok(completed, `missing completion line: ${external.stdout}\n${external.stderr}`)
        const backupId = must(completed[1])
        const manifestKey = must(completed[2])
        assert.match(manifestKey, /^daily\/[0-9]{4}-[0-9]{2}-[0-9]{2}\/backup-manifest\.json$/)
        const backupDayFor = (key: string): string =>
          must(/^daily\/([0-9]{4}-[0-9]{2}-[0-9]{2})\/backup-manifest\.json$/.exec(key)?.[1], key)
        const backupDays = [backupDayFor(manifestKey)]
        let latestBackupId = backupId
        let latestManifestKey = manifestKey

        const verifiedRemote = compose(
          fixture,
          project,
          ["run", "--rm", "--no-deps", "verify-remote"],
          { env, allowFailure: true, timeout: 120_000 }
        )
        assert.equal(verifiedRemote.status, 0, `${verifiedRemote.stderr}\n${verifiedRemote.stdout}`)
        const remote = JSON.parse(lastLine(verifiedRemote.stdout)) as {
          id: string
          kind: string
          key: string
          batches: number
          configKeys: number
          dailyKeys: number
        }
        assert.deepEqual(remote, {
          id: backupId,
          kind: "external",
          key: manifestKey,
          batches: 1,
          configKeys: 0,
          dailyKeys: 1,
        })

        // Same-day retry verifies the existing daily set and writes no second valid set. If UTC
        // midnight passes before the retry, it is a new day with its own daily set and copies.
        const retry = compose(fixture, project, ["run", "--rm", "--no-deps", "backup"], {
          env,
          allowFailure: true,
          timeout: 300_000,
        })
        assert.equal(retry.status, 0, `${retry.stderr}\n${retry.stdout}`)
        const retried = must(
          /^external backup (verified|completed): (\S+) \((.+)\)$/m.exec(retry.stdout) ?? undefined,
          `missing completion line: ${retry.stdout}`
        )
        if (retried[1] === "verified") {
          assert.equal(retried[2], backupId, "a same-day retry verifies the existing daily set")
          assert.equal(retried[3], manifestKey)
        } else {
          const retryKey = must(retried[3])
          const retryDay = backupDayFor(retryKey)
          assert.equal(
            backupDays.includes(retryDay),
            false,
            "a new daily set is only published on a different UTC day"
          )
          backupDays.push(retryDay)
          latestBackupId = must(retried[2])
          latestManifestKey = retryKey
        }
        const remoteRetry = compose(
          fixture,
          project,
          ["run", "--rm", "--no-deps", "verify-remote"],
          { env, allowFailure: true, timeout: 120_000 }
        )
        assert.equal(remoteRetry.status, 0, `${remoteRetry.stderr}\n${remoteRetry.stdout}`)
        const afterRetry = JSON.parse(lastLine(remoteRetry.stdout)) as {
          id: string
          key: string
          dailyKeys: number
        }
        assert.equal(afterRetry.id, latestBackupId)
        assert.equal(afterRetry.key, latestManifestKey)
        assert.equal(afterRetry.dailyKeys, backupDays.length)

        const erasureExport = compose(
          fixture,
          project,
          ["run", "--rm", "--no-deps", "erasure-export"],
          { env, allowFailure: true, timeout: 300_000 }
        )
        assert.equal(erasureExport.status, 0, `${erasureExport.stderr}\n${erasureExport.stdout}`)
        assert.match(
          erasureExport.stdout,
          /erasure export completed: sequence=[0-9]+ coverage=.+ key=[A-Za-z0-9._-]+/
        )
        const wrongOwner = compose(
          fixture,
          project,
          ["run", "--rm", "--no-deps", "config-upload-production-user"],
          { env, allowFailure: true, timeout: 120_000 }
        )
        assert.notEqual(
          wrongOwner.status,
          0,
          `config-upload must refuse a payload not owned by UID 10005: ${wrongOwner.stdout}`
        )
        assert.match(
          `${wrongOwner.stderr}\n${wrongOwner.stdout}`,
          /config payload file is not owned by the container user \(expected UID 10005\)/
        )
        const configUpload = compose(
          fixture,
          project,
          ["run", "--rm", "--no-deps", "config-upload"],
          { env, allowFailure: true, timeout: 120_000 }
        )
        assert.equal(configUpload.status, 0, `${configUpload.stderr}\n${configUpload.stdout}`)
        assert.match(
          configUpload.stdout,
          /config package published: version=1 sha256=[0-9a-f]{64} size=[0-9]+ status=created/
        )
        assert.doesNotMatch(
          `${configUpload.stdout}\n${configUpload.stderr}`,
          /synthetic-secret-value/
        )
        const afterJobs = compose(fixture, project, ["run", "--rm", "--no-deps", "verify-remote"], {
          env,
          allowFailure: true,
          timeout: 120_000,
        })
        assert.equal(afterJobs.status, 0, `${afterJobs.stderr}\n${afterJobs.stdout}`)
        const remoteAfterJobs = JSON.parse(lastLine(afterJobs.stdout)) as {
          id: string
          batches: number
          configKeys: number
          dailyKeys: number
        }
        const expectedBatchesAfterJobs = backupDays.length + 1
        assert.equal(remoteAfterJobs.id, latestBackupId)
        assert.equal(remoteAfterJobs.dailyKeys, backupDays.length)
        assert.equal(remoteAfterJobs.batches, expectedBatchesAfterJobs)
        assert.equal(remoteAfterJobs.configKeys, 1)
        const expectedManifests = expectedRemoteBackupManifestCount(backupDays)
        const backupVerify = compose(
          fixture,
          project,
          ["run", "--rm", "--no-deps", "backup-verify"],
          { env, allowFailure: true, timeout: 180_000 }
        )
        assert.equal(backupVerify.status, 0, `${backupVerify.stderr}\n${backupVerify.stdout}`)
        assert.match(
          backupVerify.stdout,
          new RegExp(
            `^remote verification ok: manifests=${expectedManifests} batches=${expectedBatchesAfterJobs}$`,
            "m"
          )
        )

        // A local manual backup eight days old leaves both its set and its local erasure batch for
        // local-retention to prune (T13 local removal).
        const runEightDaysAgo = (job: string): ReturnType<typeof compose> => {
          psql("ALTER ROLE portfolio_backup SET search_path = clock_test, pg_catalog")
          try {
            return compose(fixture, project, ["run", "--rm", "--no-deps", job], {
              env,
              allowFailure: true,
              timeout: 300_000,
            })
          } finally {
            psql("ALTER ROLE portfolio_backup RESET search_path")
          }
        }
        // The compose call also carries the variables in its own environment, as an operator shell could.
        const localBackup = (() => {
          psql("ALTER ROLE portfolio_backup SET search_path = clock_test, pg_catalog")
          try {
            return compose(fixture, project, ["run", "--rm", "--no-deps", "local-backup"], {
              env: { ...env, ...r2Env },
              allowFailure: true,
              timeout: 300_000,
            })
          } finally {
            psql("ALTER ROLE portfolio_backup RESET search_path")
          }
        })()
        assert.equal(localBackup.status, 0, `${localBackup.stderr}\n${localBackup.stdout}`)
        assert.doesNotMatch(`${localBackup.stderr}\n${localBackup.stdout}`, /R2|object storage|S3/)
        const localCompleted = /^local backup completed: (\S+)$/m.exec(localBackup.stdout)
        assert.ok(localCompleted, `missing local completion line: ${localBackup.stdout}`)
        const localId = must(localCompleted[1])
        const manifestPath = join(backupDirectory, localId, "backup-manifest.json")
        assert.equal(existsSync(manifestPath), true, "manifest must be written")
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          id: string
          kind: string
          snapshotAt: string
        }
        assert.equal(manifest.id, localId)
        assert.equal(manifest.kind, "manual")
        assert.ok(Date.now() - Date.parse(manifest.snapshotAt) >= 7 * DAY_MS)
        assert.equal(
          readdirSync(erasureDirectory).filter((name) => !name.startsWith(".")).length,
          1
        )

        const retention = compose(
          fixture,
          project,
          ["--profile", "jobs", "run", "--rm", "--no-deps", "local-retention"],
          { env, allowFailure: true, timeout: 120_000 }
        )
        assert.equal(retention.status, 0, `${retention.stderr}\n${retention.stdout}`)
        assert.match(
          retention.stdout,
          /local backups pruned: removed=1 kept=0 residues=0 erasures-removed=1 erasures-kept=0/
        )
        assert.equal(existsSync(join(backupDirectory, localId)), false)
        assert.deepEqual(
          readdirSync(backupDirectory).filter((name) => name !== ".tmp"),
          []
        )
        assert.deepEqual(
          readdirSync(erasureDirectory).filter((name) => !name.startsWith(".")),
          []
        )

        // The backup before a migration outlives its deadline until the operator closes the deploy,
        // with the public keys that the retention job already has.
        const retain = (args: string[] = []): ReturnType<typeof compose> =>
          compose(fixture, project, ["run", "--rm", "--no-deps", "local-retention", ...args], {
            env,
            allowFailure: true,
            timeout: 120_000,
          })
        const preMigration = runEightDaysAgo("pre-migration-backup")
        assert.equal(preMigration.status, 0, `${preMigration.stderr}\n${preMigration.stdout}`)
        const preMigrationId = must(
          /^local backup completed: (\S+)$/m.exec(preMigration.stdout)?.[1]
        )
        const remoteBatches = compose(
          fixture,
          project,
          ["run", "--rm", "--no-deps", "verify-remote"],
          { env, timeout: 120_000 }
        )
        assert.equal(
          JSON.parse(lastLine(remoteBatches.stdout)).batches,
          backupDays.length + 2,
          "the batch is in R2"
        )
        assert.match(retain().stdout, /local backups pruned: removed=0 kept=1 /)
        const marked = retain([
          "dist/cli/mark-pre-migration.js",
          ...["--backup-id", preMigrationId, "--deploy-validated", "--observation-closed"],
        ])
        assert.equal(marked.status, 0, `${marked.stderr}\n${marked.stdout}`)
        const closed = retain()
        assert.equal(closed.status, 0, closed.stderr)
        assert.match(closed.stdout, /local backups pruned: removed=1 kept=0 /)

        const stat = lstatSync(backupDirectory)
        assert.equal(stat.isDirectory(), true)
        assert.equal(stat.mode & 0o077, 0)
      } finally {
        compose(fixtureFile(directory), project, ["down", "-v", "--remove-orphans"], {
          allowFailure: true,
        })
        docker(["rmi", "-f", image], { allowFailure: true })
        removeDirectory(tree)
        removeDirectory(directory)
      }
    })
  }
)

const fixtureFile = (directory: string): string => join(directory, "compose.yml")

// Runs the versioned backup and local-retention Compose services against a disposable PostgreSQL
// 18 server (Spec 004, 8.1/T44 review round 2). Uses the derived runtime-operations image with
// the pinned PostgreSQL 18 pg_dump/pg_restore binaries and the tmpfiles-created private tree.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { productionCompose } from "../helpers/compose.mts"
import {
  bindMountUser,
  buildOperationsImage,
  compose,
  docker,
  dockerText,
  removeDirectory,
  sandbox,
  uniqueName,
  waitFor,
  writeComposeFixture,
} from "../helpers/fixture.mts"

const POSTGRES_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
const TMPFILES_SOURCE = join(import.meta.dirname, "../../../tmpfiles.d/portfolio.conf")
const PASSWORD = "backup-test-password"
const DAY_MS = 24 * 60 * 60 * 1000
const DATABASE_URL = `postgres://postgres:${PASSWORD}@postgres:5432/portfolio`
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
create schema clock_test;
create function clock_test.clock_timestamp() returns timestamptz
language sql volatile as $$ select pg_catalog.clock_timestamp() - interval '8 days' $$;
`

const must = <T,>(value: T | undefined, message = "missing item"): T => {
  if (value === undefined) throw new Error(message)
  return value
}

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

const keys = (image: string): { recipient: string; privateKey: string; publicKey: string } => {
  const script = `
import { generateKeyPairSync } from "node:crypto";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
const identity = await generateX25519Identity();
const recipient = await identityToRecipient(identity);
const pair = generateKeyPairSync("ed25519");
console.log(JSON.stringify({
  recipient,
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
  return JSON.parse(output) as { recipient: string; privateKey: string; publicKey: string }
}

describe(
  "backup and local-retention Compose services with PostgreSQL 18 (T44)",
  {
    timeout: 600_000,
  },
  () => {
    it("executes the backup service and verifies a valid signed local manifest", async () => {
      const image = `portfolio-p3m-operations:${process.pid}`
      buildOperationsImage(image)
      const project = uniqueName("backup")
      const directory = sandbox("backup-service")
      const containerUser = bindMountUser()
      const generated = keys(image)
      const tree = privateTree()
      try {
        const prefix = uniqueName("net")
        const rendered = productionCompose({}, { PORTFOLIO_NET_PREFIX: prefix })
        const backupDirectory = join(tree, "var/lib/portfolio/backups")
        const erasureDirectory = join(tree, "var/lib/portfolio/erasures")
        const initDirectory = join(directory, "init")
        mkdirSync(initDirectory, { recursive: true })
        writeFileSync(join(initDirectory, "init.sql"), INIT_SQL)

        const backupTemplate = structuredClone(rendered.services.backup)
        assert.ok(backupTemplate, "production Compose must define the backup service")
        delete backupTemplate.env_file
        delete backupTemplate.profiles
        assert.equal(
          backupTemplate.environment?.["PORTFOLIO_BACKUP_KIND"],
          "manual",
          "the rendered backup service must fix the expiring manual kind"
        )
        const localRetentionTemplate = structuredClone(rendered.services["local-retention"])
        assert.ok(localRetentionTemplate, "production Compose must define local-retention")
        delete localRetentionTemplate.env_file
        delete localRetentionTemplate.profiles

        const backupEnv = {
          DATABASE_URL,
          PORTFOLIO_BACKUP_DIRECTORY: "/var/lib/portfolio/backups",
          PORTFOLIO_ERASURE_DESTINATION_DIRECTORY: "/var/lib/portfolio/erasures",
          PORTFOLIO_AGE_RECIPIENT: generated.recipient,
          PORTFOLIO_SIGNING_PRIVATE_KEY: generated.privateKey,
          PORTFOLIO_SIGNING_KEY_REF: "test-key",
          PORTFOLIO_CONFIG_VERSION: "1",
          PORTFOLIO_CONFIG_SHA256: "a".repeat(64),
          PORTFOLIO_CONFIG_SIZE: "128",
          HOME: "/tmp",
        }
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
            backup: {
              ...backupTemplate,
              image,
              user: containerUser,
              environment: { ...backupTemplate.environment, ...backupEnv },
              networks: { "net-migration-pg": {} },
              volumes: [
                `${backupDirectory}:/var/lib/portfolio/backups`,
                `${erasureDirectory}:/var/lib/portfolio/erasures`,
              ],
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
              volumes: [`${backupDirectory}:/var/lib/portfolio/backups`],
            },
          },
          networks: rendered.networks,
        })
        const env = { PORTFOLIO_NET_PREFIX: prefix }
        compose(fixture, project, ["up", "-d", "--remove-orphans", "postgres"], {
          env,
          timeout: 300_000,
        })
        const container = compose(fixture, project, ["ps", "-q", "postgres"], { env }).stdout.trim()
        await waitFor(
          () =>
            docker(
              [
                "exec",
                container,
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
        const psql = (sql: string): string =>
          docker([
            "exec",
            container,
            "psql",
            "-U",
            "postgres",
            "-d",
            "portfolio",
            "-Atc",
            sql,
          ]).stdout.trim()

        // Simulate a backup produced eight days ago by the real service clock (PostgreSQL).
        psql("ALTER ROLE postgres SET search_path = clock_test, pg_catalog")
        let backup: ReturnType<typeof compose>
        try {
          backup = compose(fixture, project, ["run", "--rm", "--no-deps", "backup"], {
            env,
            allowFailure: true,
            timeout: 300_000,
          })
        } finally {
          psql("ALTER ROLE postgres RESET search_path")
        }
        assert.equal(backup.status, 0, `${backup.stderr}\n${backup.stdout}`)
        const completed = /^local backup completed: (\S+)$/m.exec(backup.stdout)
        assert.ok(completed, `missing completion line: ${backup.stdout}\n${backup.stderr}`)
        const backupId = must(completed[1])
        const manifestPath = join(backupDirectory, backupId, "backup-manifest.json")
        assert.equal(existsSync(manifestPath), true, "manifest must be written")
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          id: string
          kind: string
          snapshotAt: string
          signature: string
        }
        assert.equal(manifest.id, backupId)
        assert.equal(manifest.kind, "manual")
        assert.ok(manifest.signature)
        assert.ok(
          Date.now() - Date.parse(manifest.snapshotAt) >= 7 * DAY_MS,
          `the backup set must be older than seven days: ${manifest.snapshotAt}`
        )
        const verifyScript = `
import { verifyLocalBackup } from "/app/dist/index.js";
const manifest = await verifyLocalBackup({
  directory: process.argv[1],
  signingPublicKeys: { "test-key": process.env.TEST_PUBLIC_KEY },
});
console.log(manifest.id);
`
        const verified = docker(
          [
            "run",
            "--rm",
            "--user",
            containerUser,
            "--entrypoint",
            "node",
            "-w",
            "/app",
            "-v",
            `${backupDirectory}:/check:ro`,
            "-e",
            `TEST_PUBLIC_KEY=${generated.publicKey}`,
            "-e",
            "HOME=/tmp",
            image,
            "--input-type=module",
            "-e",
            verifyScript,
            `/check/${backupId}`,
          ],
          { allowFailure: true, timeout: 120_000 }
        )
        assert.equal(verified.status, 0, `${verified.stderr}\n${verified.stdout}`)
        assert.equal(verified.stdout.trim(), backupId)

        // Local retention on the clean tmpfiles tree removes the expired manual set produced by
        // the Compose backup service, using the rendered service environment.
        const retentionDirectory = backupDirectory
        const stat = lstatSync(retentionDirectory)
        assert.equal(stat.isDirectory(), true)
        assert.equal(stat.mode & 0o077, 0)
        const retention = compose(
          fixture,
          project,
          ["--profile", "jobs", "run", "--rm", "--no-deps", "local-retention"],
          { env, allowFailure: true, timeout: 120_000 }
        )
        assert.equal(retention.status, 0, `${retention.stderr}\n${retention.stdout}`)
        assert.match(retention.stdout, /local backups pruned: removed=1 kept=0 residues=0/)
        assert.equal(existsSync(join(retentionDirectory, backupId)), false)
        assert.deepEqual(
          readdirSync(retentionDirectory).filter((name) => name !== ".tmp"),
          []
        )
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

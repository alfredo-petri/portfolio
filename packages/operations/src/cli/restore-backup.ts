import { createHash } from "node:crypto"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"

import pg from "pg"

import { PostgresClock, toUtcTimestamp, type Clock } from "../clock.ts"
import { canonicalJson, encryptAge } from "../crypto.ts"
import { createLocalErasureDestination } from "../erasure-destination.ts"
import { fsDurability } from "../durability.ts"
import { directoryIdentity } from "../filesystem-isolation.ts"
import { acquireOperationLock } from "../lock.ts"
import { verifyLocalBackup } from "../local-retention.ts"
import { ensurePrivateDirectory } from "../private-files.ts"
import { validateConfigForRestoration } from "../restoration-config.ts"
import {
  configInventorySchema,
  parseAgeIdentity,
  RECOMPOSITION_CIPHERTEXT_FILE,
  RECOMPOSITION_REQUEST_FILE,
  recompositionPayloadSchema,
  recompositionRequestSchema,
  restorationAuthorizationSchema,
  restorationPaths,
  writeClearConfig,
  type RestorationAuthorizationFile,
} from "../restoration-files.ts"
import {
  planFinalRecomposition,
  type RestorationBundleOptions,
  type RestorationSource,
} from "../restoration.ts"
import { readSigningPublicKeys } from "../signing-keys.ts"
import { isMemoryBacked } from "../tmpfs.ts"
import {
  appendRestorationAudit,
  runRestorationStage,
  type RestorationStage,
  type StageResult,
} from "../staged-restoration.ts"
import {
  describeSafely,
  INPUT_PREFIXES,
  parseSeconds,
  printableName,
  readPrivateInput,
  readPrivateJson,
  requireEnv,
  UsageError,
  write,
} from "./support.ts"

const USAGE = `Usage: restore-backup <config | recompose | load | merge | verify> [--dry-run | --confirm <code>]
  config     writes the clear active configuration to PORTFOLIO_RESTORED_CONFIG_FILE
  recompose  plans the audited union when the final export regressed (original database accessible)
  load       restores the backup into a new, empty and provisioned database
  merge      applies the erasures and removes the restored access, after the migrations
  verify     checks the database before any traffic, after bootstrap-owner
load, merge and recompose show their plan with --dry-run and only change something with the code
printed there. Required: PORTFOLIO_RESTORATION_DIRECTORY, PORTFOLIO_SIGNING_PUBLIC_KEYS,
PORTFOLIO_CONFIG_INVENTORY_FILE, PORTFOLIO_AGE_IDENTITY_FILE and, except for config,
PORTFOLIO_RESTORE_DATABASE_URL, PORTFOLIO_RESTORATION_AUTHORIZATION_FILE and
PORTFOLIO_EXPECTED_MIGRATIONS_HASH; recompose and load also need PORTFOLIO_AGE_RECIPIENT, and load
needs PORTFOLIO_TEMP_DIRECTORY in memory (tmpfs).
`
const DEFAULT_MAX_COVERAGE_GAP_SECONDS = 3_600

const SAFE_FAILURE_PREFIXES = [
  ...INPUT_PREFIXES,
  "GitHub application revocation evidence ",
  "a config rotation or revocation is pending publication",
  "active config ",
  "age decryption failed",
  "authorized window ",
  "backup file ",
  "backup manifest ",
  "baseline ",
  "config package ",
  "connection string ",
  "dump ",
  "erasure batch ",
  "erasure envelope ",
  "erasure object ",
  "erasure registry ",
  "exactly one ",
  "explicit owner confirmation ",
  "final erasure ",
  "historical config ",
  "local backup ",
  "manifest signing key ",
  "maximum coverage gap ",
  "migrations did not reach the expected hash",
  "minimum config version ",
  "operation and erasure registry disagree ",
  "pending erasure registry entry conflicts ",
  "persisted final erasure batch ",
  "pg_restore ",
  "a recomposition ",
  "nothing to recompose",
  "recomposition ",
  "recompose requires ",
  "the recomposition ",
  "restoration ",
  "restore ",
  "restored ",
  "the API or the worker is connected ",
  "the backup was not completely loaded ",
  "the confirmation code does not match ",
  "the connected database is not the one ",
  "the erasures were not merged yet",
  "the restored ",
  "this restoration was already merged",
  "total-loss confirmation instant ",
] as const

// What the operator does next, for refusals whose message does not already say it.
const HINTS: ReadonlyArray<readonly [string, string]> = [
  [
    "restore target database is not empty",
    "Nothing was changed. Create and provision a new empty database, and never reuse a partial load.",
  ],
  [
    "restoration coverage is invalid",
    "With the original database accessible, stop the writes, run erasure-export, download again and name the new batch. After a total loss, only the owner can accept the interval, in the authorization file.",
  ],
  [
    "final erasure export",
    "Export again from the original database with the writes stopped. There is no exception while it is accessible. If the export regressed behind the valid batches, plan the audited union with restore-backup recompose --dry-run and --confirm, and have the job that holds the signing key run erasure-recompose with its own confirmation.",
  ],
  [
    "the recomposition confirmation code does not match",
    "Nothing was changed. The batches, the authorization or the directory changed after the simulation; run --dry-run again.",
  ],
  [
    "erasure batch ",
    "One rejected batch blocks the restoration. Compare it with the storage and download it again.",
  ],
  [
    "the confirmation code does not match",
    "Nothing was changed. A batch, the configuration, the authorization, the coverage window, the database or the directory changed after the simulation. Run --dry-run again and confirm with the new code.",
  ],
  [
    "restoration temporary directory must be in memory",
    "PORTFOLIO_TEMP_DIRECTORY must be a directory on tmpfs, such as /tmp/restore, so a clear dump never reaches a disk.",
  ],
  [
    "the connected database is not the one",
    "Check PORTFOLIO_RESTORE_DATABASE_URL: it may be the active database. Nothing was changed.",
  ],
  [
    "the API or the worker is connected",
    "Stop them, or check PORTFOLIO_RESTORE_DATABASE_URL: it may be the active database.",
  ],
  [
    "migrations did not reach the expected hash",
    "Run the migrations of the destination release in this database and repeat.",
  ],
  [
    "restored table counts differ",
    "The database does not match the backup. Discard it and repeat load in a new one.",
  ],
  ["pg_restore ", "Discard this database and repeat load in a new empty one."],
]

const sourceFrom = (
  authorization: RestorationAuthorizationFile,
  directory: string,
  erasures: ReturnType<typeof createLocalErasureDestination>
): RestorationSource => {
  const { source, owner } = authorization
  if (source.kind === "total-loss") {
    return {
      kind: "total-loss",
      ...(source.lossAt === undefined ? {} : { lossAt: new Date(source.lossAt) }),
      ...(source.acceptUncovered === undefined
        ? {}
        : {
            confirmation: {
              kind: "total-loss",
              owner,
              reason: source.acceptUncovered.reason,
              confirmedAt: source.acceptUncovered.confirmedAt,
              audit: (record) => appendRestorationAudit(directory, record),
            },
          }),
    }
  }
  // The final export ran where the signing key lives (erasure-export) and was already verified in
  // the storage. Here it is only read back, so this process never needs that key.
  const read = async () => {
    const { envelope, ciphertext } = await erasures.read(source.finalBatch)
    return { envelope: envelope as never, ciphertext }
  }
  return {
    kind: "available",
    stoppedAt: new Date(source.stoppedAt),
    exportFinal: read,
    destination: { write: async () => ({ key: source.finalBatch }), read },
  }
}

const describeResult = (result: StageResult): string => {
  const { preview, merge, sanitized, proof } = result
  const { stage } = preview
  const lines = [...preview.summary]
  if (merge && sanitized) {
    lines.push(
      `merged: entries=${merge.mergedEntries} erased=${merge.erasedMessages} operations=${merge.completedOperations} jobs=${merge.discardedJobs} sequence=${merge.maxSequence}`,
      `access removed: sessions=${sanitized.deletedSessions} verifications=${sanitized.deletedVerifications} accounts=${sanitized.clearedOauthAccounts} grants=${sanitized.revokedGrants}`
    )
  }
  for (const request of merge?.failedRequests ?? proof?.failedRequests ?? []) {
    lines.push(
      `owner decision: failed erasure organization=${request.organizationId} operation=${request.operationId} message=${request.messageId} at=${request.occurredAt}`
    )
  }
  if (proof) {
    lines.push(
      `proved: registry=${proof.registryEntries} erased_messages=${proof.erasedMessages} sequence=${proof.maxSequence}`
    )
  }
  if (!result.executed) {
    lines.push(
      `nothing was changed; to execute: restore-backup ${stage} --confirm ${preview.confirmationCode}`
    )
  } else lines.push(`restoration ${stage} completed`)
  return `${lines.join("\n")}\n`
}

const withClock = async <T>(
  connectionString: string,
  work: (clock: Clock) => Promise<T>
): Promise<T> => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 })
  client.on("error", () => undefined)
  await client.connect()
  try {
    return await work(new PostgresClock(client))
  } finally {
    await client.end().catch(() => undefined)
  }
}

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  try {
    let parsed
    try {
      parsed = parseArgs({
        allowPositionals: true,
        options: { "dry-run": { type: "boolean" }, confirm: { type: "string" } },
      })
    } catch {
      throw new UsageError()
    }
    const [command, ...rest] = parsed.positionals
    const dryRun = parsed.values["dry-run"] === true
    const confirm = parsed.values.confirm
    const changes = command === "load" || command === "merge" || command === "recompose"
    if (
      !["config", "recompose", "load", "merge", "verify"].includes(command ?? "") ||
      rest.length > 0 ||
      (changes ? dryRun === (confirm !== undefined) : dryRun || confirm !== undefined)
    ) {
      throw new UsageError()
    }
    const directory = requireEnv(env, "PORTFOLIO_RESTORATION_DIRECTORY")
    const signingPublicKeys = readSigningPublicKeys(env)
    if (!signingPublicKeys) throw new UsageError("Missing: PORTFOLIO_SIGNING_PUBLIC_KEYS\n")
    const paths = restorationPaths(directory)
    const inventory = readPrivateJson(env, "PORTFOLIO_CONFIG_INVENTORY_FILE", configInventorySchema)
    const ageIdentity = parseAgeIdentity(readPrivateInput(env, "PORTFOLIO_AGE_IDENTITY_FILE"))
    const config = { directory: paths.config, inventory }

    if (command === "config") {
      const output = requireEnv(env, "PORTFOLIO_RESTORED_CONFIG_FILE")
      const manifest = await verifyLocalBackup({ directory: paths.backup, signingPublicKeys })
      const active = await validateConfigForRestoration({ manifest, config, ageIdentity })
      writeClearConfig(output, JSON.stringify(active.payload))
      await write(process.stdout, `active configuration written: version=${active.version}\n`)
      return
    }

    const connectionString = requireEnv(env, "PORTFOLIO_RESTORE_DATABASE_URL")
    const tempRoot = command === "load" ? requireEnv(env, "PORTFOLIO_TEMP_DIRECTORY") : undefined
    if (tempRoot !== undefined && !isMemoryBacked(tempRoot)) {
      throw new Error("restoration temporary directory must be in memory (tmpfs)")
    }
    const expectedMigrationsHash =
      command === "recompose" ? undefined : requireEnv(env, "PORTFOLIO_EXPECTED_MIGRATIONS_HASH")
    if (expectedMigrationsHash !== undefined && !/^[0-9a-f]{32}$/.test(expectedMigrationsHash)) {
      throw new Error("PORTFOLIO_EXPECTED_MIGRATIONS_HASH must be the hash of the release manifest")
    }
    const authorization = readPrivateJson(
      env,
      "PORTFOLIO_RESTORATION_AUTHORIZATION_FILE",
      restorationAuthorizationSchema
    )
    const maxCoverageGapSeconds = parseSeconds(
      env.PORTFOLIO_MAX_COVERAGE_GAP_SECONDS,
      DEFAULT_MAX_COVERAGE_GAP_SECONDS,
      "PORTFOLIO_MAX_COVERAGE_GAP_SECONDS"
    )
    const erasures = createLocalErasureDestination(paths.erasures)
    const sources = (): RestorationBundleOptions["erasureSources"] => [
      { kind: "erasures", destination: createLocalErasureDestination(paths.erasures) },
      { kind: "hold", destination: createLocalErasureDestination(paths.hold) },
    ]
    if (command === "recompose") {
      if (authorization.source.kind !== "available") {
        throw new Error("recompose requires a restoration with an accessible original database")
      }
      const recipient = requireEnv(env, "PORTFOLIO_AGE_RECIPIENT")
      const sourceAuth = authorization.source
      const source: Extract<RestorationSource, { kind: "available" }> = {
        kind: "available",
        stoppedAt: new Date(sourceAuth.stoppedAt),
        exportFinal: async () => {
          const stored = await erasures.read(sourceAuth.finalBatch)
          return { envelope: stored.envelope as never, ciphertext: stored.ciphertext }
        },
        destination: {
          write: async () => ({ key: sourceAuth.finalBatch }),
          read: (key) => erasures.read(key),
        },
      }
      const plan = async () =>
        withClock(connectionString, async (clock) => {
          const result = await planFinalRecomposition({
            backupDirectory: paths.backup,
            signingPublicKeys,
            ageIdentity,
            clock,
            config,
            erasureSources: sources(),
            maxCoverageGapMs: 0,
            authorization: {
              ownerConfirmation: {
                kind: "restoration",
                owner: authorization.owner,
                backupId: authorization.backupId,
                confirmedAt: authorization.confirmedAt,
              },
              window: authorization.window,
            },
            source,
          })
          if ("regressed" in result) return null
          const entriesJson = canonicalJson(result.entries)
          const sha = (value: string): string => createHash("sha256").update(value).digest("hex")
          const base = {
            version: 1 as const,
            backupId: result.manifestId,
            sequence: result.sequence,
            coverageAt: result.coverageAt,
            minimumSequence: result.minimumSequence,
            exportedSequence: result.exportedSequence,
            entries: result.entries.length,
            entriesSha256: sha(entriesJson),
          }
          const summary = [
            `recomposition: backup=${result.manifestId}`,
            `sequence=${result.sequence} coverage=${result.coverageAt} exported_sequence=${result.exportedSequence} minimum_sequence=${result.minimumSequence} entries=${result.entries.length} entries_sha256=${base.entriesSha256}`,
          ]
          const identity = directoryIdentity(directory)!
          const digest = sha(
            canonicalJson({
              version: 1,
              action: "final-export-recomposition",
              directory: {
                path: directory,
                dev: identity.dev,
                ino: identity.ino,
                birthtime: identity.birthtime,
              },
              authorization: {
                ownerConfirmation: {
                  kind: "restoration",
                  owner: authorization.owner,
                  backupId: authorization.backupId,
                  confirmedAt: authorization.confirmedAt,
                },
                window: authorization.window,
                source: sourceAuth,
                incident: authorization.incident,
              },
              request: base,
              entries: result.entries,
              summary,
            })
          )
          return {
            result,
            base,
            summary,
            code: digest.slice(0, 12),
            entriesJson,
            occurredAt: toUtcTimestamp(await clock.now()),
          }
        })
      const announce = (current: NonNullable<Awaited<ReturnType<typeof plan>>>) =>
        `${current.summary.join("\n")}\n`
      if (confirm === undefined) {
        const current = await plan()
        if (current === null) {
          await write(
            process.stdout,
            "nothing to recompose: the final export is not behind the valid batches\n"
          )
          return
        }
        await write(
          process.stdout,
          `${announce(current)}nothing was changed; to write this recomposition request: restore-backup recompose --confirm ${current.code}\n`
        )
        return
      }
      const lock = await acquireOperationLock(directory)
      try {
        const current = await plan()
        if (current === null)
          throw new Error("nothing to recompose: the final export is not behind the valid batches")
        if (confirm !== current.code) {
          throw new Error(
            "the recomposition confirmation code does not match this plan; run --dry-run again"
          )
        }
        const payload = recompositionPayloadSchema.parse({
          version: 1,
          entries: current.result.entries,
        })
        const ciphertext = await encryptAge(
          new TextEncoder().encode(JSON.stringify(payload)),
          recipient
        )
        const request = recompositionRequestSchema.parse({
          ...current.base,
          ciphertextSha256: createHash("sha256").update(ciphertext).digest("hex"),
          ciphertextSize: String(ciphertext.byteLength),
          occurredAt: current.occurredAt,
        })
        const output = paths.recompose
        if (
          existsSync(join(output, RECOMPOSITION_REQUEST_FILE)) ||
          existsSync(join(output, RECOMPOSITION_CIPHERTEXT_FILE))
        ) {
          throw new Error("a recomposition request already exists in the working directory")
        }
        ensurePrivateDirectory(output)
        writeFileSync(join(output, RECOMPOSITION_REQUEST_FILE), JSON.stringify(request), {
          mode: 0o600,
          flag: "wx",
        })
        writeFileSync(join(output, RECOMPOSITION_CIPHERTEXT_FILE), ciphertext, {
          mode: 0o600,
          flag: "wx",
        })
        fsDurability.syncFile(join(output, RECOMPOSITION_REQUEST_FILE))
        fsDurability.syncFile(join(output, RECOMPOSITION_CIPHERTEXT_FILE))
        fsDurability.syncDirectory(output)
        await write(
          process.stdout,
          `${announce(current)}recomposition request written; the job with the signing key must run erasure-recompose --dry-run and --confirm\n`
        )
        return
      } finally {
        lock.release()
      }
    }
    const result = await withClock(connectionString, (clock) => {
      const bundle: RestorationBundleOptions = {
        backupDirectory: paths.backup,
        signingPublicKeys,
        ageIdentity,
        clock,
        config,
        erasureSources: sources(),
        maxCoverageGapMs: maxCoverageGapSeconds * 1_000,
        source: sourceFrom(authorization, directory, erasures),
        authorization: {
          ownerConfirmation: {
            kind: "restoration",
            owner: authorization.owner,
            backupId: authorization.backupId,
            confirmedAt: authorization.confirmedAt,
          },
          window: authorization.window,
        },
        alert: (alert) => {
          process.stderr.write(
            `restoration: ${alert.code} ${alert.source}/${printableName(alert.key)}\n`
          )
        },
      }
      return runRestorationStage(command as RestorationStage, {
        directory,
        bundle,
        incident: authorization.incident,
        connectionString,
        expectedMigrationsHash: expectedMigrationsHash!,
        ...(tempRoot === undefined ? {} : { tempRoot }),
        ...(confirm === undefined ? {} : { confirmationCode: confirm }),
      })
    })
    await write(process.stdout, describeResult(result))
  } catch (error) {
    if (error instanceof UsageError) {
      await write(process.stderr, `${error.message}${USAGE}`)
      process.exitCode = 1
      return
    }
    const cause = describeSafely(error, SAFE_FAILURE_PREFIXES)
    const hint = HINTS.find(([prefix]) => cause?.startsWith(prefix))?.[1]
    await write(
      process.stderr,
      `restoration failed${cause === null ? "" : `: ${cause}`}\n${hint === undefined ? "" : `${hint}\n`}`
    )
    // A termination signal already chose its own code.
    process.exitCode ??= 1
  }
}

await main()

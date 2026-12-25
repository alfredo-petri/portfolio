import { parseArgs } from "node:util"

import pg from "pg"

import { PostgresClock, type Clock } from "../clock.ts"
import { createLocalErasureDestination } from "../erasure-destination.ts"
import { verifyLocalBackup } from "../local-retention.ts"
import { validateConfigForRestoration } from "../restoration-config.ts"
import {
  configInventorySchema,
  parseAgeIdentity,
  restorationAuthorizationSchema,
  restorationPaths,
  writeClearConfig,
  type RestorationAuthorizationFile,
} from "../restoration-files.ts"
import type { RestorationBundleOptions, RestorationSource } from "../restoration.ts"
import { readSigningPublicKeys } from "../signing-keys.ts"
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
  UsageError,
  write,
} from "./support.ts"

const USAGE = `Usage: restore-backup <config | load | merge | verify> [--dry-run | --confirm <code>]
  config  writes the clear active configuration to PORTFOLIO_RESTORED_CONFIG_FILE
  load    restores the backup into a new, empty and provisioned database
  merge   applies the erasures and removes the restored access, after the migrations
  verify  checks the database before any traffic, after bootstrap-owner
load and merge show the target with --dry-run and only change it with the code printed there.
Required: PORTFOLIO_RESTORATION_DIRECTORY, PORTFOLIO_SIGNING_PUBLIC_KEYS,
PORTFOLIO_CONFIG_INVENTORY_FILE, PORTFOLIO_AGE_IDENTITY_FILE and, except for config,
PORTFOLIO_RESTORE_DATABASE_URL, PORTFOLIO_RESTORATION_AUTHORIZATION_FILE and
PORTFOLIO_EXPECTED_MIGRATIONS_HASH.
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
    "Export again from the original database with the writes stopped. There is no exception while it is accessible.",
  ],
  [
    "erasure batch ",
    "One rejected batch blocks the restoration. Compare it with the storage and download it again.",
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

const requireEnv = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name]
  if (!value) throw new UsageError()
  return value
}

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
  const { target, coverage, stage } = preview
  const lines = [
    `restoration ${stage}: backup=${preview.backupId}`,
    `target: database=${target.databaseName} oid=${target.databaseOid} cluster=${target.systemIdentifier}`,
    `coverage: sequence=${coverage.latestSequence ?? "none"} at=${coverage.latestCoverageAt ?? "none"} residual_seconds=${Math.ceil(coverage.residualWindowMs / 1_000)} total_loss_exception=${coverage.totalLossException}`,
    `erasures: erase=${preview.erasures.erase} keep=${preview.erasures.keep}`,
  ]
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
    const changes = command === "load" || command === "merge"
    if (
      !["config", "load", "merge", "verify"].includes(command ?? "") ||
      rest.length > 0 ||
      (changes ? dryRun === (confirm !== undefined) : dryRun || confirm !== undefined)
    ) {
      throw new UsageError()
    }
    const directory = requireEnv(env, "PORTFOLIO_RESTORATION_DIRECTORY")
    const signingPublicKeys = readSigningPublicKeys(env)
    if (!signingPublicKeys) throw new UsageError()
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
    const expectedMigrationsHash = requireEnv(env, "PORTFOLIO_EXPECTED_MIGRATIONS_HASH")
    if (!/^[0-9a-f]{32}$/.test(expectedMigrationsHash)) {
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
    const result = await withClock(connectionString, (clock) => {
      const bundle: RestorationBundleOptions = {
        backupDirectory: paths.backup,
        signingPublicKeys,
        ageIdentity,
        clock,
        config,
        erasureSources: [
          { kind: "erasures", destination: erasures },
          { kind: "hold", destination: createLocalErasureDestination(paths.hold) },
        ],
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
        expectedMigrationsHash,
        ...(confirm === undefined ? {} : { confirmationCode: confirm }),
      })
    })
    await write(process.stdout, describeResult(result))
  } catch (error) {
    if (error instanceof UsageError) {
      await write(process.stderr, USAGE)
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

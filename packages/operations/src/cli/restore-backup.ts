import { dirname } from "node:path"
import { parseArgs } from "node:util"

import pg from "pg"

import { requireComparedBatches } from "../batch-acquisition.ts"
import { PostgresClock, type Clock } from "../clock.ts"
import { createLocalErasureDestination } from "../erasure-destination.ts"
import { verifyLocalBackup } from "../local-retention.ts"
import { requestRecomposition, type RecompositionStep } from "../recomposition.ts"
import { acquireOperationLock } from "../lock.ts"
import { listRejectedBatches } from "../rejected-batches.ts"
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
  config     writes the clear active configuration to PORTFOLIO_RESTORED_CONFIG_FILE, in memory
  recompose  requests a new final export when the one of the original database went back
  load       restores the backup into a new, empty and provisioned database
  merge      applies the erasures and removes the restored access, after the migrations
  verify     checks the database before any traffic, after bootstrap-owner
recompose, load and merge show their plan with --dry-run and only act with the code printed there.
Required: PORTFOLIO_RESTORATION_DIRECTORY, PORTFOLIO_SIGNING_PUBLIC_KEYS,
PORTFOLIO_AGE_IDENTITY_FILE and, except for recompose, PORTFOLIO_CONFIG_INVENTORY_FILE. Except for
config, also PORTFOLIO_RESTORE_DATABASE_URL and PORTFOLIO_RESTORATION_AUTHORIZATION_FILE. load, merge
and verify need PORTFOLIO_EXPECTED_MIGRATIONS_HASH, and load needs PORTFOLIO_TEMP_DIRECTORY on tmpfs.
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
  "erasure operation ",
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
  "recomposition ",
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
    "final erasure export sequence regressed",
    "The original database knows fewer erasures than the batches, and exporting again gives the same result. Request the union with restore-backup recompose, sign it with erasure-recompose, download it and name the new batch.",
  ],
  [
    "final erasure export",
    "Export again from the original database with the writes stopped. There is no exception while it is accessible.",
  ],
  [
    "erasure batch ",
    "One rejected batch blocks the restoration. Download it again; if the storage no longer has it, see fetch-backup --set-aside.",
  ],
  [
    "erasure operation ",
    "The sources disagree about which message was erased, and choosing one could bring the other back. Investigate with the owner before anything else.",
  ],
  [
    "restoration state was not written",
    "The state is only accepted with the age identity that wrote it. Check PORTFOLIO_AGE_IDENTITY_FILE; if it is right, the file was changed: start again in a new working directory and database.",
  ],
  [
    "restoration check failed: exactly one active owner grant is required",
    "Run bootstrap-owner to create the owner grant before releasing traffic.",
  ],
  [
    "restoration check failed",
    "Do not release traffic. Find out what changed the database and restore again into a new one.",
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

const erasureSources = (directory: string): RestorationBundleOptions["erasureSources"] => {
  const paths = restorationPaths(directory)
  requireComparedBatches(directory)
  return [
    { kind: "erasures", destination: createLocalErasureDestination(paths.erasures) },
    { kind: "hold", destination: createLocalErasureDestination(paths.hold) },
    { kind: "local", destination: createLocalErasureDestination(paths.local) },
  ]
}

const authorizationFrom = ({
  owner,
  backupId,
  confirmedAt,
  window,
}: RestorationAuthorizationFile): RestorationBundleOptions["authorization"] => ({
  ownerConfirmation: { kind: "restoration", owner, backupId, confirmedAt },
  window,
})

const reportAlert: NonNullable<RestorationBundleOptions["alert"]> = (alert) => {
  const subject =
    alert.code === "erasure-conflict"
      ? `${alert.conflict.kind} operation=${alert.conflict.operationId}`
      : `${alert.source}/${printableName(alert.key)}`
  process.stderr.write(`restoration: ${alert.code} ${subject}\n`)
}

// The final export ran where the signing key lives (erasure-export) and was already verified in
// the storage. Here it is only read back, so this process never needs that key.
const availableSource = (
  { stoppedAt, finalBatch }: { stoppedAt: string; finalBatch: string },
  directory: string
): Extract<RestorationSource, { kind: "available" }> => {
  const erasures = createLocalErasureDestination(restorationPaths(directory).erasures)
  const read = async () => {
    const { envelope, ciphertext } = await erasures.read(finalBatch)
    return { envelope: envelope as never, ciphertext }
  }
  return {
    kind: "available",
    stoppedAt: new Date(stoppedAt),
    exportFinal: read,
    destination: { write: async () => ({ key: finalBatch }), read },
  }
}

const sourceFrom = (
  { source, owner }: RestorationAuthorizationFile,
  directory: string
): RestorationSource =>
  source.kind === "available"
    ? availableSource(source, directory)
    : {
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

const readAuthorization = (env: NodeJS.ProcessEnv): RestorationAuthorizationFile =>
  readPrivateJson(env, "PORTFOLIO_RESTORATION_AUTHORIZATION_FILE", restorationAuthorizationSchema)

const recompose = async ({
  env,
  directory,
  signingPublicKeys,
  ageIdentity,
  confirm,
}: {
  env: NodeJS.ProcessEnv
  directory: string
  signingPublicKeys: RestorationBundleOptions["signingPublicKeys"]
  ageIdentity: string
  confirm: string | undefined
}): Promise<RecompositionStep> => {
  const authorization = readAuthorization(env)
  const { source } = authorization
  if (source.kind !== "available") {
    throw new Error("recomposition requires an accessible original database")
  }
  const paths = restorationPaths(directory)
  return withClock(requireEnv(env, "PORTFOLIO_RESTORE_DATABASE_URL"), (clock) =>
    requestRecomposition({
      directory,
      bundle: {
        backupDirectory: paths.backup,
        signingPublicKeys,
        ageIdentity,
        clock,
        erasureSources: erasureSources(directory),
        authorization: authorizationFrom(authorization),
        source: availableSource(source, directory),
        alert: reportAlert,
      },
      ...(confirm === undefined ? {} : { confirmationCode: confirm }),
    })
  )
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
    const ageIdentity = parseAgeIdentity(readPrivateInput(env, "PORTFOLIO_AGE_IDENTITY_FILE"))
    if (command === "recompose") {
      const step = await recompose({ env, directory, signingPublicKeys, ageIdentity, confirm })
      const outcome = step.executed
        ? "recomposition requested; the job that has the signing key now runs erasure-recompose"
        : `nothing was changed; to request it: restore-backup recompose --confirm ${step.confirmationCode}`
      await write(process.stdout, `${[...step.summary, outcome].join("\n")}\n`)
      return
    }
    const inventory = readPrivateJson(env, "PORTFOLIO_CONFIG_INVENTORY_FILE", configInventorySchema)
    const config = { directory: paths.config, inventory }

    if (command === "config") {
      const output = requireEnv(env, "PORTFOLIO_RESTORED_CONFIG_FILE")
      if (!isMemoryBacked(dirname(output))) {
        throw new Error("PORTFOLIO_RESTORED_CONFIG_FILE must be in memory (ramfs or tmpfs)")
      }
      const lock = await acquireOperationLock(paths.state)
      try {
        const manifest = await verifyLocalBackup({ directory: paths.backup, signingPublicKeys })
        const active = await validateConfigForRestoration({ manifest, config, ageIdentity })
        writeClearConfig(output, JSON.stringify(active.payload))
        await write(process.stdout, `active configuration written: version=${active.version}\n`)
      } finally {
        lock.release()
      }
      return
    }

    const connectionString = requireEnv(env, "PORTFOLIO_RESTORE_DATABASE_URL")
    const tempRoot = command === "load" ? requireEnv(env, "PORTFOLIO_TEMP_DIRECTORY") : undefined
    const expectedMigrationsHash = requireEnv(env, "PORTFOLIO_EXPECTED_MIGRATIONS_HASH")
    if (!/^[0-9a-f]{32}$/.test(expectedMigrationsHash)) {
      throw new Error("PORTFOLIO_EXPECTED_MIGRATIONS_HASH must be the hash of the release manifest")
    }
    const authorization = readAuthorization(env)
    const maxCoverageGapSeconds = parseSeconds(
      env.PORTFOLIO_MAX_COVERAGE_GAP_SECONDS,
      DEFAULT_MAX_COVERAGE_GAP_SECONDS,
      "PORTFOLIO_MAX_COVERAGE_GAP_SECONDS"
    )
    const result = await withClock(connectionString, (clock) => {
      const bundle: RestorationBundleOptions = {
        backupDirectory: paths.backup,
        signingPublicKeys,
        ageIdentity,
        clock,
        config,
        erasureSources: erasureSources(directory),
        rejectedBatches: listRejectedBatches(directory, signingPublicKeys),
        maxCoverageGapMs: maxCoverageGapSeconds * 1_000,
        source: sourceFrom(authorization, directory),
        authorization: authorizationFrom(authorization),
        alert: reportAlert,
      }
      return runRestorationStage(command as RestorationStage, {
        directory,
        bundle,
        incident: authorization.incident,
        connectionString,
        expectedMigrationsHash,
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

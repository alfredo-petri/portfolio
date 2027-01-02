import { parseArgs } from "node:util"

import pg from "pg"
import type { z } from "zod"

import { PostgresClock, type UtcTimestamp } from "../clock.ts"
import type { TreeSummary } from "../filesystem-isolation.ts"
import { utcTimestampSchema } from "../formats.ts"
import { acquireOperationLock } from "../lock.ts"
import {
  auditOriginRefusal,
  checkIsolatedOriginExpiry,
  DEFAULT_ORIGIN_RETENTION_DAYS,
  MAX_ORIGIN_RETENTION_DAYS,
  discardConfirmationSchema,
  discardIsolatedOrigin,
  identityConfirmationSchema,
  originPlanCode,
  OriginClusterError,
  provenDiscard,
  readIsolatedOrigin,
  recoverLegacyOriginIdentity,
  registerIsolatedOrigin,
  summarizeOrigin,
  type IsolatedOriginState,
} from "../origin-isolation.ts"
import {
  describeSafely,
  INPUT_PREFIXES,
  readPrivateJson,
  requireEnv,
  UsageError,
  write,
} from "./support.ts"

const USAGE = `Usage: isolated-origin <register | status | discard | recover> --origin-id <id> [--dry-run | --confirm <code> | --discarded]
  register  records the stopped origin and its discard deadline, from the switch instant
  status    exits with 1 while the deadline is over and the origin was not discarded, or when the
            recorded deadline is longer than the maximum; after a discard, shows the entry of the
            audit that proves it. With --discarded, exits with 0 only when the state records the
            discard and the audit has its own entry, and says "discard proved: <id>" in a line
  discard   removes the registered origin
  recover   records the identity of the origin: after a reboot changed the device number
            (origin-identity-change) or when the state has none (origin-identity)
register, discard and recover show their plan with --dry-run and only act with the code printed there.
Required: DATABASE_URL of the active database (login portfolio_backup) and, except for status,
PORTFOLIO_ORIGIN_STATE_DIRECTORY and PORTFOLIO_ACTIVE_DATA_PATH. register also needs
PORTFOLIO_ORIGIN_DATA_PATH and PORTFOLIO_ORIGIN_SWITCHED_AT (UTC, when traffic left the origin), and
accepts PORTFOLIO_ORIGIN_RETENTION_DAYS (${DEFAULT_ORIGIN_RETENTION_DAYS} by default, at most ${MAX_ORIGIN_RETENTION_DAYS});
discard and recover need PORTFOLIO_ORIGIN_CONFIRMATION_FILE.
`

const SAFE_FAILURE_PREFIXES = [
  ...INPUT_PREFIXES,
  "an isolated origin is already registered here",
  "origin ",
] as const

// Every refusal leaves the origin as it was. The text says what to check before repeating.
const HINTS: Readonly<Record<string, string>> = {
  active_database_unavailable:
    "The active PostgreSQL answered the time and not the identity of its cluster. Check the login of DATABASE_URL. Nothing was changed.",
  active_server_not_visible:
    "The job cannot see the active PostgreSQL, so it could not see one using the origin either. Run it with --pid=host and --cap-add SYS_PTRACE, on the host of the active database.",
  active_target_mismatch:
    "PORTFOLIO_ACTIVE_DATA_PATH is not the data of the database in DATABASE_URL. Check whether the two volumes were swapped.",
  active_target_unavailable: "PORTFOLIO_ACTIVE_DATA_PATH does not exist. Mount the active volume.",
  already_discarded: "The state already records the discard of this origin.",
  audit_failed:
    "The origin was removed, but the audit could not be written. Fix the state directory and repeat with a new confirmation.",
  clock_unavailable:
    "The active PostgreSQL did not answer, and it is the only clock of the deadline. Nothing was changed; an attempt with --confirm is recorded as refused, without an instant. Bring it back and run --dry-run again.",
  confirmation_identity_mismatch:
    "Read the identity again with stat -c '%d %i' inside the job and confirm those values.",
  confirmation_in_future: "Use an instant of the active database clock that already passed.",
  confirmation_kind_invalid:
    "This confirmation is for another operation. See the kinds in the operator guide.",
  confirmation_origin_mismatch: "The confirmation names another origin.",
  confirmation_predates_removal:
    "An earlier attempt was interrupted after the removal began. The owner must confirm again.",
  identity_already_recorded: "Nothing to recover: the identity matches. Continue with discard.",
  origin_mismatch: "Another origin is registered in this state directory.",
  refusal_not_audited:
    "Nothing was changed, and the refusal of this attempt could not be recorded. Fix the state directory before another one.",
  removal_failed:
    "Part of the origin may be gone; the rest is under its original name. Fix the cause and repeat.",
  removal_not_durable: "The disk did not confirm the removal. Check it and repeat.",
  removal_state_incomplete:
    "A directory was recreated at the path of the origin while its data is in quarantine. Move the recreated directory away and repeat.",
  removal_unproven:
    "The origin is absent, but the directory that held it is not the recorded one. Mount the volume of the origin and repeat. A state written before that directory was recorded stays pending: nothing proves the discard.",
  removal_unverified: "The origin is still there. Check the permissions of the job and repeat.",
  retention_period_not_elapsed: "Wait for the deadline shown above.",
  target_changed: "The origin changed after the simulation and was kept. Find out what changed it.",
  state_write_failed: "The state directory could not be written. Fix it and repeat.",
  target_contains_mount:
    "Something is mounted inside the origin, or the origin is itself a mount point. Mount the volume one level above it, and unmount the rest.",
  target_identity_mismatch:
    "The directory is not the registered origin. After a reboot changed the device number, use recover. Otherwise keep it and find the origin.",
  target_identity_unavailable:
    "The state has no complete identity of the origin. With the origin present, use recover; if it is absent, nothing proves that it was discarded.",
  target_in_use:
    "Another process mounts the volume, or PostgreSQL uses the directory. Stop and remove that container. After an unclean stop, remove postmaster.pid only once no container uses the volume.",
  target_invalid: "The origin contains the state directory. Use another state directory.",
  target_is_active_database:
    "The target belongs to the active database. Check whether the two paths were swapped. Nothing was changed.",
  target_is_symlink: "Register and mount the real directory, not a link.",
  target_isolation_unverifiable:
    "The job could not prove that the origin and the active database are separate. Check that it can read both trees and that every tablespace and WAL link of the active database is mounted at the same path.",
  target_missing: "The origin is not at its path. Mount its volume; nothing proves a discard.",
  target_not_removable:
    "The job user cannot remove everything, so nothing was removed. Use the job user of the operator guide (root with only DAC_OVERRIDE and SYS_PTRACE).",
}

// Refusals of the registration, which come as errors.
const REGISTRATION_HINTS: Readonly<Record<string, string | undefined>> = {
  "origin target cannot be a symbolic link": HINTS.target_is_symlink,
  "origin target cannot contain the isolation state": HINTS.target_invalid,
  "origin target contains or shares a mount": HINTS.target_contains_mount,
  "origin target does not exist": HINTS.target_missing,
  "origin target is in use": HINTS.target_in_use,
  "origin target is the active database": HINTS.target_is_active_database,
  "origin target isolation cannot be verified": HINTS.target_isolation_unverifiable,
}

class Refusal extends Error {
  readonly reason: string

  constructor(reason: string) {
    super(reason)
    this.reason = reason
  }
}

const readActiveSystemIdentifier = async (client: pg.Client): Promise<string> => {
  const { rows } = await client.query<{ id: string }>(
    "select system_identifier::text as id from pg_catalog.pg_control_system()"
  )
  return rows[0]!.id
}

const describeState = (state: IsolatedOriginState): string =>
  `origin: id=${state.originId} path=${JSON.stringify(state.targetPath)} switched_at=${state.switchedAt} discard_after=${state.discardAfter}\n`

const describeTree = (tree: TreeSummary | null): string =>
  tree === null
    ? "tree: absent, removed by an interrupted attempt\n"
    : `tree: entries=${tree.entries} bytes=${tree.bytes} digest=${tree.digest.slice(0, 16)}\n`

const PLAN_CHANGED = "origin confirmation code does not match this plan; run --dry-run again"

const main = async (): Promise<void> => {
  process.umask(0o077)
  const env = process.env
  let lock: Awaited<ReturnType<typeof acquireOperationLock>> | undefined
  let client: pg.Client | undefined
  try {
    let parsed
    try {
      parsed = parseArgs({
        allowPositionals: true,
        options: {
          "origin-id": { type: "string" },
          "dry-run": { type: "boolean" },
          confirm: { type: "string" },
          discarded: { type: "boolean" },
        },
      })
    } catch {
      throw new UsageError()
    }
    const [command, ...rest] = parsed.positionals
    const originId = parsed.values["origin-id"]
    const dryRun = parsed.values["dry-run"] === true
    const confirm = parsed.values.confirm
    const mustBeDiscarded = parsed.values.discarded === true
    if (
      !["register", "status", "discard", "recover"].includes(command ?? "") ||
      rest.length > 0 ||
      originId === undefined ||
      (mustBeDiscarded && command !== "status") ||
      (command === "status" ? dryRun || confirm !== undefined : dryRun === (confirm !== undefined))
    ) {
      throw new UsageError()
    }
    const directory = requireEnv(env, "PORTFOLIO_ORIGIN_STATE_DIRECTORY")
    const connectionString = requireEnv(env, "DATABASE_URL")
    const activeTargetPath =
      command === "status" ? "" : requireEnv(env, "PORTFOLIO_ACTIVE_DATA_PATH")
    const targetPath =
      command === "register" ? requireEnv(env, "PORTFOLIO_ORIGIN_DATA_PATH") : undefined
    const switchedAtRaw =
      command === "register" ? requireEnv(env, "PORTFOLIO_ORIGIN_SWITCHED_AT") : undefined

    // From here on, whatever stops a discard or a recovery that came with its code is recorded, once.
    // What the API refuses after the checks below is recorded there.
    let clock: PostgresClock | null = null
    const isAttempt = (command === "discard" || command === "recover") && confirm !== undefined
    const refuse = async (
      reason: string,
      error: unknown = new Refusal(reason),
      confirmedAt?: string
    ): Promise<never> => {
      if (isAttempt) {
        try {
          await auditOriginRefusal({
            directory,
            action: command === "discard" ? "origin.discard" : "origin.identity",
            reason,
            clock,
            confirmedAt: confirmedAt as UtcTimestamp | undefined,
          })
        } catch {
          throw new Refusal("refusal_not_audited")
        }
      }
      throw error
    }

    lock = await acquireOperationLock(directory)
    // Only a state that can be trusted says what an attempt was about.
    if (isAttempt) readIsolatedOrigin(directory)
    try {
      client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 })
      client.on("error", () => undefined)
      await client.connect()
    } catch (error) {
      return await refuse("clock_unavailable", isAttempt ? undefined : error)
    }
    clock = new PostgresClock(client)

    if (command === "status") {
      const { state, due, discarded, overlong } = await checkIsolatedOriginExpiry({
        directory,
        clock,
        alert: () => undefined,
      })
      if (state.originId !== originId) throw new Refusal("origin_mismatch")
      await write(process.stdout, describeState(state))
      if (due) throw new Error("origin deadline is over and it was not discarded")
      if (overlong) {
        throw new Error(
          `origin deadline is more than ${MAX_ORIGIN_RETENTION_DAYS} days after the switch; it is kept until then, and must be registered again with a shorter one`
        )
      }
      if (!discarded) {
        await write(process.stdout, "origin isolated\n")
        if (mustBeDiscarded) throw new Error("origin was not discarded")
        return
      }
      const proof = provenDiscard(directory)
      const audited =
        proof === null
          ? "no"
          : `action=${proof.action} origin=${proof.originId} target=${JSON.stringify(proof.target)} at=${proof.occurredAt} result=${proof.result}`
      await write(
        process.stdout,
        `origin discarded at ${state.discardedAt}\ndiscard audited: ${audited}\n`
      )
      if (mustBeDiscarded) {
        if (proof === null) throw new Error("origin discard is not proved by its audit")
        await write(process.stdout, `discard proved: ${state.originId}\n`)
      }
      return
    }

    const activeSystemIdentifier = await readActiveSystemIdentifier(client).catch(
      (error: unknown) => refuse("active_database_unavailable", isAttempt ? undefined : error)
    )
    const activeDescription = `active database: path=${JSON.stringify(activeTargetPath)} cluster=${activeSystemIdentifier}\n`
    const active = { path: activeTargetPath, cluster: activeSystemIdentifier }
    const nothingChanged = (verb: string, code: string): string =>
      `nothing was changed; to execute: isolated-origin ${verb} --origin-id ${originId} --confirm ${code}\n`

    if (command === "register") {
      if (!utcTimestampSchema.safeParse(switchedAtRaw).success) {
        throw new Error(
          "origin switch instant must be a UTC timestamp (PORTFOLIO_ORIGIN_SWITCHED_AT)"
        )
      }
      const switchedAt = new Date(switchedAtRaw!)
      const createdAt = Number(BigInt(activeSystemIdentifier) >> 32n)
      if (Math.floor(switchedAt.getTime() / 1_000) < createdAt) {
        throw new Error("origin switch instant precedes the active database cluster")
      }
      const days = env.PORTFOLIO_ORIGIN_RETENTION_DAYS
      if (
        days !== undefined &&
        (!/^[1-9][0-9]{0,8}$/.test(days) || Number(days) > MAX_ORIGIN_RETENTION_DAYS)
      ) {
        throw new Error(
          `PORTFOLIO_ORIGIN_RETENTION_DAYS must be a whole number of days, at most ${MAX_ORIGIN_RETENTION_DAYS}`
        )
      }
      const retentionDays = days === undefined ? DEFAULT_ORIGIN_RETENTION_DAYS : Number(days)
      const registration = {
        directory,
        originId,
        targetPath: targetPath!,
        activeTargetPath,
        activeSystemIdentifier,
        clock,
        retentionDays,
        switchedAt,
      }
      const state = await registerIsolatedOrigin({ ...registration, simulate: true })
      const tree = summarizeOrigin(state)
      const summary = `${describeState(state)}${activeDescription}${describeTree(tree)}`
      const code = originPlanCode({
        action: "register",
        directory,
        state,
        active,
        tree,
        confirmation: null,
        summary,
      })
      await write(process.stdout, summary)
      if (confirm === undefined) {
        await write(process.stdout, nothingChanged("register", code))
        return
      }
      if (confirm !== code) throw new Error(PLAN_CHANGED)
      await registerIsolatedOrigin({ ...registration, expected: state })
      await write(process.stdout, "origin registered\n")
      return
    }

    const state = readIsolatedOrigin(directory)
    if (state.originId !== originId) return await refuse("origin_mismatch")
    const readConfirmation = async <T>(schema: z.ZodType<T>): Promise<T> => {
      try {
        return readPrivateJson(env, "PORTFOLIO_ORIGIN_CONFIRMATION_FILE", schema)
      } catch (error) {
        const isMissing = error instanceof UsageError
        return refuse(isMissing ? "confirmation_required" : "confirmation_invalid", error)
      }
    }
    // Reading the origin may fail for a reason of the disk, which is no answer about it.
    const inspect = async <T>(read: () => T | Promise<T>): Promise<T> => {
      try {
        return await read()
      } catch (error) {
        return refuse("origin_inspection_failed", error)
      }
    }
    const header = `${describeState(state)}${activeDescription}`

    if (command === "recover") {
      const confirmation = await readConfirmation(identityConfirmationSchema)
      const { confirmedAt } = confirmation
      const recovery = {
        directory,
        originId,
        clock,
        activeTargetPath,
        activeSystemIdentifier,
        confirmation,
      }
      const simulated = await inspect(() =>
        recoverLegacyOriginIdentity({ ...recovery, simulate: true })
      )
      if (!simulated.recovered) {
        await write(process.stdout, header)
        return await refuse(simulated.reason, undefined, confirmedAt)
      }
      const next = simulated.state
      const tree = await inspect(() => summarizeOrigin(state))
      const summary = `${header}${describeTree(tree)}identity: dev=${next.targetDev} ino=${next.targetIno}\n`
      const code = originPlanCode({
        action: "recover",
        directory,
        state,
        next,
        active,
        tree,
        confirmation,
        summary,
      })
      await write(process.stdout, summary)
      if (confirm === undefined) {
        await write(process.stdout, nothingChanged("recover", code))
        return
      }
      if (confirm !== code) {
        await refuse("confirmation_code_mismatch", new Error(PLAN_CHANGED), confirmedAt)
      }
      const result = await recoverLegacyOriginIdentity({ ...recovery, expected: next })
      if (!result.recovered) throw new Refusal(result.reason)
      await write(process.stdout, "origin identity recorded\n")
      return
    }

    const confirmation = await readConfirmation(discardConfirmationSchema)
    const { confirmedAt } = confirmation
    const discard = {
      directory,
      originId,
      clock,
      activeTargetPath,
      activeSystemIdentifier,
      confirmation,
    }
    const simulated = await inspect(() => discardIsolatedOrigin({ ...discard, simulate: true }))
    if (!simulated.discarded && simulated.reason !== "simulated") {
      await write(process.stdout, header)
      return await refuse(simulated.reason, undefined, confirmedAt)
    }
    const tree = await inspect(() => summarizeOrigin(state))
    const summary = `${header}${describeTree(tree)}`
    const code = originPlanCode({
      action: "discard",
      directory,
      state,
      active,
      tree,
      confirmation,
      summary,
    })
    await write(process.stdout, summary)
    if (confirm === undefined) {
      await write(process.stdout, nothingChanged("discard", code))
      return
    }
    if (confirm !== code) {
      await refuse("confirmation_code_mismatch", new Error(PLAN_CHANGED), confirmedAt)
    }
    const result = await discardIsolatedOrigin({ ...discard, expectedTree: tree })
    if (!result.discarded) throw new Refusal(result.reason)
    await write(process.stdout, "origin discarded\n")
  } catch (error) {
    process.exitCode = 1
    if (error instanceof UsageError) {
      await write(process.stderr, `${error.message}${USAGE}`)
      return
    }
    const reason =
      error instanceof Refusal || error instanceof OriginClusterError ? error.reason : null
    const cause = reason ?? describeSafely(error, SAFE_FAILURE_PREFIXES)
    const hint = HINTS[cause ?? ""] ?? REGISTRATION_HINTS[cause ?? ""]
    await write(
      process.stderr,
      `isolated origin failed${cause === null ? "" : `: ${cause}`}\n${hint === undefined ? "" : `${hint}\n`}`
    )
  } finally {
    await client?.end().catch(() => undefined)
    lock?.release()
  }
}

await main()

import { parseArgs } from "node:util"

import pg from "pg"
import { z } from "zod"

import { PostgresClock } from "../clock.ts"
import { utcTimestampSchema } from "../formats.ts"
import { acquireOperationLock } from "../lock.ts"
import {
  checkIsolatedOriginExpiry,
  DEFAULT_ORIGIN_RETENTION_DAYS,
  discardIsolatedOrigin,
  originConfirmationCode,
  OriginClusterError,
  readIsolatedOrigin,
  recoverLegacyOriginIdentity,
  registerIsolatedOrigin,
  type IsolatedOriginState,
} from "../origin-isolation.ts"
import { describeSafely, INPUT_PREFIXES, readPrivateJson, UsageError, write } from "./support.ts"

const USAGE = `Usage: isolated-origin <register | status | discard | recover> --origin-id <id> [--dry-run | --confirm <code>]
  register  records the stopped origin and its discard deadline
  status    exits with 1 while the deadline is over and the origin was not discarded
  discard   removes the registered origin; --dry-run shows the target and the code to confirm
  recover   records again the identity of the origin after a reboot changed the device number
Required: DATABASE_URL of the active database (login portfolio_backup),
PORTFOLIO_ORIGIN_STATE_DIRECTORY and, except for status, PORTFOLIO_ACTIVE_DATA_PATH.
register also needs PORTFOLIO_ORIGIN_DATA_PATH; discard --confirm and recover need
PORTFOLIO_ORIGIN_CONFIRMATION_FILE.
`

const instant = { originId: z.string().min(1), owner: z.string().trim().min(1) }
const discardConfirmationSchema = z.strictObject({
  kind: z.literal("origin-discard"),
  ...instant,
  confirmedAt: utcTimestampSchema,
})
const identityConfirmationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("origin-identity"),
    ...instant,
    confirmedAt: utcTimestampSchema,
  }),
  z.strictObject({
    kind: z.literal("origin-identity-change"),
    ...instant,
    confirmedAt: utcTimestampSchema,
    targetDev: z.string().regex(/^[0-9]+$/),
    targetIno: z.string().regex(/^[0-9]+$/),
  }),
])

const SAFE_FAILURE_PREFIXES = [
  ...INPUT_PREFIXES,
  "an isolated origin is already registered here",
  "origin ",
] as const

// Every refusal leaves the origin as it was. The text says what to check before repeating.
const HINTS: Readonly<Record<string, string>> = {
  active_server_not_visible:
    "The job cannot see the active PostgreSQL, so it could not see one using the origin either. Run it with --pid=host and --cap-add SYS_PTRACE, on the host of the active database.",
  active_target_mismatch:
    "PORTFOLIO_ACTIVE_DATA_PATH is not the data of the database in DATABASE_URL. Check whether the two volumes were swapped.",
  active_target_unavailable: "PORTFOLIO_ACTIVE_DATA_PATH does not exist. Mount the active volume.",
  already_discarded: "The state already records the discard of this origin.",
  audit_failed:
    "The origin was removed, but the audit could not be written. Fix the state directory and repeat with a new confirmation.",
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
  removal_failed:
    "Part of the origin may be gone; the rest is under its original name. Fix the cause and repeat.",
  removal_not_durable: "The disk did not confirm the removal. Check it and repeat.",
  removal_state_incomplete:
    "A directory was recreated at the path of the origin while its data is in quarantine. Move the recreated directory away and repeat.",
  removal_unproven:
    "The origin is absent, but the directory that held it is not the recorded one. Mount the volume of the origin and repeat. A state written before that directory was recorded stays pending: nothing proves the discard.",
  removal_unverified: "The origin is still there. Check the permissions of the job and repeat.",
  retention_period_not_elapsed: "Wait for the deadline shown above.",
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
const REGISTRATION_REASONS: Readonly<Record<string, string>> = {
  "origin target cannot be a symbolic link": "target_is_symlink",
  "origin target cannot contain the isolation state": "target_invalid",
  "origin target contains or shares a mount": "target_contains_mount",
  "origin target does not exist": "target_missing",
  "origin target is in use": "target_in_use",
  "origin target is the active database": "target_is_active_database",
  "origin target isolation cannot be verified": "target_isolation_unverifiable",
}

const requireEnv = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name]
  if (!value) throw new UsageError()
  return value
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
        },
      })
    } catch {
      throw new UsageError()
    }
    const [command, ...rest] = parsed.positionals
    const originId = parsed.values["origin-id"]
    const dryRun = parsed.values["dry-run"] === true
    const confirm = parsed.values.confirm
    if (
      !["register", "status", "discard", "recover"].includes(command ?? "") ||
      rest.length > 0 ||
      originId === undefined ||
      (command === "discard" ? dryRun === (confirm !== undefined) : dryRun || confirm !== undefined)
    ) {
      throw new UsageError()
    }
    const directory = requireEnv(env, "PORTFOLIO_ORIGIN_STATE_DIRECTORY")
    const connectionString = requireEnv(env, "DATABASE_URL")
    const activeTargetPath =
      command === "status" ? "" : requireEnv(env, "PORTFOLIO_ACTIVE_DATA_PATH")
    const targetPath =
      command === "register" ? requireEnv(env, "PORTFOLIO_ORIGIN_DATA_PATH") : undefined

    lock = await acquireOperationLock(directory)
    client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 })
    client.on("error", () => undefined)
    await client.connect()
    const clock = new PostgresClock(client)

    if (command === "status") {
      const { state, due, discarded } = await checkIsolatedOriginExpiry({
        directory,
        clock,
        alert: () => undefined,
      })
      if (state.originId !== originId) throw new Refusal("origin_mismatch")
      await write(process.stdout, describeState(state))
      if (due) throw new Error("origin deadline is over and it was not discarded")
      await write(
        process.stdout,
        discarded ? `origin discarded at ${state.discardedAt}\n` : "origin isolated\n"
      )
      return
    }

    const activeSystemIdentifier = await readActiveSystemIdentifier(client)
    const active = `active database: path=${JSON.stringify(activeTargetPath)} cluster=${activeSystemIdentifier}\n`
    if (command === "register") {
      const days = env.PORTFOLIO_ORIGIN_RETENTION_DAYS
      if (days !== undefined && !/^[1-9][0-9]{0,3}$/.test(days)) {
        throw new Error("PORTFOLIO_ORIGIN_RETENTION_DAYS must be a whole number of days")
      }
      const state = await registerIsolatedOrigin({
        directory,
        originId,
        targetPath: targetPath!,
        activeTargetPath,
        activeSystemIdentifier,
        clock,
        retentionDays: days === undefined ? DEFAULT_ORIGIN_RETENTION_DAYS : Number(days),
      })
      await write(process.stdout, `${describeState(state)}${active}origin registered\n`)
      return
    }

    const state = readIsolatedOrigin(directory)
    await write(process.stdout, `${describeState(state)}${active}`)
    const base = { directory, originId, clock, activeTargetPath, activeSystemIdentifier }
    if (command === "recover") {
      const confirmation = readPrivateJson(
        env,
        "PORTFOLIO_ORIGIN_CONFIRMATION_FILE",
        identityConfirmationSchema
      )
      const result = await recoverLegacyOriginIdentity({ ...base, confirmation })
      if (!result.recovered) throw new Refusal(result.reason)
      await write(process.stdout, "origin identity recorded\n")
      return
    }

    const code = originConfirmationCode(state, activeSystemIdentifier)
    if (confirm === undefined) {
      const result = await discardIsolatedOrigin({ ...base, simulate: true })
      if (result.discarded || result.reason !== "simulated") {
        throw new Refusal(result.discarded ? "state_write_failed" : result.reason)
      }
      await write(
        process.stdout,
        `nothing was changed; to remove this origin: isolated-origin discard --origin-id ${originId} --confirm ${code}\n`
      )
      return
    }
    if (confirm !== code) {
      throw new Error("origin confirmation code does not match this origin and active database")
    }
    const confirmation = readPrivateJson(
      env,
      "PORTFOLIO_ORIGIN_CONFIRMATION_FILE",
      discardConfirmationSchema
    )
    const result = await discardIsolatedOrigin({ ...base, confirmation })
    if (!result.discarded) throw new Refusal(result.reason)
    await write(process.stdout, "origin discarded\n")
  } catch (error) {
    process.exitCode = 1
    if (error instanceof UsageError) {
      await write(process.stderr, USAGE)
      return
    }
    const reason =
      error instanceof Refusal || error instanceof OriginClusterError ? error.reason : null
    const cause = reason ?? describeSafely(error, SAFE_FAILURE_PREFIXES)
    const hint = HINTS[reason ?? REGISTRATION_REASONS[cause ?? ""] ?? ""]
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

// Everything that each restoration command reads. It is a contract with three users: the CLI tests
// change every row between the simulation and the confirmation, a recorder inside the real processes
// refuses a read that is not here, and the guide test compares the mounts and variables of each job.
//
// `digest` says that the input is part of the confirmation code. Otherwise `why` says why the code
// does not need it, and changing it must leave the code valid.
type Digest = { digest: true } | { digest: false; why: string }
type Input = Digest & {
  // Not every run gives it.
  optional?: true
}
type WorkInput = Input & { access: "ro" | "rw" }

export type CommandInputs = {
  // Without a code there is nothing to compare; the reason is about the whole command.
  confirmation: true | string
  arguments: Record<string, Input>
  env: Record<string, Input>
  // Directories of the working directory, or of the state directory of an origin.
  work: Record<string, WorkInput>
  // Databases, storage and clock.
  world: Record<string, Input>
}

const IN = { digest: true } as const
const out = (why: string) => ({ digest: false, why }) as const
const optional = <T extends Input>(input: T) => ({ ...input, optional: true }) as const

const CREDENTIAL = out("a credential: it opens the bucket and does not choose what is written")
const TRANSPORT = out("how the request is signed or checked; the bytes are the same")
const CLOCK = out("always moving; it is compared with the window and with the signed instants")
const LOCK = "lock and audit: written, and never decide anything"

const storage = {
  PORTFOLIO_R2_ENDPOINT: IN,
  PORTFOLIO_R2_BUCKET: IN,
  PORTFOLIO_R2_ACCESS_KEY_ID: CREDENTIAL,
  PORTFOLIO_R2_SECRET_ACCESS_KEY: CREDENTIAL,
  PORTFOLIO_R2_REGION: optional(TRANSPORT),
  PORTFOLIO_R2_CHECKSUM: optional(TRANSPORT),
} as const

// The single-key pair is only read when the full history is absent. The key it resolves to enters
// every digest that has PORTFOLIO_SIGNING_PUBLIC_KEYS; the variable names do not.
const alternativeKeys = {
  PORTFOLIO_SIGNING_KEY_REF: optional(
    out(
      "only read when PORTFOLIO_SIGNING_PUBLIC_KEYS is absent; the resolved key enters the digest"
    )
  ),
  PORTFOLIO_SIGNING_PUBLIC_KEY: optional(
    out(
      "only read when PORTFOLIO_SIGNING_PUBLIC_KEYS is absent; the resolved key enters the digest"
    )
  ),
} as const

const stage = {
  PORTFOLIO_RESTORATION_DIRECTORY: IN,
  PORTFOLIO_SIGNING_PUBLIC_KEYS: IN,
  ...alternativeKeys,
  PORTFOLIO_AGE_IDENTITY_FILE: IN,
  PORTFOLIO_CONFIG_INVENTORY_FILE: IN,
  PORTFOLIO_RESTORE_DATABASE_URL: IN,
  PORTFOLIO_RESTORATION_AUTHORIZATION_FILE: IN,
  PORTFOLIO_EXPECTED_MIGRATIONS_HASH: IN,
  PORTFOLIO_MAX_COVERAGE_GAP_SECONDS: optional(IN),
} as const

const sources = {
  backup: { ...IN, access: "ro" },
  config: { ...IN, access: "ro" },
  erasures: { ...IN, access: "ro" },
  hold: { ...IN, access: "ro" },
  local: { ...IN, access: "ro" },
  rejected: { ...IN, access: "ro" },
} as const

const fetched = {
  PORTFOLIO_RESTORATION_DIRECTORY: IN,
  PORTFOLIO_SIGNING_PUBLIC_KEYS: IN,
  ...alternativeKeys,
  PORTFOLIO_CONFIG_INVENTORY_FILE: IN,
  PORTFOLIO_HOST_ERASURE_DIRECTORY: optional(IN),
} as const
const fetchedWork = {
  ".tmp": { ...IN, access: "rw" },
  backup: { ...IN, access: "rw" },
  config: { ...IN, access: "rw" },
  erasures: { ...IN, access: "rw" },
  hold: { ...IN, access: "rw" },
  local: { ...IN, access: "rw" },
  expired: { ...IN, access: "rw" },
  rejected: { ...IN, access: "rw" },
  state: { ...IN, access: "rw" },
} as const

const origin = {
  DATABASE_URL: IN,
  PORTFOLIO_ORIGIN_STATE_DIRECTORY: IN,
  PORTFOLIO_ACTIVE_DATA_PATH: IN,
} as const
const originWorld = {
  "active cluster": IN,
  "origin tree": IN,
  "active tree": out(
    "a running database changes all the time; it is only proved to be another one"
  ),
  "host processes": out("whoever uses the origin is looked for again right before the removal"),
  clock: CLOCK,
} as const

const command = <T extends CommandInputs>(inputs: T): T => inputs

export const COMMANDS = {
  "fetch-backup --list": command({
    confirmation: "reads names and changes nothing",
    arguments: {},
    env: storage,
    work: {},
    world: { bucket: IN },
  }),
  "fetch-backup --set": command({
    confirmation: "only adds verified copies to the working directory",
    arguments: { set: IN },
    env: { ...storage, ...fetched },
    work: fetchedWork,
    world: { bucket: IN, "batches of the host": IN },
  }),
  "fetch-backup --offline": command({
    confirmation: "only adds verified copies to the working directory",
    arguments: { set: IN },
    env: fetched,
    work: fetchedWork,
    world: { "batches of the host": IN },
  }),
  "fetch-backup --set-aside": command({
    confirmation: true,
    arguments: { batch: IN },
    env: {
      ...storage,
      PORTFOLIO_RESTORATION_DIRECTORY: IN,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: IN,
      ...alternativeKeys,
    },
    work: {
      erasures: { ...IN, access: "rw" },
      hold: { ...IN, access: "rw" },
      local: { ...IN, access: "rw" },
      rejected: { ...out("only the destination; an existing copy is kept apart"), access: "rw" },
      state: { ...out(LOCK), access: "rw" },
    },
    world: {
      bucket: out("asked again before the change, and what repairs a damaged batch refuses it"),
      clock: out("only dates the audit"),
    },
  }),
  "restore-backup config": command({
    confirmation: "writes one new file in memory and refuses an existing one",
    arguments: {},
    env: {
      PORTFOLIO_RESTORATION_DIRECTORY: IN,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: IN,
      ...alternativeKeys,
      PORTFOLIO_AGE_IDENTITY_FILE: IN,
      PORTFOLIO_CONFIG_INVENTORY_FILE: IN,
      PORTFOLIO_RESTORED_CONFIG_FILE: IN,
    },
    work: {
      backup: { ...IN, access: "ro" },
      config: { ...IN, access: "ro" },
      state: { ...IN, access: "rw" },
    },
    world: {},
  }),
  "restore-backup recompose": command({
    confirmation: true,
    arguments: {},
    env: {
      PORTFOLIO_RESTORATION_DIRECTORY: IN,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: IN,
      ...alternativeKeys,
      PORTFOLIO_AGE_IDENTITY_FILE: IN,
      PORTFOLIO_RESTORATION_AUTHORIZATION_FILE: IN,
      PORTFOLIO_RESTORE_DATABASE_URL: out("only gives the time; nothing of that database is used"),
    },
    work: {
      backup: { ...IN, access: "ro" },
      erasures: { ...IN, access: "ro" },
      hold: { ...IN, access: "ro" },
      local: { ...IN, access: "ro" },
      recompose: {
        ...out("a half published union blocks another one, and the same one is kept"),
        access: "rw",
      },
      state: { ...out(LOCK), access: "rw" },
    },
    world: { clock: CLOCK },
  }),
  "restore-backup load": command({
    confirmation: true,
    arguments: { stage: IN },
    env: {
      ...stage,
      PORTFOLIO_TEMP_DIRECTORY: out("where the dump passes through; only memory is accepted"),
    },
    work: { ...sources, state: { ...IN, access: "rw" } },
    world: {
      "target database": IN,
      clock: CLOCK,
    },
  }),
  "restore-backup merge": command({
    confirmation: true,
    arguments: { stage: IN },
    env: stage,
    work: { ...sources, state: { ...IN, access: "rw" } },
    world: { "target database": IN, "known erasures": IN, clock: CLOCK },
  }),
  "restore-backup verify": command({
    confirmation: "only reads the database and answers whether it may receive traffic",
    arguments: { stage: IN },
    env: stage,
    work: { ...sources, state: { ...IN, access: "rw" } },
    world: { "target database": IN, clock: CLOCK },
  }),
  "erasure-recompose": command({
    confirmation: true,
    arguments: {},
    env: {
      ...storage,
      PORTFOLIO_RECOMPOSITION_DIRECTORY: IN,
      PORTFOLIO_AGE_RECIPIENT: IN,
      PORTFOLIO_SIGNING_PRIVATE_KEY: IN,
      PORTFOLIO_SIGNING_KEY_REF: IN,
    },
    work: { recompose: { ...IN, access: "rw" } },
    world: {
      bucket: out("an object that is already there is only accepted when it is the same"),
      clock: out("only dates the audit"),
    },
  }),
  "isolated-origin register": command({
    confirmation: true,
    arguments: { "origin-id": IN },
    env: {
      ...origin,
      PORTFOLIO_ORIGIN_DATA_PATH: IN,
      PORTFOLIO_ORIGIN_SWITCHED_AT: IN,
      PORTFOLIO_ORIGIN_RETENTION_DAYS: optional(IN),
    },
    work: { origin: { ...IN, access: "rw" } },
    world: originWorld,
  }),
  "isolated-origin status": command({
    confirmation: "reads the recorded deadline and changes nothing",
    arguments: { "origin-id": IN },
    env: { DATABASE_URL: IN, PORTFOLIO_ORIGIN_STATE_DIRECTORY: IN },
    work: { origin: { ...IN, access: "rw" } },
    world: { clock: CLOCK },
  }),
  "isolated-origin discard": command({
    confirmation: true,
    arguments: { "origin-id": IN },
    env: { ...origin, PORTFOLIO_ORIGIN_CONFIRMATION_FILE: IN },
    work: { origin: { ...IN, access: "rw" } },
    world: originWorld,
  }),
  "isolated-origin recover": command({
    confirmation: true,
    arguments: { "origin-id": IN },
    env: { ...origin, PORTFOLIO_ORIGIN_CONFIRMATION_FILE: IN },
    work: { origin: { ...IN, access: "rw" } },
    world: originWorld,
  }),
} as const satisfies Record<string, CommandInputs>

export type Command = keyof typeof COMMANDS

// One name per row, so that a table of cases written against it does not compile with one missing.
export type InputOf<C extends Command> = {
  [Group in "arguments" | "env" | "work" | "world"]: `${Group}:${keyof (typeof COMMANDS)[C][Group] &
    string}`
}["arguments" | "env" | "work" | "world"]

export const inputsOf = (name: Command): Array<{ id: string; input: Input }> =>
  (["arguments", "env", "work", "world"] as const).flatMap((group) =>
    Object.entries((COMMANDS[name] as CommandInputs)[group]).map(([key, input]) => ({
      id: `${group}:${key}`,
      input,
    }))
  )

// `restore-backup load --dry-run` and the like, back to a row of the table.
export const commandOf = (cli: string, args: readonly string[]): Command | null => {
  const verb =
    cli === "erasure-recompose"
      ? cli
      : cli === "fetch-backup"
        ? `${cli} ${args.find((arg) => arg === "--offline") ?? args.find((arg) => /^--(list|set|set-aside)$/.test(arg)) ?? ""}`
        : `${cli} ${args[0] ?? ""}`
  return Object.hasOwn(COMMANDS, verb) ? (verb as Command) : null
}

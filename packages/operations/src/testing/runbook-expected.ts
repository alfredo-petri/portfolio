import type { Run, Step } from "./runbook.ts"

// The restoration runbook as data, written from what each step must achieve and not from the text of
// the guide. A step says from which other step the operator arrives, the exact calls, what it prints
// and how it leaves the host. `docker run` is split into fields: image, command, mounts with their
// access, network, environment files, user and options.

const OPS = "ops-image"
const API = "api-image"
const PG =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
const OLD = "portfolio_postgres-data"
const NEW = "portfolio-restored"
const R2 = "portfolio-net-egress-r2"
const CODE = "0123456789ab"
const DAILY = "daily/2026-12-25"
const BATCH = "erasures/20260101T000000000Z-key"
const ORIGIN = "ORIGINS/origin-2026-12-25"

const call = (text: string): Step => ({ call: text })
const run = (fields: Partial<Run> & Pick<Run, "image" | "command">): Step => ({
  run: { network: "none", mounts: {}, env: [], user: "0:0", options: ["--rm"], ...fields },
})

// Every job of the restoration: nothing is writable except its mounts, and no swap.
const JOB_OPTIONS = [
  "--cap-drop ALL",
  "--init",
  "--memory 1g",
  "--memory-swap 1g",
  "--read-only",
  "--rm",
  "--security-opt no-new-privileges:true",
  "--tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m",
]
const job = (
  network: string,
  image: string,
  env: string[],
  mounts: Record<string, string>,
  command: string[]
): Step[] => [
  call("findmnt -n -o FSTYPE,OPTIONS -T KEYS"),
  run({
    ...{ network, image, command, mounts, user: "10005:10005", options: JOB_OPTIONS },
    env: env.map((name) => `KEYS/${name}.env`).sort(),
  }),
]
const work = (access: "ro" | "rw", ...names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [`/restore/${name}`, `WORK/${name} ${access}`]))
const keys = (...names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [`/keys/${name}`, `KEYS/${name} ro`]))

// The proof that nothing can start the origin, before anything touches the new database.
const ORIGIN_CLOSED: Step[] = [
  call("systemctl show -p LoadState --value portfolio.service"),
  call(`docker ps -aq --filter volume=${OLD}`),
  call(`docker volume inspect ${OLD}`),
  run({
    image: PG,
    command: ["-c", "[ ! -r /var/lib/postgresql/18/docker/PG_VERSION ]"],
    mounts: { "/var/lib/postgresql": `${OLD} ro` },
    user: "postgres",
    options: ["--entrypoint sh", "--rm"],
  }),
]
const originMode = (mode: string): Step =>
  run({
    image: PG,
    command: ["-c", '[ -z "$1" ] || chmod "$1" /origin; stat -c %a /origin', "sh", mode],
    mounts: { "/origin": `${OLD} rw` },
    options: ["--entrypoint sh", "--rm"],
  })
const service = (name: string): string =>
  `--filter label=com.docker.compose.project=portfolio --filter label=com.docker.compose.service=${name}`
const stopService = (name: string): Step[] => [
  call(`docker ps -aq ${service(name)}`),
  call(`docker stop id-${name}`),
  call(`docker rm id-${name}`),
]
const compose = (command: string): Step =>
  call(
    `docker compose --project-name portfolio --project-directory /opt/portfolio --env-file etc/portfolio.env -f /opt/portfolio/infra/compose/compose.production.yml --profile jobs ${command}`
  )
const openStack = (volume: string): Step[] => [
  compose("config"),
  ...["unmask portfolio.service", "daemon-reload", "enable portfolio.service"].map((verb) =>
    call(`systemctl ${verb}`)
  ),
  call("systemctl reload-or-restart portfolio.service"),
  call(`docker ps -q ${service("postgres")} --filter health=healthy --filter volume=${volume}`),
  ...["api-a", "api-b", "worker", "web-a", "web-b", "rum-a", "rum-b"].map((name) =>
    call(`docker ps -q ${service(name)} --filter health=healthy`)
  ),
]
// The secrets that the operator wrote so far, which only the user of the jobs may read.
const FIRST = ["identity.txt", "inventory.json", "r2.env", "restore.env"]
const FOR_DATABASE = ["pg.env", "provision.env"]
const FOR_LOAD = ["authorization.json", "migration.env", "target.env"]
const FOR_OWNER = ["owner.env", "owner.json"]
const ownKeys = (...names: string[]): Step =>
  call(
    `chown 10005:10005 ${names
      .sort()
      .map((name) => `KEYS/${name}`)
      .join(" ")}`
  )
const modes = (mode: string | null, ...paths: string[]): Record<string, string | null> =>
  Object.fromEntries(paths.map((path) => [path, mode]))
const secrets = (...names: string[]): Record<string, string | null> =>
  modes("600", ...names.map((name) => `KEYS/${name}`))

const fetchBackup = (...command: string[]): Step[] =>
  command[0] === "--list"
    ? job(R2, OPS, ["r2"], {}, ["dist/cli/fetch-backup.js", ...command])
    : job(
        R2,
        OPS,
        ["r2", "restore"],
        {
          "/restore": "WORK rw",
          ...(command[0] === "--set" ? keys("inventory.json") : {}),
        },
        ["dist/cli/fetch-backup.js", ...command]
      )
const stage = (...command: string[]): Step[] => [
  ...ORIGIN_CLOSED,
  ...job(
    NEW,
    OPS,
    ["restore", "target"],
    {
      ...work("rw", "state"),
      ...work("ro", "backup", "config", "erasures", "hold", "rejected"),
      ...keys("identity.txt", "inventory.json", "authorization.json"),
    },
    ["dist/cli/restore-backup.js", ...command]
  ),
]
const recompose = (...command: string[]): Step[] =>
  job(
    NEW,
    OPS,
    ["restore", "target"],
    {
      ...work("rw", "state", "recompose"),
      ...work("ro", "backup", "erasures", "hold"),
      ...keys("identity.txt", "authorization.json"),
    },
    ["dist/cli/restore-backup.js", "recompose", ...command]
  )
const sign = (...command: string[]): Step[] =>
  job(R2, OPS, ["signing"], work("rw", "recompose"), ["dist/cli/erasure-recompose.js", ...command])
const database = (env: string[], mounts: Record<string, string>, command: string): Step[] =>
  job(NEW, API, env, mounts, [`node_modules/@portfolio/db/dist/cli/${command}.js`])
// Only the discard writes to the origin, and it can never write to the active database.
const origin = (verb: string, ...command: string[]): Step[] => [
  call(`docker volume inspect ${OLD} ${NEW}`),
  run({
    image: OPS,
    command: ["dist/cli/isolated-origin.js", verb, ...command, "--origin-id", "origin-2026-12-25"],
    network: "container:id-postgres",
    env: [`${ORIGIN}/origin.env`],
    mounts: {
      "/state": `${ORIGIN} rw`,
      ...(verb === "status"
        ? {}
        : {
            "/origin": `${OLD} ${verb === "discard" ? "rw" : "ro"}`,
            "/active": `${NEW} ro`,
          }),
    },
    options: [
      "--cap-add DAC_OVERRIDE",
      ...(verb === "status" ? [] : ["--cap-add SYS_PTRACE"]),
      "--cap-drop ALL",
      "--init",
      ...(verb === "status" ? [] : ["--pid host"]),
      "--read-only",
      "--rm",
      "--security-opt no-new-privileges:true",
      "--tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m",
    ],
  }),
]
const inspectOrigin = (entrypoint: string, access: string, ...command: string[]): Step =>
  run({
    image: OPS,
    command,
    mounts: { "/origin": `${OLD} ${access}` },
    options: [`--entrypoint ${entrypoint}`, "--rm"],
  })
// After the release the active database is a container of the stack, looked up by the script.
const ACTIVE = call(`docker ps -aq ${service("postgres")}`)

export type ExpectedStep = {
  id: string
  // The step from which the operator arrives, when it is not the one before.
  after?: string
  // What the operator writes by hand before it.
  writes?: string[]
  calls: Step[]
  prints?: string[]
  // What it creates, removes (null) or gives another permission. Nothing else may change.
  files?: Record<string, string | null>
  // Marks of the host after the step; the ones that are not here stay as they were.
  leaves?: Partial<Record<"unit" | "enabled" | "origin-mode" | "service-postgres", string>>
}

const noKeys = (...names: string[]): Record<string, null> => ({
  ...Object.fromEntries(names.map((name) => [`KEYS/${name}`, null])),
  ...{ KEYS: null, "KEYS/clear": null },
})
const CLOSED = "origem protegida"
const SEAL = `ORIGINS/.seal-${OLD}`
export const EXPECTED_RUNBOOK: readonly ExpectedStep[] = [
  { id: "script", calls: [], files: { SCRIPT: "600" } },
  {
    id: "keys in memory",
    calls: [
      call("mountpoint -q KEYS"),
      call("mount -t ramfs -o mode=0700 portfolio-keys KEYS"),
      call("findmnt -n -o FSTYPE,OPTIONS -T KEYS"),
      call(
        "chown 10005:10005 WORK WORK/state WORK/recompose WORK/config WORK/erasures WORK/hold WORK/rejected KEYS KEYS/clear"
      ),
    ],
    files: modes(
      "700",
      ...["WORK", "WORK/state", "WORK/recompose", "WORK/config", "WORK/erasures", "WORK/hold"],
      ...["WORK/rejected", "KEYS", "KEYS/clear", "ORIGINS"]
    ),
  },
  {
    id: "files of the owner",
    writes: FIRST,
    calls: [ownKeys(...FIRST)],
    files: secrets(...FIRST),
  },
  {
    id: "close the stack",
    calls: [
      call("systemctl show -p LoadState --value portfolio.service"),
      call("systemctl mask portfolio.service"),
      ...["api-a", "api-b", "worker"].flatMap(stopService),
    ],
    prints: ["<now>"],
    leaves: { unit: "masked", enabled: "no" },
  },
  { id: "final export", calls: [compose("run --rm --no-deps erasure-export")] },
  {
    id: "close the origin",
    calls: [
      ...stopService("postgres"),
      call(`docker volume inspect ${OLD}`),
      originMode(""),
      originMode("0"),
      ...ORIGIN_CLOSED,
    ],
    prints: [CLOSED],
    files: { [SEAL]: "600" },
    leaves: { "origin-mode": "0", "service-postgres": "no" },
  },
  { id: "list the sets", calls: fetchBackup("--list") },
  { id: "download a set", calls: fetchBackup("--set", DAILY) },
  {
    id: "current configuration",
    calls: job(
      "none",
      OPS,
      ["restore"],
      {
        ...work("rw", "state"),
        ...work("ro", "backup", "config"),
        ...keys("identity.txt", "inventory.json"),
        "/clear": "KEYS/clear rw",
      },
      ["dist/cli/restore-backup.js", "config"]
    ),
  },
  { id: "origin still closed", calls: ORIGIN_CLOSED, prints: [CLOSED] },
  {
    id: "new database",
    writes: FOR_DATABASE,
    calls: [
      call(`docker network create --internal ${NEW}`),
      call(`docker volume create ${NEW}`),
      run({
        image: PG,
        // The same entrypoint as the server of the stack, which holds the lock of the volume.
        command: ["/usr/local/libexec/portfolio/postgres-lock.sh", "postgres"],
        network: NEW,
        mounts: {
          "/var/lib/postgresql": `${NEW} rw`,
          "/usr/local/libexec/portfolio/postgres-lock.sh":
            "/opt/portfolio/infra/compose/postgres-lock.sh ro",
        },
        env: ["KEYS/pg.env"],
        user: "image",
        options: [
          "--entrypoint /bin/sh",
          "--name portfolio-restored",
          "--network-alias restored-db",
          "--restart unless-stopped",
          "--security-opt no-new-privileges:true",
          "-d",
        ],
      }),
      // The first answer is that it is still starting.
      call(`docker exec ${NEW} pg_isready -q -h 127.0.0.1 -U postgres -d portfolio`),
      call(`docker exec ${NEW} pg_isready -q -h 127.0.0.1 -U postgres -d portfolio`),
      ...database(["provision"], {}, "provision-roles"),
    ],
  },
  { id: "download again", calls: [...fetchBackup("--list"), ...fetchBackup("--set", DAILY)] },
  {
    id: "simulate the load",
    writes: FOR_LOAD,
    calls: [ownKeys(...FIRST, ...FOR_DATABASE, ...FOR_LOAD), ...stage("load", "--dry-run")],
    files: secrets(...FOR_DATABASE, ...FOR_LOAD),
  },
  { id: "load", calls: stage("load", "--confirm", CODE) },
  {
    id: "migrate and simulate the merge",
    calls: [...database(["migration"], {}, "migrate"), ...stage("merge", "--dry-run")],
  },
  { id: "merge", calls: stage("merge", "--confirm", CODE) },
  {
    id: "owner",
    writes: FOR_OWNER,
    files: secrets(...FOR_OWNER),
    calls: [
      ownKeys(...FIRST, ...FOR_DATABASE, ...FOR_LOAD, ...FOR_OWNER),
      ...database(["migration", "owner"], keys("owner.json"), "bootstrap-owner"),
    ],
  },
  { id: "verify", calls: stage("verify") },
  {
    id: "free the new volume",
    calls: [
      call(`docker stop ${NEW}`),
      call(`docker rm ${NEW}`),
      call(`docker network rm ${NEW}`),
      call(`docker ps -aq --filter volume=${NEW}`),
    ],
    prints: ["volume livre"],
  },
  {
    id: "release",
    writes: ["portfolio.env"],
    calls: openStack(NEW),
    prints: ["stack no ar com o banco novo", "<now>"],
    leaves: { unit: "loaded", enabled: "yes", "service-postgres": NEW },
  },
  {
    id: "erase the keys",
    calls: [call("umount KEYS")],
    files: noKeys(...FIRST, ...FOR_DATABASE, ...FOR_LOAD, ...FOR_OWNER),
  },
  { id: "script of the origin", calls: [ACTIVE], files: { [ORIGIN]: "700" } },
  {
    id: "simulate the registration",
    writes: ["origin.env", "audit.jsonl"],
    calls: [ACTIVE, ...origin("register", "--dry-run")],
  },
  { id: "register", calls: [ACTIVE, ...origin("register", "--confirm", CODE)] },
  { id: "deadline", calls: [ACTIVE, ...origin("status")] },
  { id: "simulate the discard", calls: [ACTIVE, ...origin("discard", "--dry-run")] },
  { id: "discard", calls: [ACTIVE, ...origin("discard", "--confirm", CODE)] },
  {
    id: "remove the volume of the origin",
    calls: [
      ACTIVE,
      inspectOrigin(
        ...["find", "ro", "/origin", "-mindepth", "1"],
        ...["-not", "(", "-path", "/origin/18", "-type", "d", ")"],
        ...["-not", "(", "-path", "/origin/.portfolio-database.lock", "-type", "f", ")"]
      ),
      ...origin("status"),
      call(`docker volume rm ${OLD}`),
      call("docker exec id-postgres pg_isready -h 127.0.0.1 -U postgres -d portfolio"),
    ],
    prints: ["volume da origem removido", "{}"],
    files: { [SEAL]: null },
  },
  {
    id: "simulate the recomposition",
    after: "simulate the load",
    calls: recompose("--dry-run"),
  },
  { id: "recompose", calls: recompose("--confirm", CODE) },
  {
    id: "simulate the signature",
    calls: sign("--dry-run"),
    files: { "KEYS/signing.env": "600" },
  },
  { id: "sign", calls: sign("--confirm", CODE), files: { "KEYS/signing.env": null } },
  {
    id: "simulate setting a batch aside",
    after: "simulate the load",
    calls: fetchBackup("--set-aside", BATCH, "--dry-run"),
  },
  { id: "set a batch aside", calls: fetchBackup("--set-aside", BATCH, "--confirm", CODE) },
  {
    id: "abandon",
    after: "load",
    calls: [
      call("umount KEYS"),
      call(`docker rm -f ${NEW}`),
      call(`docker volume rm ${NEW}`),
      call(`docker network rm ${NEW}`),
      call(`docker volume ls -q --filter name=^${NEW}$`),
    ],
    prints: ["restauração abandonada"],
    files: noKeys(...FIRST, ...FOR_DATABASE, ...FOR_LOAD),
  },
  {
    id: "back to the origin",
    calls: [originMode(""), originMode("1777"), ...openStack(OLD)],
    prints: ["origem de volta"],
    leaves: { unit: "loaded", enabled: "yes", "origin-mode": "1777", "service-postgres": OLD },
  },
  {
    id: "who uses the origin",
    after: "register",
    calls: [ACTIVE, call(`docker ps -a --filter volume=${OLD} --format {{.Names}} {{.Status}}`)],
  },
  {
    id: "stale process file",
    calls: [ACTIVE, inspectOrigin("rm", "rw", "/origin/18/docker/postmaster.pid")],
  },
  {
    id: "identity of the origin",
    calls: [ACTIVE, inspectOrigin("stat", "ro", "-c", "%d %i", "/origin/18/docker")],
  },
  { id: "simulate the recovery", calls: [ACTIVE, ...origin("recover", "--dry-run")] },
  { id: "recover", calls: [ACTIVE, ...origin("recover", "--confirm", CODE)] },
]

// What a step must refuse, or finish, when the host is not as expected. `host` marks the state that
// is different; `lacks` is what must not be printed and `without` a call that must not happen.
export type Hazard = {
  id: string
  after: string
  step: string
  host: ReadonlyArray<
    | { mark: string; value?: string }
    | { clear: string }
    | { move: readonly [string, string] }
    | { edit: readonly [string, string] }
  >
  succeeds: boolean
  prints?: string
  lacks?: string
  without?: RegExp
  leaves?: ExpectedStep["leaves"]
}
const UNIT = "units/portfolio.service"
// A crash after the unit left its place and before the mask. After the reboot systemd finds nothing.
const CRASHED = [
  { move: [UNIT, `${UNIT}.closed`] },
  { mark: "unit", value: "not-found" },
  { clear: "enabled" },
] as const
const NEW_WORK = { edit: ["/work", "/work-2"] } as const
const BACK = { unit: "loaded", enabled: "yes", "origin-mode": "1777", "service-postgres": OLD }

export const HAZARDS: readonly Hazard[] = [
  {
    id: "the crash before the mask is completed by the same step",
    ...{ after: "files of the owner", step: "close the stack", host: CRASHED, succeeds: true },
    leaves: { unit: "masked" },
  },
  {
    id: "closing twice changes nothing",
    ...{ after: "close the stack", step: "close the stack", host: [], succeeds: true },
    without: /systemctl mask/,
    leaves: { unit: "masked" },
  },
  {
    id: "a host without the stack has nothing to close",
    ...{ after: "files of the owner", step: "close the stack", succeeds: true },
    host: [{ move: [UNIT, "units/other"] }, { mark: "unit", value: "not-found" }],
    without: /systemctl mask/,
    leaves: { unit: "not-found" },
  },
  {
    id: "a unit out of place and without the mask is not closed",
    ...{ after: "files of the owner", step: "close the origin", host: CRASHED, succeeds: false },
    lacks: CLOSED,
  },
  {
    id: "a unit that may still start is not closed",
    ...{ after: "files of the owner", step: "close the origin", host: [], succeeds: false },
    ...{ prints: "ainda pode subir", lacks: CLOSED },
  },
  {
    id: "a container on the origin stops every stage",
    ...{ after: "new database", step: "load", succeeds: false },
    host: [{ mark: "container-other", value: OLD }],
    ...{ prints: "ainda usa a origem", without: /restore-backup/ },
  },
  {
    id: "an origin that PostgreSQL can read stops every stage",
    ...{ after: "new database", step: "load", succeeds: false },
    host: [{ mark: "origin-mode", value: "1777" }],
    ...{ prints: "ainda consegue ler", without: /restore-backup/ },
  },
  {
    id: "an origin that keeps its mode is not protected",
    ...{ after: "final export", step: "close the origin", succeeds: false },
    ...{ host: [{ mark: "stuck-mode" }], lacks: CLOSED },
  },
  {
    id: "closing the origin again keeps the mode that it had",
    ...{ after: "close the origin", step: "origin still closed", host: [], succeeds: true },
    prints: CLOSED,
    leaves: { "origin-mode": "0" },
  },
  {
    id: "a total loss has no volume to close",
    ...{ after: "final export", step: "close the origin", succeeds: true },
    host: [{ clear: `volume-${OLD}` }],
    ...{ prints: CLOSED, without: /chmod/ },
  },
  {
    id: "keys on a disk stop every job",
    ...{ after: "close the origin", step: "current configuration", succeeds: false },
    ...{ host: [{ mark: "keys-on-disk" }], prints: "pode ir para o disco", without: /docker run/ },
  },
  {
    id: "the origin comes back after a crash before the mask",
    ...{ after: "files of the owner", step: "back to the origin", host: CRASHED, succeeds: true },
    ...{ prints: "origem de volta", leaves: BACK },
  },
  {
    id: "the origin comes back with another working directory",
    ...{ after: "abandon", step: "back to the origin", host: [NEW_WORK], succeeds: true },
    ...{ prints: "origem de volta", leaves: BACK },
  },
  {
    id: "coming back twice is harmless",
    ...{ after: "back to the origin", step: "back to the origin", host: [], succeeds: true },
    ...{ prints: "origem de volta", without: /stat -c %a \/origin sh 1777/, leaves: BACK },
  },
  {
    id: "a crash before the unit is enabled again is completed",
    ...{ after: "back to the origin", step: "back to the origin", succeeds: true },
    ...{ host: [{ clear: "enabled" }], prints: "origem de volta", leaves: BACK },
  },
  {
    id: "the origin is not back when its mode was lost",
    ...{ after: "abandon", step: "back to the origin", succeeds: false },
    host: [{ edit: ["/.seal-", "/.lost-"] }],
    ...{ prints: "falta a permissão original", lacks: "origem de volta" },
    without: /systemctl/,
  },
  {
    id: "the origin is not back when its mode does not change",
    ...{ after: "abandon", step: "back to the origin", succeeds: false },
    ...{ host: [{ mark: "stuck-mode" }], lacks: "origem de volta", without: /systemctl/ },
  },
  {
    id: "the origin is not back when the unit fails",
    ...{ after: "abandon", step: "back to the origin", succeeds: false },
    ...{ host: [{ mark: "start-fails" }], lacks: "origem de volta" },
  },
  ...["postgres", "api-a", "api-b", "worker", "web-a", "web-b", "rum-a", "rum-b"].map((name) => ({
    id: `the origin is not back while ${name} is not healthy`,
    ...{ after: "abandon", step: "back to the origin", succeeds: false },
    host: [{ mark: `unhealthy-${name}` }],
    ...{ prints: "saudável", lacks: "origem de volta" },
  })),
  {
    id: "the origin is not back on a host without the unit",
    ...{ after: "abandon", step: "back to the origin", succeeds: false },
    host: [{ move: [`${UNIT}.closed`, "units/other"] }],
    ...{ prints: "não está instalado", lacks: "origem de volta" },
  },
  {
    id: "the stack is not released on the volume of the origin",
    ...{ after: "free the new volume", step: "release", succeeds: false },
    host: [{ mark: "ignores-volume" }],
    ...{ prints: "o Compose não usa o volume", lacks: "stack no ar", without: /systemctl/ },
    leaves: { unit: "masked" },
  },
  {
    id: "a restored database that is still running is seen",
    ...{ after: "verify", step: "free the new volume", succeeds: false },
    ...{ host: [{ mark: "container-other", value: NEW }], lacks: "volume livre" },
  },
  {
    id: "abandoning works after the container was already removed",
    ...{ after: "free the new volume", step: "abandon", host: [], succeeds: true },
    prints: "restauração abandonada",
  },
  ...["stuck-volume", "stuck-keys"].map((mark) => ({
    id: `the restoration is not abandoned with a ${mark}`,
    ...{ after: "load", step: "abandon", host: [{ mark }], succeeds: false },
    lacks: "restauração abandonada",
  })),
  ...["portfolio_restored", "portfolio-", "portfolio-Restored", `portfolio-${"a".repeat(55)}`].map(
    (name) => ({
      id: `the name ${name}, which the unit refuses, stops the restoration before the database`,
      ...{ after: "close the origin", step: "origin still closed", succeeds: false },
      host: [{ edit: ["NEW=portfolio-restored ", `NEW=${name} `] as const }],
      ...{ prints: "NEW precisa começar", lacks: CLOSED },
    })
  ),
  ...["origin/18/docker", "origin/other", "origin/.portfolio-database.lock.old"].map((path) => ({
    id: `the volume is not removed while it has ${path}`,
    ...{ after: "discard", step: "remove the volume of the origin", succeeds: true },
    host: [{ mark: path }],
    ...{ prints: `sobrou na origem: /${path}`, lacks: "removido", without: /volume rm/ },
  })),
  {
    id: "the volume is not removed when its files cannot be listed",
    ...{ after: "discard", step: "remove the volume of the origin", succeeds: true },
    host: [{ mark: "find-fails" }],
    ...{ lacks: "removido", without: /volume rm/ },
  },
  {
    id: "the volume is not removed while the state does not say that the origin was discarded",
    ...{ after: "discard", step: "remove the volume of the origin", succeeds: true },
    host: [{ mark: "status-fails" }],
    ...{ lacks: "removido", without: /volume rm/ },
  },
  {
    id: "a missing volume is never created in its place",
    ...{ after: "register", step: "discard", succeeds: false },
    ...{ host: [{ clear: `volume-${NEW}` }], without: /docker run/ },
  },
]

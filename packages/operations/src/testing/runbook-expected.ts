import {
  boundLines,
  MIGRATIONS_HASH,
  type ManifestName,
  type ReservationName,
} from "./runbook-release.ts"
import type { Run, Step } from "./runbook.ts"

// The restoration runbook as data, written from what each step must achieve and not from the text of
// the guide. A step says from which other step the operator arrives, the exact calls, what it prints
// and how it leaves the host. `docker run` is split into fields: image, command, mounts with their
// access, network, environment files, user and options.

// Two restorations in a row on the same host: the volume that the first one released is the origin
// of the second, which begins while the origin of the first still waits for its discard.
export type Cycle = { id: string; old: string }
export const newVolumeOf = ({ id }: Cycle): string => `portfolio-restored-${id}`
const FIRST_CYCLE: Cycle = { id: "2026-12-25", old: "portfolio_postgres-data" }
const SECOND_CYCLE: Cycle = { id: "2026-12-30", old: newVolumeOf(FIRST_CYCLE) }
export const CYCLES: readonly Cycle[] = [FIRST_CYCLE, SECOND_CYCLE]
// The step of the first restoration after which the second one begins.
export const NEXT_CYCLE_AFTER = "register"

const OPS = "ops-image"
const API = "api-image"
const PG =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
const R2 = "portfolio-net-egress-r2"
const CODE = "0123456789ab"
const DAILY = "daily/2026-12-25"
const LOCAL = "local/20261224T120000Z-local"
const BATCH = "erasures/20260101T000000000Z-key"
const LOCK = "/usr/local/libexec/portfolio/postgres-lock.sh"

// A volume as `mode:content`: closed or readable, and with a database or not.
export type Volumes = Record<string, "0:database" | "1777:database" | "0:empty">

export type ExpectedStep = {
  id: string
  // The step from which the operator arrives, when it is not the one before.
  after?: string
  // What the operator writes by hand before it, and what happened to the host.
  writes?: string[]
  host?: readonly Difference[]
  calls: Step[]
  prints?: string[]
  // What it creates, removes (null) or gives another permission. Nothing else may change.
  files?: Record<string, string | null>
  // Marks of the host after the step; the ones that are not here stay as they were.
  leaves?: Partial<Record<"unit" | "enabled" | "service-postgres", string>>
  // Volumes that the step creates, changes or removes (null).
  volumes?: Record<string, Volumes[string] | null>
  // What must be on the disk before the step goes on, in order.
  syncs?: string[]
}

const call = (text: string): Step => ({ call: text })
const run = (fields: Partial<Run> & Pick<Run, "image" | "command">): Step => ({
  run: { network: "none", mounts: {}, env: [], user: "0:0", options: ["--rm"], ...fields },
})
const service = (name: string): string =>
  `--filter label=com.docker.compose.project=portfolio --filter label=com.docker.compose.service=${name}`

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
    ...{ network, image, command, mounts, user: "10005:10005" },
    // The hash comes from the reservation, and only to the commands of the restoration.
    options: env.includes("restore")
      ? [...JOB_OPTIONS, `--env PORTFOLIO_EXPECTED_MIGRATIONS_HASH=${MIGRATIONS_HASH}`].sort()
      : JOB_OPTIONS,
    env: env.map((name) => `KEYS/${name}.env`).sort(),
  }),
]
const UNMOUNT = [call("stat -c %m KEYS"), call("findmnt -n -o FSTYPE -T KEYS"), call("umount KEYS")]
const work = (access: "ro" | "rw", ...names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [`/restore/${name}`, `WORK/${name} ${access}`]))
const keys = (...names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [`/keys/${name}`, `KEYS/${name} ro`]))

// The guard reads the files once in each block, by the address that was checked, and gives the project.
const PROJECT = call(
  "release-images.sh project docker --host unix:///run/docker.sock compose --project-name portfolio --project-directory /opt/portfolio --env-file etc/portfolio.env -f /opt/portfolio/infra/compose/compose.production.yml -- erasure-export backup local-backup"
)
// Whether the last start of the stack is confirmed. It comes before the first effect, also in a repetition.
const CONFIRMED = call("python3 -I -B /opt/portfolio/infra/compose/start-guard.py status")
const NO_PENDING = "no pending start"
// The job has that project on its input, and Compose opens no file of the host.
const composed = (service: string): Step =>
  call(
    `docker compose --project-name portfolio --project-directory /opt/portfolio --env-file /dev/null -f - --profile jobs run -T --rm --no-deps ${service}`
  )
const stopService = (name: string): Step[] => [
  call(`docker ps -aq ${service(name)}`),
  call(`docker stop id-${name}`),
  call(`docker rm id-${name}`),
]
const openStack = (volume: string): Step[] => [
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
const noKeys = (...names: string[]): Record<string, null> => ({
  ...Object.fromEntries(names.map((name) => [`KEYS/${name}`, null])),
  ...{ KEYS: null, "KEYS/clear": null, "KEYS/.mounted": null },
})
const fetchBackup = (...command: string[]): Step[] =>
  command[0] === "--list"
    ? job(R2, OPS, ["r2"], {}, ["dist/cli/fetch-backup.js", ...command])
    : job(
        R2,
        OPS,
        ["r2", "restore"],
        {
          "/restore": "WORK rw",
          ...(command[0] === "--set"
            ? { ...keys("inventory.json"), "/host-erasures": "host-erasures ro" }
            : {}),
        },
        ["dist/cli/fetch-backup.js", ...command]
      )
const sign = (...command: string[]): Step[] =>
  job(R2, OPS, ["signing"], work("rw", "recompose"), ["dist/cli/erasure-recompose.js", ...command])

const CLOSED = "origem protegida"
const NOT_CONFIRMED = "não é o manifesto que o proprietário confirmou"
const NOT_FINAL = "não é um manifesto final de produção"
// Which instance of the new database the last check finished on.
const VERIFIED = "WORK.verified"
// The directory of every record, as the last argument of a command.
export const RECORDS = "/restoration "
// Which restorations took the host, as `mode ids`, the current one first.
const CURRENT = "RESTORATIONS/.current"
const holders = (...ids: string[]): Record<string, string | null> => ({
  [CURRENT]: ids.length === 0 ? null : `600 ${ids.join(" ")}`,
})

// The calls that depend on the names of one restoration.
const stepsOf = (cycle: Cycle) => {
  const { id, old: OLD } = cycle
  const NEW = newVolumeOf(cycle)
  const ORIGIN = `ORIGINS/origin-${id}`
  // OLD is still the volume that this restoration reserved.
  const reserved = call(`docker volume inspect --format {{.CreatedAt}} ${OLD}`)
  const found = (kind: string, rest = ""): Step =>
    call(
      `docker ${kind} ls --quiet --filter name=^${NEW}$${kind === "container" ? " --all" : ""}${rest}`
    )
  // Whether what has the name of the new database has the label of this restoration.
  const mine = (kind: string): Step[] => [
    found(kind),
    found(kind, " --filter label=portfolio.restoration=TOKEN"),
  ]
  const allMine = ["container", "network", "volume"].flatMap(mine)
  const originMode = (mode: string): Step =>
    run({
      image: PG,
      command: ["-c", '[ -z "$1" ] || chmod "$1" /origin; stat -c %a /origin', "sh", mode],
      mounts: { "/origin": `${OLD} rw` },
      options: ["--entrypoint sh", "--rm"],
    })
  // The proof that nothing can start the origin, before anything touches the new database.
  const originClosed: Step[] = [
    reserved,
    call("systemctl show -p LoadState --value portfolio.service"),
    call(`docker ps -aq --filter volume=${OLD}`),
    run({
      image: PG,
      command: [
        "-c",
        "[ -d /var/lib/postgresql ] && [ ! -r /var/lib/postgresql ] && [ ! -x /var/lib/postgresql ]",
      ],
      mounts: { "/var/lib/postgresql": `${OLD} ro` },
      user: "postgres",
      options: ["--entrypoint sh", "--rm"],
    }),
  ]
  const databaseOnOrigin: Step[] = [
    call(`docker ps -aq ${service("postgres")}`),
    call(`docker ps -aq ${service("postgres")} --filter volume=${OLD}`),
  ]
  const databaseJob = (...rest: [string, string[], Record<string, string>, string[]]): Step[] => [
    ...originClosed,
    ...mine("container"),
    ...job(NEW, ...rest),
  ]
  const database = (env: string[], mounts: Record<string, string>, command: string): Step[] =>
    databaseJob(API, env, mounts, [`node_modules/@portfolio/db/dist/cli/${command}.js`])
  const stage = (...command: string[]): Step[] =>
    databaseJob(
      OPS,
      ["restore", "target"],
      {
        ...work("rw", "state"),
        ...work("ro", "backup", "config", "erasures", "hold", "local", "rejected"),
        ...keys("identity.txt", "inventory.json", "authorization.json"),
      },
      ["dist/cli/restore-backup.js", ...command]
    )
  const recompose = (...command: string[]): Step[] =>
    databaseJob(
      OPS,
      ["restore", "target"],
      {
        ...work("rw", "state", "recompose"),
        ...work("ro", "backup", "erasures", "hold", "local"),
        ...keys("identity.txt", "authorization.json"),
      },
      ["dist/cli/restore-backup.js", "recompose", ...command]
    )
  // OLD is the closed origin of this restoration, and the database in service is another volume.
  const afterSwitch: Step[] = [
    reserved,
    call(`docker ps -aq ${service("postgres")} --filter volume=${NEW}`),
  ]
  // Only the discard writes to the origin, and it can never write to the active database.
  const origin = (verb: string, ...command: string[]): Step[] => [
    ...afterSwitch,
    call(`docker volume inspect ${OLD} ${NEW}`),
    run({
      image: OPS,
      command: ["dist/cli/isolated-origin.js", verb, ...command, "--origin-id", `origin-${id}`],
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
  const inOrigin = (entrypoint: string, access: string, ...command: string[]): Step[] => [
    ...afterSwitch,
    run({
      image: OPS,
      command,
      mounts: { "/origin": `${OLD} ${access}` },
      options: [`--entrypoint ${entrypoint}`, "--rm"],
    }),
  ]
  const removeContainer = [
    ...mine("container"),
    call(`docker stop ${NEW}`),
    call(`docker rm ${NEW}`),
  ]
  const removeNetwork = [...mine("network"), call(`docker network rm ${NEW}`)]
  const dropRestored = [
    ...[reserved, ...allMine, ...removeContainer],
    ...[...mine("volume"), reserved, ...mine("volume"), call(`docker volume rm ${NEW}`)],
    ...removeNetwork,
  ]
  return {
    ...{
      OLD,
      NEW,
      ORIGIN,
      SEAL: `ORIGINS/.seal-${OLD}`,
      reserved,
      found,
      mine,
      allMine,
      originMode,
    },
    ...{
      originClosed,
      databaseOnOrigin,
      database,
      stage,
      recompose,
      afterSwitch,
      origin,
      inOrigin,
    },
    ...{ removeContainer, removeNetwork, dropRestored },
  }
}

// What a block asks before anything else: which Docker it is and, to go on, whether the reservation is
// whole. To give up, the release does not matter; to erase the keys, nothing else does.
const FIRST_OF_ALL = [
  call("docker context inspect --format {{.Endpoints.docker.Host}} default"),
  call("sha256sum WORK.manifest"),
]
export const GIVING_UP = [
  ...["back to the origin", "abandon", "simulate the declared loss", "declare the loss"],
] as const
export const ONLY_KEYS = "erase the keys"
const firstOf = (step: string): Step[] => {
  // The first block of all has no script yet, and the second makes the reservation.
  if (step === "script" || step === ONLY_KEYS) return []
  const isShort = step === "keys in memory" || GIVING_UP.some((one) => one === step)
  return FIRST_OF_ALL.slice(0, isShort ? 1 : 2)
}
export const expectedRunbook = (cycle: Cycle): ExpectedStep[] =>
  stepsOfRunbook(cycle).map((step) => ({
    ...step,
    calls: [...firstOf(step.id), ...step.calls],
  }))
// A command that fails, counted from the first one that the block has of its own.
const failsAt = (step: string, own: number) => ({
  mark: "fail-at",
  value: String(firstOf(step).length + own),
})
const lossPlanOf = (origin: string): string[] => [
  `origem reservada: ${origin}, criada em <created>`,
  "Docker: unix:///run/docker.sock, o mesmo da reserva",
  "disco: disk-1, o mesmo da reserva",
  `não existem: o volume ${origin}, os arquivos dele em state/volumes/${origin}/_data, nem contêiner que o use`,
]
const stepsOfRunbook = (cycle: Cycle): ExpectedStep[] => {
  const use = stepsOf(cycle)
  const { id } = cycle
  const { OLD, NEW, ORIGIN, SEAL, reserved, found, mine, allMine } = use
  const originIs = `origin: id=origin-${id} path="/origin/18/docker"`
  const created = call(`docker volume inspect --format {{.CreatedAt}} ${NEW}`)
  const isFirst = cycle === FIRST_CYCLE
  const earlier = isFirst ? [] : [FIRST_CYCLE.id]
  // Only of the database that is in service, which is the new one.
  const backup = (name: string): Step[] => [
    PROJECT,
    call(`docker ps -q ${service("postgres")} --filter health=healthy --filter volume=${NEW}`),
    composed(name),
  ]
  // Which disk and path had the origin when it was reserved.
  const placed = [
    call(`docker volume inspect --format {{.Mountpoint}} ${OLD}`),
    call(`findmnt -n -o UUID -T state/volumes/${OLD}/_data`),
  ]
  // Every question that proves that the origin does not exist any more.
  const gone = [
    call("docker volume ls --quiet"),
    call(`docker ps -aq --filter volume=${OLD}`),
    call("findmnt -n -o UUID -T state"),
  ]
  const absence = [...gone, ...gone, call("sha256sum")]
  const lostOrigin: Difference[] = [
    { clear: `volume/${OLD}` },
    { clear: `volumes/${OLD}` },
    { edit: ["LOST=no", "LOST=yes"] },
  ]
  return [
    { id: "script", calls: [], files: { SCRIPT: "600" } },
    {
      id: "keys in memory",
      calls: [
        ...[reserved, found("container"), found("network"), found("volume")],
        call("sha256sum home/release-manifest.json"),
        // Which Docker it is goes with the release, and again with the place of the origin.
        // The copy is what the reservation keeps, so it is read again before anything comes from it.
        ...[...placed, call("sha256sum WORK.manifest.new")],
        call("stat -c %m KEYS"),
        call("mount -t ramfs -o mode=0700 portfolio-keys KEYS"),
        call("findmnt -n -o FSTYPE,OPTIONS -T KEYS"),
        call(
          "chown 10005:10005 WORK WORK/state WORK/recompose WORK/config WORK/erasures WORK/hold WORK/local WORK/rejected KEYS KEYS/clear"
        ),
      ],
      files: {
        ...modes(
          "700",
          ...["WORK", "WORK/state", "WORK/recompose", "WORK/config", "WORK/erasures", "WORK/hold"],
          ...["WORK/local", "WORK/rejected", "KEYS", "KEYS/clear"],
          ...(isFirst ? ["RESTORATIONS", "ORIGINS"] : [])
        ),
        ...{ "WORK.id": "600", "WORK.manifest": "600", "KEYS/.mounted": "600" },
        // From here on, the script of an earlier restoration changes nothing.
        ...holders(cycle.id, ...earlier),
      },
      syncs: [
        ...["sync WORK.manifest.new", "sync RESTORATIONS"],
        ...["sync WORK.id.new", "sync RESTORATIONS"],
        ...[`sync ${CURRENT}.new`, "sync RESTORATIONS"],
      ],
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
        ...[reserved, CONFIRMED, ...use.databaseOnOrigin],
        call("systemctl show -p LoadState --value portfolio.service"),
        call("systemctl mask portfolio.service"),
        ...["api-a", "api-b", "worker"].flatMap(stopService),
        // The instant of the stop is after the last one stopped.
        call("date -u +%FT%TZ"),
      ],
      prints: [NO_PENDING, "<now>"],
      leaves: { unit: "masked", enabled: "no" },
    },
    { id: "final export", calls: [reserved, PROJECT, composed("erasure-export")] },
    {
      id: "close the origin",
      calls: [
        ...[reserved, ...use.databaseOnOrigin, ...stopService("postgres")],
        ...[reserved, use.originMode(""), use.originMode("0")],
        ...use.originClosed,
      ],
      prints: [CLOSED],
      files: { [SEAL]: "600" },
      syncs: [`sync ${SEAL} ORIGINS`],
      leaves: { "service-postgres": "no" },
      volumes: { [OLD]: "0:database" },
    },
    { id: "list the sets", calls: fetchBackup("--list") },
    { id: "download a set", calls: fetchBackup("--set", DAILY) },
    {
      id: "put a local backup in place",
      after: "list the sets",
      calls: [
        ...[
          reserved,
          call(
            "chown 10005:10005 WORK/.backup.new WORK/.backup.new/backup-manifest.json WORK/.backup.new/baseline.json.age WORK/.backup.new/database.dump.age"
          ),
        ],
        ...fetchBackup("--set", LOCAL),
      ],
      files: {
        ...modes("700", "WORK/backup"),
        ...modes(
          "600",
          ...["WORK/backup/backup-manifest.json", "WORK/backup/baseline.json.age"],
          "WORK/backup/database.dump.age"
        ),
      },
    },
    {
      id: "check a local backup without the storage",
      calls: job(
        "none",
        OPS,
        ["restore"],
        {
          ...{ "/restore": "WORK rw", "/host-erasures": "host-erasures ro" },
          ...keys("inventory.json"),
        },
        ["dist/cli/fetch-backup.js", "--set", LOCAL, "--offline"]
      ),
    },
    {
      id: "current configuration",
      after: "download a set",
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
    { id: "origin still closed", calls: use.originClosed, prints: [CLOSED] },
    {
      id: "new database",
      writes: FOR_DATABASE,
      calls: [
        ...[...use.originClosed, ...allMine],
        ...mine("network"),
        call(`docker network create --internal --label portfolio.restoration=TOKEN ${NEW}`),
        ...mine("volume"),
        call(`docker volume create --label portfolio.restoration=TOKEN ${NEW}`),
        ...[...mine("volume"), ...mine("container")],
        run({
          image: PG,
          // The same entrypoint as the server of the stack, which holds the lock of the volume.
          command: [LOCK, "postgres"],
          network: NEW,
          mounts: {
            "/var/lib/postgresql": `${NEW} rw`,
            [LOCK]: "/opt/portfolio/infra/compose/postgres-lock.sh ro",
          },
          env: ["KEYS/pg.env"],
          user: "image",
          options: [
            "--entrypoint /bin/sh",
            "--label portfolio.restoration=TOKEN",
            `--name ${NEW}`,
            "--network-alias restored-db",
            "--restart unless-stopped",
            "--security-opt no-new-privileges:true",
            "-d",
          ],
        }),
        call(`docker start ${NEW}`),
        // The first answer is that it is still starting.
        call(`docker exec ${NEW} pg_isready -q -h 127.0.0.1 -U postgres -d portfolio`),
        call("sleep 1"),
        call(`docker exec ${NEW} pg_isready -q -h 127.0.0.1 -U postgres -d portfolio`),
        ...use.database(["provision"], {}, "provision-roles"),
      ],
      prints: [NEW],
      volumes: { [NEW]: "1777:database" },
    },
    { id: "download again", calls: [...fetchBackup("--list"), ...fetchBackup("--set", DAILY)] },
    {
      id: "simulate the load",
      writes: FOR_LOAD,
      calls: [ownKeys(...FIRST, ...FOR_DATABASE, ...FOR_LOAD), ...use.stage("load", "--dry-run")],
      files: secrets(...FOR_DATABASE, ...FOR_LOAD),
    },
    // What an earlier check proved is forgotten, on the disk, before anything changes.
    { id: "load", calls: use.stage("load", "--confirm", CODE), syncs: ["sync RESTORATIONS"] },
    {
      id: "migrate and simulate the merge",
      calls: [...use.database(["migration"], {}, "migrate"), ...use.stage("merge", "--dry-run")],
    },
    { id: "merge", calls: use.stage("merge", "--confirm", CODE) },
    {
      id: "owner",
      writes: FOR_OWNER,
      files: secrets(...FOR_OWNER),
      calls: [
        ownKeys(...FIRST, ...FOR_DATABASE, ...FOR_LOAD, ...FOR_OWNER),
        ...use.database(["migration", "owner"], keys("owner.json"), "bootstrap-owner"),
      ],
    },
    {
      id: "verify",
      // Nobody changed the volume in the middle, as far as the second of its creation tells.
      calls: [created, ...use.stage("verify"), created],
      prints: ["restoration verify completed"],
      files: { [VERIFIED]: "600" },
      syncs: [
        ...["sync RESTORATIONS", "sync RESTORATIONS"],
        ...[`sync ${VERIFIED}.new`, "sync RESTORATIONS"],
      ],
    },
    {
      id: "free the new volume",
      calls: [
        ...[reserved, ...allMine, ...mine("volume"), created],
        ...[...use.removeContainer, ...use.removeNetwork],
        call(`docker ps -aq --filter volume=${NEW}`),
      ],
      syncs: ["sync RESTORATIONS"],
      prints: ["volume livre"],
    },
    {
      id: "release",
      writes: ["portfolio.env"],
      // The switch is on disk before anything can write to the new database.
      calls: [
        ...[CONFIRMED, ...mine("volume"), PROJECT, reserved],
        ...[call(`docker ps -aq --filter volume=${NEW}`), created],
        ...[call("date -u +%FT%TZ"), ...openStack(NEW)],
      ],
      syncs: ["sync RESTORATIONS", "sync WORK.released.new", "sync RESTORATIONS"],
      prints: [NO_PENDING, "<now>", "stack no ar com o banco novo"],
      files: { "WORK.released": "600" },
      leaves: { unit: "loaded", enabled: "yes", "service-postgres": NEW },
    },
    { id: "external backup", calls: backup("backup") },
    { id: "local backup", calls: backup("local-backup") },
    {
      id: "erase the keys",
      calls: UNMOUNT,
      prints: ["segredos fora da memória: KEYS"],
      files: noKeys(...FIRST, ...FOR_DATABASE, ...FOR_LOAD, ...FOR_OWNER),
    },
    { id: "directory of the origin", calls: use.afterSwitch, files: { [ORIGIN]: "700" } },
    {
      id: "simulate the registration",
      writes: ["origin.env"],
      calls: use.origin("register", "--dry-run"),
    },
    { id: "register", calls: use.origin("register", "--confirm", CODE) },
    { id: "deadline", calls: use.origin("status"), prints: [originIs, "origin isolated"] },
    { id: "simulate the discard", calls: use.origin("discard", "--dry-run") },
    {
      id: "discard",
      calls: use.origin("discard", "--confirm", CODE),
      volumes: { [OLD]: "0:empty" },
    },
    {
      id: "remove the volume of the origin",
      calls: [
        ...use.afterSwitch,
        ...use.inOrigin(
          ...(["find", "ro", "/origin", "-mindepth", "1"] as const),
          ...["-not", "(", "-path", "/origin/18", "-type", "d", ")"],
          ...["-not", "(", "-path", "/origin/.portfolio-database.lock", "-type", "f", ")"]
        ),
        ...use.origin("status", "--discarded"),
        call(`docker volume rm ${OLD}`),
      ],
      prints: [originIs, `discard proved: origin-${id}`, "volume da origem removido"],
      files: { [SEAL]: null },
      volumes: { [OLD]: null },
    },
    {
      id: "simulate the recomposition",
      after: "simulate the load",
      calls: use.recompose("--dry-run"),
    },
    { id: "recompose", calls: use.recompose("--confirm", CODE) },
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
      id: "back to the origin",
      after: "load",
      calls: [
        // Once the origin receives data again, the new database lacks the erasures that follow.
        ...[reserved, CONFIRMED, PROJECT, use.originMode(""), ...use.dropRestored],
        ...[reserved, use.originMode(""), use.originMode("1777")],
        ...openStack(OLD),
      ],
      prints: [NO_PENDING, "origem de volta"],
      files: { [SEAL]: null, ...holders(...earlier) },
      // This restoration has the host, its proof is forgotten, and then it leaves the host.
      syncs: [
        ...["sync RESTORATIONS", "sync RESTORATIONS"],
        ...[`sync ${CURRENT}.new`, "sync RESTORATIONS"],
      ],
      leaves: { unit: "loaded", enabled: "yes", "service-postgres": OLD },
      volumes: { [OLD]: "1777:database", [NEW]: null },
    },
    {
      id: "abandon",
      after: "load",
      calls: [...use.dropRestored, ...UNMOUNT],
      prints: ["restauração abandonada"],
      files: noKeys(...FIRST, ...FOR_DATABASE, ...FOR_LOAD),
      volumes: { [NEW]: null },
    },
    {
      id: "simulate the declared loss",
      after: "close the origin",
      host: lostOrigin,
      calls: absence,
      prints: [
        ...lossPlanOf(OLD),
        "nada mudou; para declarar a perda: declare_loss 0123456789ab e o apelido do proprietário",
      ],
      syncs: [],
      volumes: { [OLD]: null },
    },
    {
      id: "declare the loss",
      calls: [...absence, call("date -u +%FT%TZ")],
      prints: [`perda de ${OLD} declarada: siga como perda total`],
      files: { "WORK.loss": "600 owner 0123456789ab 4" },
      syncs: [
        ...["sync WORK.loss", "sync RESTORATIONS"],
        ...["sync WORK.id.new", "sync RESTORATIONS"],
      ],
    },
    {
      id: "who uses the origin",
      after: "register",
      calls: [call(`docker ps -a --filter volume=${OLD} --format {{.Names}} {{.Status}}`)],
    },
    {
      id: "stale process file",
      calls: use.inOrigin("rm", "rw", "/origin/18/docker/postmaster.pid"),
    },
    {
      id: "drop a partial load",
      after: "load",
      calls: use.dropRestored,
      volumes: { [NEW]: null },
    },
    {
      id: "identity of the origin",
      after: "register",
      calls: use.inOrigin("stat", "ro", "-c", "%d %i", "/origin/18/docker"),
    },
    { id: "simulate the recovery", calls: use.origin("recover", "--dry-run") },
    { id: "recover", calls: use.origin("recover", "--confirm", CODE) },
  ]
}

// The uses of a tool, among the ones with these arguments, that fail after they did their work, with 1
// or with another status.
export type Late = {
  late: string
  args: string
  use: number | readonly number[] | "every"
  status?: number
}
// What a step must refuse, or finish, when the host is not as expected.
type Difference =
  // A mark of the simulated host, set or cleared.
  | { mark: string; value?: string }
  | { clear: string }
  | { move: readonly [string, string] }
  // A link in the place of this path, which goes to where it was.
  | { link: string }
  // The script of the operator with another text, or the one of another restoration.
  | { edit: readonly [string, string] }
  | { script: Cycle }
  // The file of the host that names the active volume, or any other file.
  | { env: string }
  | { file: string }
  | Late
  // The current restoration leaves the host to the one before it.
  | { holder: "previous" }
  // The reservation of a restoration after a total loss.
  | { reserved: string }
  // Where the reservation says that the origin was; <path> is what it already says.
  | { place: string }
  // What is in the place of the line of the Docker, next to the release.
  | { daemon: string }
  // The reservation of a guide that did not keep the release in it.
  | { reservation: ReservationName }
  // What is in the place of the manifest, and whether the script was changed to confirm it.
  | { manifest: ManifestName | "missing"; isConfirmed?: boolean }
  // Somebody else created it, in another second. With the label "own", it has the one of this
  // restoration.
  | { volume: string; label?: string; mode?: string }
export type Hazard = {
  id: string
  after: string
  step: string
  host: readonly Difference[]
  // What the operator types in the place of a part of the block.
  typed?: readonly [string, string]
  succeeds: boolean
  prints?: string
  // What must not be printed and a call that must not happen.
  lacks?: string
  without?: RegExp
  // A call that must happen.
  calls?: RegExp
  leaves?: ExpectedStep["leaves"]
  volumes?: Volumes
  // Files that it creates or removes, among others.
  files?: Record<string, string | null | undefined>
  // The environment of a call, from the files that it reads.
  env?: { call: RegExp; values: Readonly<Record<string, string>> }
  unitFile?: "masked" | "file" | "missing" | "link"
}
const UNIT = "units/portfolio.service"
// A crash after the unit left its place and before the mask. After the reboot systemd finds nothing.
const CRASHED = [
  { move: [UNIT, `${UNIT}.closed`] },
  { mark: "unit", value: "not-found" },
  { clear: "enabled" },
] as const
// Every call that changes something: a refusal comes before all of them.
export const EFFECT =
  /^docker (?:stop|rm|start|run|volume (?:create|rm)|network (?:create|rm)|compose .* run)\b|^systemctl (?!show)|^u?mount\b|^chown/

// The guard compares the project with portfolio.env before the script compares it with its own volume.
const DIVERGES = "the volume of the project is not the one that portfolio.env names"
const NOT_THIS = "é outro Docker, e não o da reserva"
const ONLY_BY = "o stack só abre por release"
const WENT_ON = "the block went on"
const LOADED = ". ~/portfolio-restore.sh"

export const hazardsOf = (cycle: Cycle): Hazard[] => {
  const { OLD, NEW } = stepsOf(cycle)
  const { id } = cycle
  const isFirst = cycle === FIRST_CYCLE
  const other = "portfolio-restored-other"
  const back = { unit: "loaded", enabled: "yes", "service-postgres": OLD }
  const envOf = (volume: string): string => `PORTFOLIO_POSTGRES_VOLUME=${volume}\n`
  const refused = { succeeds: false, without: EFFECT }
  const lost = [
    ...[{ edit: ["LOST=no", "LOST=yes"] as const }, { clear: `volume/${OLD}` }],
    { clear: `volumes/${OLD}` },
    ...(isFirst ? [] : [{ clear: `volume/${FIRST_CYCLE.old}` }]),
    ...["postgres", "api-a", "api-b", "worker"].map((name) => ({ clear: `service-${name}` })),
  ]
  const lostHost = [...lost, { reserved: `${OLD} yes lost` }]
  const earlier = isFirst ? [] : [FIRST_CYCLE.id]
  // Another restoration that took the host, which nobody released yet.
  const rival = "2026-11-01"
  const taken = {
    mark: "../restoration/.current",
    value: `${rival} 00000000-0000-4000-8000-000000000000`,
  }
  const isCurrent = "a restauração vigente deste host é"
  const proof = `../restoration/${id}.verified`
  const nothingNew = ["container", "network", "volume"].map((kind) => ({ clear: `${kind}/${NEW}` }))
  // The new volume is gone, and the origin of another restoration stays as it was.
  const leftWith = (origin: Volumes[string]): Volumes => ({
    ...(isFirst ? {} : { [FIRST_CYCLE.old]: "0:database" }),
    [OLD]: origin,
  })
  const strangers = { mark: `network/${NEW}`, value: "portfolio.restoration=other" }
  const ofNew = `volume inspect --format {{.CreatedAt}} ${NEW}`
  const afterAnswer = (tool: string): string => `${tool}: failed after its answer`
  const unreadMark = "não deu para ler WORK.id"
  const unsafeProof = "não deu para confirmar em disco a prova do verify"
  const unsafeSwitch = "não deu para confirmar em disco a troca"
  const unsafeHost = `não deu para confirmar em disco que a restauração vigente é ${id}`
  const unsafeLoss = `não deu para confirmar em disco a perda de ${OLD}`
  const ofUnit = [
    "systemctl",
    "show -p LoadState",
    "não deu para conferir portfolio.service",
  ] as const
  const ofKeys = [
    ...(["findmnt", "FSTYPE,OPTIONS"] as const),
    "não deu para conferir a montagem de KEYS",
  ] as const
  const hazards: Hazard[] = [
    // --- the origin is the active volume
    ...[
      ["another volume", envOf(other), `o volume ativo é ${other}`],
      ["quotes", `PORTFOLIO_POSTGRES_VOLUME="${OLD}"\n`, "em uma linha só"],
      ["a space", ` ${envOf(OLD)}`, "em uma linha só"],
      ["two lines", `${envOf(OLD)}${envOf(OLD)}`, "em uma linha só"],
      ["a volume of another service", envOf("portfolio_signoz-metadata-data"), "em uma linha só"],
      ["the new volume", envOf(NEW), "já aponta para"],
    ].flatMap(([what, env, prints]): Hazard[] =>
      (
        [
          ["script", "keys in memory"],
          ["files of the owner", "close the stack"],
          ["close the stack", "final export"],
          ["final export", "close the origin"],
          ["current configuration", "new database"],
          ["load", "back to the origin"],
          ["load", "abandon"],
          ["load", "drop a partial load"],
          ["verify", "free the new volume"],
        ] as const
      ).map(([after, step]) => ({
        id: `with ${what} in portfolio.env, "${step}" changes nothing`,
        ...{ after, step, host: [{ env: env! }], ...refused, prints },
      }))
    ),
    {
      id: "a commented line and an empty value do not name the active volume",
      ...{ after: "script", step: "keys in memory", succeeds: isFirst },
      host: [{ env: `# ${envOf(other)}PORTFOLIO_POSTGRES_VOLUME=\n` }],
      ...(isFirst ? {} : { prints: "o volume ativo é portfolio_postgres-data", without: EFFECT }),
    },
    {
      id: "the volume of the origin must exist, unless the loss is declared",
      ...{ after: "script", step: "keys in memory", ...refused },
      ...{ host: [{ clear: `volume/${OLD}` }], prints: "não há volume" },
    },
    {
      id: "a volume created again with the name of the origin is not the origin",
      ...{ after: "files of the owner", step: "close the stack", ...refused },
      host: [{ clear: `volume/${OLD}` }, { volume: OLD }],
      prints: "não é a origem que a restauração",
    },
    {
      id: "a database that runs on another volume is not closed",
      ...{ after: "files of the owner", step: "close the stack", ...refused },
      host: [{ volume: other }, { mark: "service-postgres", value: other }],
      prints: "não usa",
    },
    {
      id: "a database that changed its volume is not stopped",
      ...{ after: "final export", step: "close the origin", ...refused },
      host: [{ volume: other }, { mark: "service-postgres", value: other }],
      prints: "não usa",
    },
    // --- total loss
    ...["keys in memory", "close the stack", "close the origin"].map(
      (step, at): Hazard => ({
        id: `a declared loss is accepted by "${step}" on a host without a database`,
        ...{ after: "script", step, host: lost, succeeds: at === 0 },
        ...(at === 0 ? {} : { without: EFFECT }),
      })
    ),
    {
      id: "a loss is not declared over a database that exists",
      ...{ after: "script", step: "keys in memory", ...refused },
      ...{ host: [{ edit: ["LOST=no", "LOST=yes"] }], prints: `LOST=yes, mas o volume` },
    },
    {
      id: "a loss is not declared in the middle of a restoration",
      ...{ after: "close the origin", step: "new database", ...refused },
      ...{ host: lost, prints: "não é a origem que a restauração" },
    },
    // The rest of a restoration after a total loss: there is no origin to close, to open or to discard.
    ...(
      [
        ["files of the owner", "close the stack"],
        ["close the stack", "close the origin"],
        ["close the origin", "origin still closed"],
        ["new database", "new database"],
        ["simulate the load", "load"],
        ["verify", "free the new volume"],
        ["load", "abandon"],
        ["load", "drop a partial load"],
      ] as const
    ).map(
      ([after, step]): Hazard => ({
        id: `after a total loss, "${step}" goes on without an origin`,
        ...{ after, step, host: lostHost, succeeds: true },
        without: new RegExp(`-v ${OLD}:|inspect .*${OLD}$`),
      })
    ),
    // Lost since the reservation: there is no origin, and nobody asks Docker who uses it.
    ...(
      [
        ["close the origin", "origin still closed"],
        ["new database", "new database"],
        ["simulate the load", "load"],
      ] as const
    ).map(
      ([after, step]): Hazard => ({
        id: `after a loss before the reservation, "${step}" asks nothing of an origin`,
        ...{ after, step, host: [...lostHost, { place: "-" }], succeeds: true },
        without: new RegExp(OLD),
      })
    ),
    {
      id: "after a total loss, the new database is released",
      ...{ after: "free the new volume", step: "release", succeeds: true, prints: "stack no ar" },
      host: [...lostHost, { env: envOf(NEW) }],
    },
    // The origin that was declared lost is back, or nobody can tell, right before the switch.
    ...(
      [
        ["its volume is back", [{ volume: OLD }], `LOST=yes, mas o volume ${OLD} existe`],
        ["its files are back", [{ file: `state/volumes/${OLD}/_data/x` }], "ainda existe"],
        ["a container uses it", [{ mark: "container/other", value: OLD }], "ainda usa"],
        ["another Docker answers", [{ mark: "other-engine" }], "outro Docker"],
        [
          "its disk is here and not in place",
          [{ mark: "other-disk" }, { file: "disks/disk-1" }],
          "monte-o",
        ],
        [
          "nobody can examine its path",
          [{ mark: "blind", value: `volumes/${OLD}/_data` }],
          "não deu para conferir",
        ],
        ["the reservation does not say where it was", [{ place: "" }], "onde a origem ficava"],
        [
          "the reservation lost the path",
          [{ place: "unix:///run/docker.sock disk-1" }],
          "onde a origem ficava",
        ],
        ["there is another database", [{ volume: other }], `o volume ${other} existe`],
      ] as const
    ).flatMap(([what, differences, prints]): Hazard[] =>
      (
        [
          ["free the new volume", "release", [{ env: envOf(NEW) }]],
          ["verify", "free the new volume", []],
          ["simulate the load", "load", []],
        ] as const
      ).map(([after, step, host]) => ({
        id: `after a declared loss, "${step}" is refused when ${what}`,
        ...{ after, step, host: [...lostHost, ...host, ...differences], ...refused, prints },
        unitFile: "masked" as const,
      }))
    ),
    {
      id: "after a declared loss, an origin that waits for its discard does not stop the release",
      ...{ after: "free the new volume", step: "release", succeeds: true, prints: "stack no ar" },
      host: [
        ...[{ edit: ["LOST=no", "LOST=yes"] as const }, { reserved: `${OLD} yes lost` }],
        ...[{ clear: `volume/${OLD}` }, { clear: `volumes/${OLD}` }, { env: envOf(NEW) }],
      ],
    },
    // --- the process died after the switch was recorded, and before the stack was up
    ...(
      [
        ["the origin is there", []],
        ["the origin is lost", [{ clear: `volume/${OLD}` }, { clear: `volumes/${OLD}` }]],
        ["somebody created the origin again", [{ clear: `volume/${OLD}` }, { volume: OLD }]],
        ["Docker says nothing of the origin", [{ mark: "silent-mountpoint" }]],
        ["the proof of the check is gone", [{ clear: `../restoration/${id}.verified` }]],
      ] as const
    ).map(
      ([what, differences]): Hazard => ({
        id: `a release that stopped after the switch goes on when ${what}`,
        ...{ after: "free the new volume", step: "release", succeeds: true, prints: "stack no ar" },
        host: [{ env: envOf(NEW) }, { file: `restoration/${id}.released` }, ...differences],
        // Nothing of the origin is asked or touched, and the instant stays.
        without: new RegExp(`${OLD}|^date`),
        leaves: { unit: "loaded", enabled: "yes", "service-postgres": NEW },
        files: { "WORK.released": undefined },
      })
    ),
    ...(
      [
        ["the new volume is not there", [{ clear: `volume/${NEW}` }], "não há volume"],
        [
          "the new volume is of someone else",
          [{ clear: `volume/${NEW}` }, { volume: NEW, label: "portfolio.restoration=other" }],
          "não é desta restauração",
        ],
        ["portfolio.env names the origin", [{ env: envOf(OLD) }], "o Compose não usa o volume"],
        ["another restoration took the host", [taken], isCurrent],
        [
          "the script says that the origin was lost",
          [{ edit: ["LOST=no", "LOST=yes"] }],
          "não é a origem que",
        ],
        [
          "the script names another origin",
          [{ edit: [`OLD=${OLD} `, `OLD=${other} `] }],
          "não é a origem que",
        ],
        [
          "nobody can examine the record",
          [{ mark: "blind", value: `${id}.released` }],
          "não deu para conferir",
        ],
        ["Docker does not answer", [failsAt("release", 2)], ""],
      ] as const
    ).map(
      ([what, differences, prints]): Hazard => ({
        id: `a release that stopped after the switch is refused when ${what}`,
        ...{ after: "free the new volume", step: "release", ...refused, prints },
        host: [{ env: envOf(NEW) }, { file: `restoration/${id}.released` }, ...differences],
        unitFile: "masked",
      })
    ),
    {
      id: "a release that did not start the stack is finished without the origin",
      ...{ after: "release", step: "release", succeeds: true, prints: "stack no ar" },
      host: [
        ...["postgres", "api-a", "api-b", "worker"].map((name) => ({ clear: `service-${name}` })),
        ...[{ clear: `volume/${OLD}` }, { clear: `volumes/${OLD}` }],
      ],
      leaves: { "service-postgres": NEW },
    },
    ...["back to the origin", "abandon", "declare the loss", "free the new volume"].map(
      (step): Hazard => ({
        id: `after the switch was recorded, "${step}" has no way back, even without the origin`,
        ...{ after: "free the new volume", step, ...refused, prints: "já foi liberada" },
        host: [
          { file: `restoration/${id}.released` },
          ...[{ clear: `volume/${OLD}` }, { clear: `volumes/${OLD}` }],
          ...(step === "declare the loss" ? [{ edit: ["LOST=no", "LOST=yes"] as const }] : []),
        ],
        unitFile: "masked",
      })
    ),
    {
      id: "after a total loss, there is no origin to come back",
      ...{ after: "load", step: "back to the origin", ...refused },
      ...{ host: lostHost, prints: "não há origem para onde voltar" },
    },
    ...["directory of the origin", "deadline", "remove the volume of the origin"].map(
      (step): Hazard => ({
        id: `after a total loss, "${step}" has no origin`,
        ...{ after: "erase the keys", step, ...refused },
        ...{ host: lostHost, prints: "não há origem para registrar" },
      })
    ),
    {
      id: "a loss is refused in the middle when a database appears",
      ...{ after: "load", step: "drop a partial load", ...refused },
      ...{ host: [...lostHost, { volume: other }], prints: `o volume ${other} existe neste host` },
    },
    // --- the origin is lost in the middle of a restoration
    ...(
      [
        ["it still exists", { volume: OLD }, `LOST=yes, mas o volume ${OLD} existe`],
        ["its files are still there", { file: `state/volumes/${OLD}/_data` }, "ainda existe"],
        ["another Docker answers", { mark: "other-engine" }, "outro Docker"],
        ["a container still uses it", { mark: "container/other", value: OLD }, "ainda usa"],
        [
          "nobody can examine its path",
          { mark: "blind", value: `volumes/${OLD}/_data` },
          "não deu para conferir",
        ],
        ["the script still says that it is there", { edit: ["LOST=yes", "LOST=no"] }, "LOST=yes"],
        ["there is another database", { volume: other }, `o volume ${other} existe`],
        [
          "the reservation is of another origin",
          { reserved: "portfolio-other no created" },
          "não reservou",
        ],
        ["another restoration took the host", taken, isCurrent],
      ] as const
    ).flatMap(([what, difference, prints]): Hazard[] =>
      ["simulate the declared loss", "declare the loss"].map((step) => ({
        id: `"${step}" is refused when ${what}`,
        ...{ after: "simulate the declared loss", step, host: [difference], ...refused, prints },
      }))
    ),
    ...[1, 2, 3, 4].map(
      (failed): Hazard => ({
        id: `the loss is not declared when the question ${failed} has no answer`,
        ...{ after: "simulate the declared loss", step: "declare the loss", ...refused },
        host: [failsAt("declare the loss", failed)],
      })
    ),
    {
      id: "the disk of the origin that is here and not mounted is not a loss",
      ...{ after: "simulate the declared loss", step: "simulate the declared loss", ...refused },
      host: [{ mark: "other-disk" }, { file: "disks/disk-1" }],
      prints: "monte-o",
    },
    {
      id: "the owner sees that the disk of the origin left the host",
      ...{ after: "simulate the declared loss", step: "simulate the declared loss" },
      ...{ host: [{ mark: "other-disk" }], succeeds: true },
      prints: "disco: disk-1, o da reserva, não está mais neste host",
    },
    {
      id: "the owner sees that the reservation already did not know the disk",
      ...{ after: "simulate the declared loss", step: "simulate the declared loss" },
      host: [{ place: "unix:///run/docker.sock - <path>" }],
      ...{ succeeds: true, prints: "disco: desconhecido desde a reserva" },
    },
    {
      id: "the owner sees that nobody knows the disk of the origin",
      ...{ after: "simulate the declared loss", step: "simulate the declared loss" },
      ...{ host: [{ mark: "no-uuid" }], succeeds: true },
      prints: "disco: disk-1, o da reserva, não está mais neste host",
    },
    {
      id: "the loss is not declared with the code of another plan",
      ...{ after: "simulate the declared loss", step: "declare the loss", ...refused },
      ...{ host: [{ clear: `../restoration/${id}.id` }], prints: "não deu para ler" },
    },
    {
      id: "the loss is not declared when something changed after the simulation",
      ...{ after: "simulate the declared loss", step: "declare the loss", ...refused },
      ...{ host: [{ mark: "other-plan" }], prints: "o que foi mostrado mudou" },
    },
    ...["OLD no", "OLD no created"].map(
      (text): Hazard => ({
        id: `the loss needs a whole reservation, and not ${text}`,
        ...{ after: "simulate the declared loss", step: "declare the loss", ...refused },
        host: [
          { mark: `../restoration/${id}.id`, value: `x\n${text.replace("OLD", OLD)}` },
          { mark: "../restoration/.current", value: `${id} x` },
        ],
      })
    ),
    {
      id: "a loss is not declared after the release",
      ...{ after: "register", step: "declare the loss", ...refused, prints: "já foi liberada" },
      host: [{ clear: `volume/${OLD}` }, { edit: ["LOST=no", "LOST=yes"] }],
    },
    {
      id: "a loss is not even shown after the release",
      ...{ after: "register", step: "simulate the declared loss", ...refused },
      host: [{ clear: `volume/${OLD}` }, { edit: ["LOST=no", "LOST=yes"] }],
      ...{ prints: "já foi liberada", lacks: "nada mudou" },
    },
    ...["", "name@example.com", '"Whole Name"'].map(
      (typed): Hazard => ({
        id: `the loss is not declared by ${JSON.stringify(typed)}`,
        ...{ after: "simulate the declared loss", step: "declare the loss", host: [], ...refused },
        typed: ["<apelido do proprietário>", typed],
        prints: "falta o apelido",
      })
    ),
    ...["silent-context", "silent-mountpoint"].map(
      (mark): Hazard => ({
        id: `the origin is not reserved without knowing where it is, with ${mark}`,
        ...{ after: "script", step: "keys in memory", host: [{ mark }], ...refused },
        prints: "o Docker não disse onde",
      })
    ),
    {
      id: "a declaration that stopped before the reservation changed is completed",
      ...{ after: "declare the loss", step: "declare the loss", succeeds: true },
      ...{ host: [{ reserved: `${OLD} no created` }], prints: "declarada" },
    },
    {
      id: "a declared loss is not declared again",
      ...{ after: "declare the loss", step: "declare the loss", host: [], succeeds: true },
      ...{ prints: `a perda de ${OLD} já foi declarada`, without: /sha256sum$/ },
    },
    ...["origin still closed", "abandon", "keys in memory", "close the stack"].map(
      (step): Hazard => ({
        id: `after the loss was declared, "${step}" goes on`,
        ...{ after: "declare the loss", step, host: [], succeeds: true },
        ...(step === "abandon"
          ? { files: holders(...earlier) }
          : { leaves: { unit: "masked" }, unitFile: "masked" as const }),
      })
    ),
    {
      id: "after the loss was declared, there is no origin to come back",
      ...{ after: "declare the loss", step: "back to the origin", host: [], ...refused },
      prints: "não há origem para onde voltar",
    },
    // The same script before the edit, or an origin that somebody created again with that name.
    ...[
      "keys in memory",
      "close the stack",
      "origin still closed",
      "abandon",
      "free the new volume",
    ].map(
      (step): Hazard => ({
        id: `after the loss was declared, "${step}" with LOST=no changes nothing`,
        ...{ after: "declare the loss", step, ...refused },
        host: [{ edit: ["LOST=yes", "LOST=no"] }, { volume: OLD }],
      })
    ),
    // --- the project of the guard
    ...(isFirst
      ? [
          {
            id: "the project gets only to the input of the job, whatever the shell of the operator exports or traces",
            ...{ after: "release", step: "external backup", host: [], succeeds: true },
            typed: [
              "backup_restored backup\n",
              "export answer PROJECT PROJECT_VOLUME\nset -ax\nbackup_restored backup\n[[ $- == *a*x* ]]\nset +ax\n",
            ] as const,
            calls:
              /^docker compose .* --env-file \/dev\/null -f - .* run -T --rm --no-deps backup$/,
          },
          // The file changes after the block asked which volume is active. What counts is what was captured.
          {
            id: "the final export does not run when portfolio.env names another volume before the capture",
            ...{ after: "close the stack", step: "final export", ...refused },
            ...{ host: [], prints: "o Compose não usa o volume" },
            typed: [
              "before_switch\n",
              `before_switch\necho "PORTFOLIO_POSTGRES_VOLUME=${NEW}" > /etc/portfolio/portfolio.env\n`,
            ] as const,
            calls: /^release-images\.sh project /,
          },
          // Each block asks for the volume first. The job does not depend on it to read, nor to refuse.
          {
            id: "a job reads the project when nothing read it before",
            ...{ after: "close the stack", step: "final export", host: [], succeeds: true },
            typed: ['stack_uses "$OLD"\n', ""] as const,
            calls: /^docker compose .* run -T --rm --no-deps erasure-export$/,
          },
          {
            id: "a job does not run after a refusal of the guard, also where set -e does not stop it",
            ...{ after: "close the stack", step: "final export", ...refused },
            ...{ host: [{ mark: "leaks" }], prints: "a value has a $ outside single quotes" },
            typed: [
              'stack_uses "$OLD"\nrun_job erasure-export\n',
              "run_job erasure-export || exit 1\n",
            ] as const,
          },
          // Config would print the project. Neither it nor a case variant of a job may ask for it.
          {
            id: "no command but the three jobs gets to the client, nor asks for the project",
            ...{ after: "close the stack", step: "final export", host: [], succeeds: false },
            typed: [
              'stack_uses "$OLD"\nrun_job erasure-export\n',
              "shopt -s nocasematch\nif run_job BACKUP || run_job backup local-backup; then exit 0; fi\nrun_job config || exit 1\n",
            ] as const,
            prints: "só a exportação final e os dois backups rodam por aqui",
            without: /^(?:docker compose|release-images\.sh) /,
          },
          {
            id: "no job runs with an answer that has only the volume",
            ...{ after: "close the stack", step: "final export", ...refused },
            ...{ host: [{ mark: "only-volume" }], prints: "não entregou o volume e o projeto" },
            typed: ['stack_uses "$OLD"\n', ""] as const,
          },
          {
            id: "the guard is not asked in a block that chose no Docker",
            ...{ after: "close the stack", step: "final export", host: [], succeeds: false },
            typed: [`${LOADED}\nbefore_switch\n`, `${LOADED} keys\n`] as const,
            ...{ prints: "não escolheu um Docker", without: /^(?:docker|release-images\.sh) / },
          },
        ]
      : []),
    // --- what Compose and Docker say may repeat a secret
    ...(
      [
        ["close the stack", "final export", []],
        ["load", "back to the origin", []],
        ["free the new volume", "release", [{ env: envOf(NEW) }]],
        ["release", "external backup", []],
        ["external backup", "local backup", []],
      ] as const
    ).flatMap(([after, step, host]): Hazard[] =>
      (
        [
          ["leaks", "a value has a $ outside single quotes"],
          ["leaks-and-fails", "portfolio.env, line 3"],
          ["leaks-otherwise", "its message is not shown"],
        ] as const
      ).map(([mark, prints]) => ({
        id: `"${step}" does not repeat what Compose says of a secret, with ${mark}`,
        ...{ after, step, host: [...host, { mark }], ...refused, prints },
      }))
    ),
    ...(
      [
        ["files of the owner", "list the sets", `../keys-${id}/r2.env`],
        ["files of the owner", "download a set", `../keys-${id}/restore.env`],
        ["load", "load", `../keys-${id}/target.env`],
        ["register", "deadline", `../origins/origin-${id}/origin.env`],
      ] as const
    ).flatMap(([after, step, path]): Hazard[] =>
      ["SENTINEL of two words\n", "=SENTINEL\n", "A=1\nSENTINEL+/==\n"].map((text) => ({
        id: `"${step}" does not repeat ${JSON.stringify(text)} of ${path}`,
        ...{
          after,
          step,
          succeeds: false,
          prints: "use NOME=valor",
          without: /isolated-origin|dist.cli/,
        },
        host: [{ mark: path, value: text.trimEnd() }],
      }))
    ),
    {
      id: "an environment file that is not there is not an empty one",
      ...{ after: "files of the owner", step: "list the sets", succeeds: false },
      ...{ host: [{ clear: `../keys-${id}/r2.env` }], prints: "não deu para ler" },
      without: /dist.cli/,
    },
    // --- the batches that the local backups left in the host
    ...["download a set", "check a local backup without the storage"].flatMap((step): Hazard[] => [
      {
        id: `"${step}" goes on in a host that never had a local backup`,
        ...{ after: "put a local backup in place", step, succeeds: true },
        ...{ host: [{ clear: "../host-erasures" }], without: /host-erasures/ },
      },
      {
        id: `"${step}" stops when it cannot tell whether the host has batches`,
        ...{ after: "put a local backup in place", step, succeeds: false },
        ...{ host: [{ mark: "blind", value: "host-erasures" }], prints: "não deu para conferir" },
        without: /dist.cli/,
      },
    ]),
    // --- the set that is restored
    {
      id: "the same local backup may be put in place again",
      ...{ after: "put a local backup in place", step: "put a local backup in place", host: [] },
      succeeds: true,
      files: { "WORK/backup": undefined, "WORK/backup/.backup.new": undefined },
    },
    {
      id: "a local backup does not take the place of another set",
      ...{ after: "put a local backup in place", step: "put a local backup in place" },
      host: [{ mark: `../restoration/${id}/backup/backup-manifest.json`, value: "other" }],
      ...{ ...refused, prints: "já tem outro conjunto" },
    },
    {
      id: "a copy that stopped is made again",
      ...{ after: "list the sets", step: "put a local backup in place", succeeds: true },
      host: [{ file: `restoration/${id}/.backup.new/other` }],
      files: { "WORK/.backup.new": null, "WORK/backup/other": undefined },
    },
    // --- what changes from one host to another
    {
      id: "without another user, the secrets keep their owner",
      ...{ after: "files of the owner", step: "files of the owner", succeeds: true },
      ...{ host: [{ edit: ["JOB_USER=10005:10005", "JOB_USER=0:0"] }], without: /^chown/ },
    },
    ...[[{ file: "etc/signoz.env" }], [{ mark: "blind", value: "etc/signoz.env" }]].map(
      (host, at): Hazard => ({
        id:
          at === 0
            ? "the stack takes signoz.env"
            : "a signoz.env that cannot be examined is not left out",
        ...{ after: "close the stack", step: "final export", host, succeeds: true },
        calls:
          /^release-images\.sh project .* --env-file etc\/portfolio\.env .* --env-file etc\/signoz\.env -- /,
      })
    ),
    ...["external backup", "local backup"].map(
      (step): Hazard => ({
        id: `"${step}" is not of the new database before the release`,
        ...{ after: "free the new volume", step, host: [], ...refused },
        prints: "ainda não foi liberada",
      })
    ),
    ...["external backup", "local backup"].map(
      (step): Hazard => ({
        id: `"${step}" is refused with a database on the new volume that nobody released`,
        ...{ after: "free the new volume", step, ...refused, prints: "ainda não foi liberada" },
        host: [{ env: envOf(NEW) }, { mark: "service-postgres", value: NEW }],
      })
    ),
    {
      id: "when today's external backup already exists, it is only verified",
      ...{
        after: "release",
        step: "external backup",
        host: [{ mark: "daily-occupied" }],
        succeeds: true,
        prints: "external backup verified:",
      },
    },
    {
      id: "the local backup after it uses the active new volume",
      ...{
        after: "external backup",
        step: "local backup",
        host: [{ mark: "daily-occupied" }],
        succeeds: true,
        prints: "local backup completed:",
      },
      env: {
        call: /^docker compose .* run .* local-backup$/,
        values: { PORTFOLIO_POSTGRES_VOLUME: NEW },
      },
    },
    ...["external backup", "local backup"].flatMap((step): Hazard[] =>
      (
        [
          ["portfolio.env names the origin", [{ env: envOf(OLD) }], "o Compose não usa o volume"],
          [
            "the database in service is on the origin",
            [{ mark: "service-postgres", value: OLD }],
            "não está saudável sobre",
          ],
          [
            "the database is not healthy",
            [{ mark: "unhealthy-postgres" }],
            "não está saudável sobre",
          ],
        ] as const
      ).map(([what, host, prints]) => ({
        id: `"${step}" is refused when ${what}`,
        ...{ after: "release", step, host, ...refused, prints },
      }))
    ),
    // --- the current restoration of the host
    ...(
      [
        ["files of the owner", "close the stack", []],
        ["close the stack", "final export", []],
        ["final export", "close the origin", []],
        ["new database", "load", []],
        ["verify", "free the new volume", []],
        ["free the new volume", "release", [{ env: envOf(NEW) }]],
        ["register", "release", []],
        ["release", "external backup", []],
        ["external backup", "local backup", []],
      ] as const
    ).flatMap(([after, step, host]): Hazard[] =>
      (
        [
          ["left the host", { holder: "previous" }, isCurrent],
          ["lost the host to another one", taken, `${isCurrent} ${rival}, e não ${id}`],
          ["cannot read who took the host", { ...taken, value: "" }, "não deu para ler"],
          ["finds only a name", { ...taken, value: rival }, "não deu para ler"],
          ["finds only a secret", { ...taken, value: taken.value.slice(-36) }, "não deu para ler"],
          ["finds half a line", { ...taken, value: `${rival} 00000000` }, "não deu para ler"],
          [
            "cannot examine who took the host",
            { mark: "blind", value: "restoration/.current" },
            "não deu para ler",
          ],
        ] as const
      ).map(([what, difference, prints]) => ({
        id: `after "${after}", "${step}" changes nothing when the restoration ${what}`,
        ...{ after, step, host: [...host, difference], ...refused, prints },
      }))
    ),
    ...(
      [
        ["script", "keys in memory"],
        ["close the origin", "keys in memory"],
        ["load", "back to the origin"],
      ] as const
    ).flatMap(([after, step]): Hazard[] =>
      (
        [
          [
            "while another restoration is under way",
            [taken],
            `a restauração ${rival} está em andamento`,
          ],
          [
            "when it cannot tell whether the other one was released",
            [taken, { mark: "blind", value: `restoration/${rival}.released` }],
            "não deu para conferir",
          ],
          ["when nobody can read who took the host", [{ ...taken, value: "" }], "não deu para ler"],
          [
            "when nobody can examine who took the host",
            [{ mark: "blind", value: "restoration/.current" }],
            "não deu para conferir",
          ],
        ] as const
      ).map(([what, host, prints]) => ({
        id: `after "${after}", "${step}" does not take the host ${what}`,
        ...{ after, step, host, ...refused, prints },
      }))
    ),
    {
      id: "a restoration takes the host of another one that was released",
      ...{ after: "script", step: "keys in memory", succeeds: true },
      host: [taken, { file: `restoration/${rival}.released` }],
      files: holders(id, rival),
    },
    {
      id: "a reservation that stopped before it took the host is completed",
      ...{ after: "keys in memory", step: "keys in memory", succeeds: true },
      ...{ host: [{ holder: "previous" }], files: holders(id, ...earlier) },
    },
    {
      id: "taking the host twice changes nothing",
      ...{ after: "keys in memory", step: "keys in memory", host: [], succeeds: true },
      files: { [CURRENT]: undefined },
    },
    {
      id: "a restoration that left the host takes it again",
      ...{ after: "back to the origin", step: "keys in memory", host: [], succeeds: true },
      files: holders(id, ...earlier),
    },
    {
      id: "after a total loss, an abandoned restoration leaves the host",
      ...{ after: "load", step: "abandon", host: lostHost, succeeds: true },
      files: holders(...earlier),
    },
    ...[[{ holder: "previous" }], [taken]].map(
      (host, at): Hazard => ({
        id: `after a total loss, abandoning does not take the host from ${at === 0 ? "the one before" : "another one"}`,
        ...{ after: "load", step: "abandon", host: [...lostHost, ...(host as Difference[])] },
        ...{ succeeds: true, files: { [CURRENT]: undefined } },
      })
    ),
    {
      id: "after a total loss, a restoration that still has its database keeps the host",
      ...{ after: "load", step: "abandon", host: [...lostHost, { mark: "stuck-volume" }] },
      ...{ succeeds: false, files: { [CURRENT]: undefined } },
    },
    {
      id: "after a total loss, keys that cannot be examined do not keep the host",
      ...{ after: "load", step: "abandon", succeeds: false, prints: "não deu para conferir" },
      host: [...lostHost, { mark: "blind", value: `keys-${id}` }],
      ...{ files: holders(...earlier), lacks: "restauração abandonada" },
    },
    {
      id: "a partial load that is dropped keeps the host",
      ...{ after: "load", step: "drop a partial load", host: lostHost, succeeds: true },
      files: { [CURRENT]: undefined },
    },
    {
      id: "an origin that does not start leaves the host to another restoration",
      ...{ after: "load", step: "back to the origin", host: [{ mark: "start-fails" }] },
      ...{ succeeds: false, files: holders(...earlier) },
    },
    {
      id: "a block without a function of the script stops at a wrong value too",
      ...{ after: "files of the owner", step: "files of the owner", ...refused },
      ...{ host: [{ edit: ["LOST=no ", "LOST=maybe "] }], prints: "confira ID, OLD e LOST" },
    },
    // --- names that were used before
    ...[
      ["an ID that is empty", [`ID=${id} `, "ID= "]],
      ["an ID with other characters", [`ID=${id} `, "ID=2026_12 "]],
      ["an ID that is too long", [`ID=${id} `, `ID=${"a".repeat(46)} `]],
      ["the volume of another service", [`OLD=${OLD} `, "OLD=portfolio_signoz-metadata-data "]],
      ["the new volume as the origin", [`OLD=${OLD} `, `OLD=${NEW} `]],
      ["another word for the loss", ["LOST=no ", "LOST=maybe "]],
    ].flatMap(([what, edit]): Hazard[] =>
      ["keys in memory", "close the stack", "new database", "abandon"].map((step) => ({
        id: `with ${what as string}, "${step}" changes nothing`,
        ...{ after: "script", step, host: [{ edit: edit as [string, string] }], ...refused },
        prints: "confira ID",
      }))
    ),
    ...["container", "network"].map(
      (kind): Hazard => ({
        id: `a ${kind} with the name of the new database is not adopted at the beginning`,
        ...{ after: "script", step: "keys in memory", ...refused },
        host: [{ mark: `${kind}/${NEW}`, value: "\nother=1" }],
        prints: `${kind} ${NEW} já existe`,
      })
    ),
    {
      id: "a volume with the name of the new database is not adopted at the beginning",
      ...{ after: "script", step: "keys in memory", ...refused },
      ...{ host: [{ volume: NEW }], prints: `volume ${NEW} já existe` },
    },
    ...[
      `restoration/${id}`,
      `restoration/${id}.released`,
      `restoration/${id}.loss`,
      `restoration/${id}.verified`,
      `keys-${id}`,
      `origins/origin-${id}`,
    ].map(
      (file): Hazard => ({
        id: `${file} of another restoration is not adopted`,
        ...{ after: "script", step: "keys in memory", ...refused },
        ...{ host: [{ file }], prints: "já existe: use outro ID" },
      })
    ),
    {
      id: "a script that exists is not overwritten",
      ...{ after: "script", step: "script", host: [], succeeds: false },
      prints: "cannot overwrite existing file",
    },
    // --- what has the name of the new database must have its label
    ...["container", "network"].flatMap((kind): Hazard[] =>
      (
        [
          ["current configuration", "new database"],
          ["load", "abandon"],
          ["load", "back to the origin"],
          ["load", "drop a partial load"],
          ["verify", "free the new volume"],
        ] as const
      ).map(([after, step]) => ({
        id: `"${step}" changes nothing with a ${kind} of someone else`,
        ...{ after, step, succeeds: false, prints: `${kind} ${NEW} não é desta restauração` },
        host: [{ mark: `${kind}/${NEW}`, value: "\nportfolio.restoration=other" }],
        without: /^docker (?:stop|rm|start|volume (?:create|rm)|network (?:create|rm))|--name/,
      }))
    ),
    ...(
      [
        ["current configuration", "new database"],
        ["load", "abandon"],
        ["verify", "free the new volume"],
        ["free the new volume", "release"],
      ] as const
    ).map(
      ([after, step]): Hazard => ({
        id: `"${step}" changes nothing with a volume of someone else`,
        ...{ after, step, succeeds: false, prints: `volume ${NEW} não é desta restauração` },
        host: [
          ...(after === "current configuration" ? [] : [{ clear: `volume/${NEW}` }]),
          ...[{ volume: NEW, label: "portfolio.restoration=other" }],
          ...(step === "release" ? [{ env: envOf(NEW) }] : []),
        ],
        without:
          /^docker (?:stop|rm|start|volume (?:create|rm)|network (?:create|rm))|--name|^systemctl (?!show)/,
      })
    ),
    {
      id: "the release needs the volume of this restoration",
      ...{ after: "free the new volume", step: "release", succeeds: false },
      host: [{ clear: `volume/${NEW}` }, { env: envOf(NEW) }],
      ...{ prints: "não há volume", without: /^systemctl (?!show)/ },
    },
    {
      id: "a job does not write without the container of this restoration",
      ...{ after: "simulate the load", step: "load", succeeds: false },
      host: [{ clear: `container/${NEW}` }],
      ...{ prints: "não há banco novo", without: /restore-backup/ },
    },
    // --- nothing is released without a check that finished on this very database
    ...(
      [
        ["nobody checked it", [{ clear: proof }]],
        [
          "the check stopped before its end",
          [{ clear: proof }, { mark: `${proof}.new`, value: "x" }],
        ],
        ["the proof is empty", [{ mark: proof }]],
        [
          "the proof is of another restoration",
          [{ mark: proof, value: "00000000-0000-4000-8000-000000000000 created" }],
        ],
        [
          "somebody created the volume again in another second, with the same name and label",
          [{ clear: `volume/${NEW}` }, { volume: NEW, label: "own" }],
        ],
        [
          "the volume is of another second",
          [{ mark: `volume/${NEW}/created`, value: "another second" }],
        ],
      ] as const
    ).flatMap(([what, differences]): Hazard[] => [
      {
        id: `the new volume is not freed when ${what}`,
        ...{ after: "verify", step: "free the new volume", host: differences, ...refused },
        ...{ prints: `nada prova o verify deste ${NEW}`, lacks: "volume livre" },
      },
      {
        id: `the new database is not released when ${what}`,
        ...{ after: "verify", step: "release", ...refused, prints: `verify deste ${NEW}` },
        // Somebody took the container and the network away by hand.
        host: [
          ...[{ env: envOf(NEW) }, { clear: `container/${NEW}` }, { clear: `network/${NEW}` }],
          ...differences,
        ],
        ...{ unitFile: "masked", files: { "WORK.released": undefined } },
      },
    ]),
    // --- the answer was right and the reading failed: it is a doubt, and a doubt changes nothing
    ...(
      [
        ["the proof", "free the new volume", "cat", ".verified", 1, `verify deste ${NEW}`],
        ["the new volume", "free the new volume", "docker", ofNew, 1, afterAnswer("docker")],
        ["the reservation", "free the new volume", "sed", "-n 2p", 1, unreadMark],
        ["the proof", "release", "cat", ".verified", 1, `verify deste ${NEW}`],
        ["the new volume", "release", "docker", ofNew, 1, afterAnswer("docker")],
        // One of them before it asks for the record of the switch, and the other with the origin.
        ["the reservation", "release", "sed", "-n 2p", 1, unreadMark],
        ["the origin in the reservation", "release", "sed", "-n 2p", 2, unreadMark],
      ] as const
    ).map(
      ([what, step, late, args, use, prints]): Hazard => ({
        id: `"${step}" is refused when reading ${what} fails after the right answer`,
        ...{
          after: step === "release" ? "free the new volume" : "verify",
          step,
          ...refused,
          prints,
        },
        host: [...(step === "release" ? [{ env: envOf(NEW) }] : []), { late, args, use }],
        ...{ unitFile: "masked", files: { "WORK.released": undefined } },
      })
    ),
    {
      id: "a release after the switch is refused when reading the reservation fails after the answer",
      ...{ after: "free the new volume", step: "release", ...refused, prints: unreadMark },
      host: [
        ...[{ env: envOf(NEW) }, { file: `restoration/${id}.released` }],
        { late: "sed", args: "-n 2p", use: 1 },
      ],
      unitFile: "masked",
    },
    ...(
      [
        ["files of the owner", "close the stack"],
        ["load", "back to the origin"],
        ["load", "abandon"],
        ["discard", "remove the volume of the origin"],
      ] as const
    ).map(
      ([after, step]): Hazard => ({
        id: `"${step}" is refused when reading the reservation fails after the right answer`,
        ...{ after, step, ...refused, prints: unreadMark },
        host: [{ late: "sed", args: "-n 2p", use: 1 }],
      })
    ),
    {
      id: "a check leaves no proof when the last question about its volume fails after the answer",
      ...{ after: "verify", step: "verify", succeeds: false, prints: afterAnswer("docker") },
      host: [{ late: "docker", args: ofNew, use: 2 }],
      files: { [VERIFIED]: null, [`${VERIFIED}.new`]: undefined },
    },
    // --- what is seen after a rename may not be on the disk yet: an earlier run may have stopped
    // between the two, and only the directory that reached the disk lets anything else happen
    ...(
      [
        ["verify", "free the new volume", [], unsafeProof],
        ["free the new volume", "release", [{ env: envOf(NEW) }], unsafeProof],
        [
          "free the new volume",
          "release",
          [{ env: envOf(NEW) }, { file: `restoration/${id}.released` }],
          unsafeSwitch,
        ],
        ["release", "release", [], unsafeSwitch],
      ] as const
    ).map(
      ([after, step, host, prints], at): Hazard => ({
        id: `"${step}" changes nothing while its directory does not reach the disk (${["the proof", "the proof, before the switch", "a switch recorded before", "a switch in service"][at]!})`,
        ...{ after, step, ...refused, prints },
        host: [...host, { late: "sync", args: RECORDS, use: "every" }],
        ...{ unitFile: at === 3 ? "file" : "masked", files: { "WORK.released": undefined } },
      })
    ),
    {
      id: "a switch that was recorded and did not reach the disk does not start the stack",
      ...{ after: "free the new volume", step: "release", succeeds: false, prints: unsafeSwitch },
      host: [{ env: envOf(NEW) }, { late: "sync", args: RECORDS, use: 2 }],
      ...{ without: /^systemctl (?!show)/, unitFile: "masked", lacks: "stack no ar" },
      files: { "WORK.released": "600", "WORK.released.new": undefined },
    },
    // The host was taken, or the loss declared, by a run that may have stopped before the disk.
    ...(
      [
        ["files of the owner", "keys in memory", unsafeHost, "file"],
        ["load", "back to the origin", unsafeHost, "masked"],
        ["declare the loss", "simulate the declared loss", unsafeLoss, "masked"],
        ["declare the loss", "declare the loss", unsafeLoss, "masked"],
      ] as const
    ).map(
      ([after, step, prints, unitFile]): Hazard => ({
        id: `"${step}" repeated after "${after}" changes nothing while its directory does not reach the disk`,
        ...{ after, step, ...refused, prints, unitFile, lacks: "siga como perda total" },
        host: [{ late: "sync", args: RECORDS, use: "every" }],
      })
    ),
    // Whoever has the host now is asked first, and the disk only after it.
    ...["simulate the declared loss", "declare the loss"].flatMap((step) =>
      ([[], [{ late: "sync", args: RECORDS, use: "every" }]] as const).map(
        (host): Hazard => ({
          id: `"${step}" is not repeated after another restoration took the host${host.length > 0 ? ", with a disk that fails" : ""}`,
          ...{ after: "declare the loss", step, host: [taken, ...host], ...refused },
          ...{ prints: `${isCurrent} ${rival}, e não ${id}`, lacks: "siga como perda total" },
        })
      )
    ),
    {
      id: "a declared loss is not simulated again, only confirmed on the disk",
      ...{ after: "declare the loss", step: "simulate the declared loss", host: [] },
      ...{ succeeds: true, prints: `a perda de ${OLD} já foi declarada`, lacks: "nada mudou" },
      ...{ without: /sha256sum$|^date/, files: { "WORK.loss": undefined, "WORK.id": undefined } },
    },
    {
      id: "a check whose proof did not reach the disk does not end well",
      ...{ after: "owner", step: "verify", succeeds: false },
      host: [{ late: "sync", args: RECORDS, use: 3 }],
      prints: "sync: failed after its answer",
      files: { [VERIFIED]: "600", [`${VERIFIED}.new`]: undefined },
    },
    // Nothing can start the origin, and the keys never go to the disk, or no job runs.
    ...(
      [
        ["what may start the origin", "simulate the load", "load", ...ofUnit],
        ["what may start the origin", "final export", "origin still closed", ...ofUnit],
        ["what may start the origin", "close the origin", "new database", ...ofUnit],
        ["where the keys are", "simulate the load", "load", ...ofKeys],
        ["where the keys are", "script", "keys in memory", ...ofKeys],
      ] as const
    ).map(
      ([what, after, step, late, args, prints]): Hazard => ({
        id: `"${step}" is refused when asking ${what} fails after the right answer`,
        ...{ after, step, succeeds: false, prints, lacks: "origem protegida" },
        host: [{ late, args, use: 1 }],
        without: /restore-backup|provision-roles|^docker (?:network|volume) create|^chown/,
      })
    ),
    // Here the answer is a refusal by itself, in functions that go on after what they call.
    ...(
      [
        ["simulate the load", "load"],
        ["close the origin", "new database"],
      ] as const
    ).map(
      ([after, step]): Hazard => ({
        id: `"${step}" does not run while portfolio.service may start the origin`,
        ...{ after, step, ...refused, prints: "portfolio.service ainda pode subir a origem" },
        host: [{ mark: "unit", value: "loaded" }],
      })
    ),
    // Whether the origin was closed or opened is not known, so the record of who closed it stays.
    {
      id: "an origin whose new permission nobody could read is not closed yet, and keeps its seal",
      ...{ after: "final export", step: "close the origin", succeeds: false },
      host: [{ late: "docker", args: "/origin sh 0", use: 1 }],
      ...{ prints: `não deu para confirmar a permissão de ${OLD}`, without: /--user postgres/ },
      files: { [`ORIGINS/.seal-${OLD}`]: "600" },
    },
    {
      id: "an origin whose permission nobody could read again is not started, and keeps its seal",
      ...{ after: "load", step: "back to the origin", succeeds: false, unitFile: "masked" },
      host: [{ late: "docker", args: "/origin sh 1777", use: 1 }],
      ...{ prints: `não deu para confirmar a permissão de ${OLD}`, lacks: "origem de volta" },
      without: /^systemctl (?!show)/,
      files: { [`ORIGINS/.seal-${OLD}`]: undefined, [CURRENT]: undefined },
    },
    {
      id: "an origin that was opened and kept its seal goes back to work when the step is repeated",
      ...{ after: "load", step: "back to the origin", succeeds: true, prints: "origem de volta" },
      host: [{ mark: `volume/${OLD}/mode`, value: "1777" }],
      ...{ leaves: back, files: { [`ORIGINS/.seal-${OLD}`]: null } },
    },
    // The stack is up only when each service said so, before and after the record of the switch.
    ...(["postgres", "worker", "rum-b"] as const).flatMap((name): Hazard[] =>
      (
        [
          ["load", "back to the origin", OLD, [], undefined],
          ["free the new volume", "release", NEW, [{ env: envOf(NEW) }], "600"],
          [
            "free the new volume",
            "release",
            NEW,
            [{ env: envOf(NEW) }, { file: `restoration/${id}.released` }],
            undefined,
          ],
          ["release", "release", NEW, [], undefined],
        ] as const
      ).map(([after, step, volume, host, released], at) => ({
        id: `"${step}" does not say that ${name} is up when asking it fails after the answer (${at < 2 ? "before the switch" : at === 2 ? "after the switch" : "already up"})`,
        ...{ after, step, succeeds: false },
        host: [
          ...host,
          { late: "docker", args: `service=${name} --filter health=healthy`, use: 1 },
        ],
        prints: name === "postgres" ? `não está saudável sobre ${volume}` : `${name} não está`,
        lacks: step === "release" ? "stack no ar" : "origem de volta",
        // What follows is not asked, and the instant of the switch is recorded only once.
        ...(name === "rum-b" ? {} : { without: /service=rum-b/ }),
        files: { "WORK.released": released },
      }))
    ),
    ...["external backup", "local backup"].map(
      (step): Hazard => ({
        id: `"${step}" does not run when asking about the database fails after the answer`,
        ...{ after: "release", step, ...refused, prints: `não está saudável sobre ${NEW}` },
        host: [{ late: "docker", args: "health=healthy --filter volume=", use: 1 }],
      })
    ),
    // Where the origin is, and what the reservation says of it, are also read before they are used.
    {
      id: "nothing is reserved when asking which Docker it is fails after the right answer",
      ...{ after: "script", step: "keys in memory", ...refused, prints: afterAnswer("docker") },
      host: [{ late: "docker", args: "context inspect", use: 1 }],
    },
    {
      id: "nothing is reserved when asking where the origin is fails after the right answer",
      ...{ after: "script", step: "keys in memory", ...refused, prints: afterAnswer("docker") },
      host: [{ late: "docker", args: "volume inspect --format {{.Mountpoint}}", use: 1 }],
    },
    // --- which release: one choice, before the first job, that nothing changes later
    ...(
      [
        ["missing", false, "não deu para ler home/release-manifest.json"],
        ["other", false, NOT_CONFIRMED],
        ["with lines left over", false, NOT_CONFIRMED],
        ["with lines left over", true, NOT_FINAL],
        ["in another form", true, NOT_FINAL],
        ["with two answers for the api", true, NOT_FINAL],
        ["with two answers for the hash", true, NOT_FINAL],
        ["with the images again at the end", true, NOT_FINAL],
        ["intermediate", true, NOT_FINAL],
        ["not sealed", true, NOT_FINAL],
        ["of staging", true, NOT_FINAL],
        ["without migrations", true, NOT_FINAL],
        ["without the worker", true, NOT_FINAL],
        ["with a tag for the api", true, NOT_FINAL],
      ] as const
    ).map(
      ([manifest, isConfirmed, prints]): Hazard => ({
        id: `nothing is reserved with a manifest that is ${manifest}${isConfirmed ? ", even if confirmed" : ""}`,
        ...{ after: "script", step: "keys in memory", ...refused },
        ...{ host: [{ manifest, isConfirmed }], prints },
      })
    ),
    ...(["cat", "sha256sum"] as const).flatMap((late) =>
      (
        [
          ["the manifest", "script", "keys in memory", "home/release-manifest.json"],
          ["the reservation", "close the origin", "list the sets", ".manifest"],
        ] as const
      ).map(
        ([what, after, step, args]): Hazard => ({
          id: `"${step}" is refused when ${late} fails after the right answer about ${what}`,
          ...{ after, step, ...refused, prints: "não deu para ler" },
          host: [{ late, args, use: 1 }],
        })
      )
    ),
    {
      id: "a reservation whose copy of the manifest is not the confirmed one is not made",
      ...{ after: "script", step: "keys in memory", succeeds: false, without: /^mount/ },
      host: [{ late: "sha256sum", args: ".manifest.new", use: 1 }],
      ...{
        prints: "não deu para ler",
        files: { "WORK.id": undefined, "WORK.manifest": undefined },
      },
    },
    {
      id: "a copy of the manifest left by a claim that stopped does not get in the way of the next one",
      ...{ after: "script", step: "keys in memory", succeeds: true },
      host: ["manifest", "manifest.new"].map((name) => ({
        ...{ mark: `../restoration/${id}.${name}`, value: "x" },
      })),
      files: { "WORK.id": "600", "WORK.manifest.new": null },
    },
    // Another release with the same migrations would be as healthy, and nothing else would tell it.
    ...(
      [
        ["files of the owner", "keys in memory", undefined],
        ["load", "migrate and simulate the merge", /api-image .*migrate\.js/],
        ["owner", "verify", /ops-image .*verify/],
        ["simulate the registration", "register", /ops-image .*register/],
      ] as const
    ).map(
      ([after, step, calls]): Hazard => ({
        id: `"${step}" keeps the release of the reservation when the manifest is another one`,
        ...{ after, step, host: [{ manifest: "other" }], succeeds: true },
        ...{ calls, without: /registry\.test/, files: { "WORK.id": undefined } },
      })
    ),
    ...(
      [
        ["files of the owner", "keys in memory", []],
        ["close the origin", "list the sets", []],
        ["release", "release", []],
        ["register", "stale process file", []],
      ] as const
    ).map(
      ([after, step, host]): Hazard => ({
        id: `"${step}" after "${after}" is refused when the script confirms another release`,
        ...{ after, step, ...refused, prints: "danificada, ou é de outra versão" },
        host: [...host, { manifest: "other", isConfirmed: true }],
      })
    ),
    // A part of the reservation that is not like the rest is damage, and never an earlier guide: every
    // block that goes on stops before it does anything.
    ...(
      [
        ...(
          [
            "with the api of another release",
            "with the hash of another release",
            "cut after the Docker",
            "without its lines",
            "without its manifest",
            "with another manifest",
            "with another Docker",
          ] as const
        ).flatMap((reservation) => [
          [reservation, "close the origin", "list the sets", []] as const,
          [reservation, "current configuration", "new database", []] as const,
        ]),
        ...(
          [
            ["files of the owner", "keys in memory", []],
            ["files of the owner", "close the stack", []],
            [
              "free the new volume",
              "release",
              [{ env: envOf(NEW) }, { file: `restoration/${id}.released` }],
            ],
          ] as const
        ).map(
          ([after, step, host]) => ["with the api of another release", after, step, host] as const
        ),
      ] as const
    ).map(
      ([reservation, after, step, host]): Hazard => ({
        id: `"${step}" after "${after}" does nothing with a reservation ${reservation}`,
        ...{ after, step, host: [...host, { reservation }], ...refused },
        ...{
          prints: reservation === "with another Docker" ? "é outro Docker" : "danificada",
          lacks: "não fixou uma versão",
        },
      })
    ),
    // To give up, the release does not matter, and neither does what the script confirms.
    ...(
      [
        "of an earlier guide",
        "with the api of another release",
        "cut after the Docker",
        "without its lines",
        "without its manifest",
        "with another manifest",
      ] as const
    ).flatMap((reservation): Hazard[] =>
      (
        [
          ["load", "back to the origin", leftWith("1777:database")],
          ["load", "abandon", leftWith("0:database")],
          ["simulate the declared loss", "declare the loss", undefined],
        ] as const
      ).map(([after, step, volumes]) => ({
        id: `"${step}" goes on with a reservation ${reservation}`,
        ...{ after, step, host: [{ reservation }], succeeds: true, volumes },
        without: /sha256sum WORK|(?:api|ops)-image|registry\.test/,
      }))
    ),
    {
      id: "the script that confirms another release does not keep the host",
      ...{ after: "load", step: "back to the origin", succeeds: true, prints: "origem de volta" },
      host: [{ manifest: "other", isConfirmed: true }],
    },
    // What giving up needs is where, whose and when, and any doubt about them stops it before anything.
    ...["back to the origin", "abandon"].flatMap((step): Hazard[] =>
      (
        [
          ["another Docker answers", [{ mark: "other-engine" }], "é outro Docker"],
          ["nobody says which Docker it is", [{ mark: "silent-context" }], "não disse onde atende"],
          ["the release has another Docker", [{ reservation: "with another Docker" }], "é outro"],
          ["the place has another Docker", [{ place: "unix:///x.sock - /x" }], "é outro Docker"],
          ["there is no place", [{ place: "" }], "não diz onde a origem ficava"],
          ["there is no reservation", [{ clear: `../restoration/${id}.id` }], unreadMark],
          ["the place cannot be read", [{ late: "sed", args: "-n 3p", use: 1 }], unreadMark],
          ["its Docker cannot be read", [{ late: "sed", args: "*daemon", use: 1 }], unreadMark],
          ["the origin is another", [{ reserved: "portfolio-other no created" }], "não é a origem"],
          ["the new database is of another", [strangers], "não é desta restauração"],
          ["the switch was recorded", [{ file: `restoration/${id}.released` }], "já foi liberada"],
        ] as const
      ).map(([what, host, prints]) => ({
        id: `"${step}" of a damaged reservation is refused when ${what}`,
        ...{ after: "load", step, ...refused, prints, unitFile: "masked" as const },
        // It reads the permission of the origin before it asks whose the new database is.
        ...(host[0] === strangers ? { without: /^docker (?:\S+ )?(?:stop|rm)|origin sh \d/ } : {}),
        host: [
          ...("reservation" in host[0] ? [] : [{ reservation: "without its manifest" as const }]),
          ...host,
        ],
      }))
    ),
    // Lost since the reservation, and before the release was kept: only the label tells which Docker it is.
    ...(
      [
        [true, [], "restauração abandonada"],
        // Each one of them is enough.
        ...["container", "network", "volume"].map(
          (only) =>
            [
              true,
              ["container", "network", "volume"]
                .filter((kind) => kind !== only)
                .map((kind) => ({ clear: `${kind}/${NEW}` })),
              "restauração abandonada",
            ] as const
        ),
        [
          false,
          ["container", "network", "volume"].map((kind) => ({ clear: `${kind}/${NEW}` })),
          "nada prova em que Docker",
        ],
        [false, [{ late: "docker", args: "ls --quiet", use: "every" }], "nada prova em que Docker"],
      ] as const
    ).map(
      ([succeeds, host, prints], at): Hazard => ({
        id: `a total loss of an earlier guide is abandoned only where its label is (${at + 1})`,
        ...{ after: "load", step: "abandon", succeeds, prints },
        host: [...lostHost, { reservation: "of an earlier guide" }, { place: "-" }, ...host],
        ...(succeeds ? {} : { without: EFFECT }),
      })
    ),
    // Lost since the reservation, only the line of the release says which Docker it is. What is there and
    // is not exactly its address is never taken for it, nor for a line that is missing.
    ...(isFirst
      ? (
          [
            ["is this one", "daemon unix:///run/docker.sock\n", true, "restauração abandonada"],
            ["is a dash", "daemon -\n", false, NOT_THIS],
            ["is empty", "daemon \n", false, NOT_THIS],
            ["has only its name", "daemon\n", false, NOT_THIS],
            ["is cut", "daemon unix:///run/docker\n", false, NOT_THIS],
            ["is a pattern", "daemon unix:///*\n", false, NOT_THIS],
            ["has a space before", " daemon unix:///run/docker.sock\n", false, NOT_THIS],
            ["has a space after", "daemon unix:///run/docker.sock \n", false, NOT_THIS],
            ["is there twice", "daemon unix:///run/docker.sock\n".repeat(2), false, NOT_THIS],
            ["has a dash too", "daemon unix:///run/docker.sock\ndaemon -\n", false, NOT_THIS],
            ["is not there", "", false, "nada prova em que Docker"],
          ] as const
        ).map(
          ([what, daemon, succeeds, prints]): Hazard => ({
            id: `a total loss without its database is ${succeeds ? "" : "not "}abandoned when the Docker of the reservation ${what}`,
            ...{ after: "load", step: "abandon", succeeds, prints },
            host: [...lostHost, { place: "-" }, ...nothingNew, { daemon }],
            ...(succeeds
              ? { files: holders(...earlier) }
              : { without: EFFECT, files: { [CURRENT]: undefined, "KEYS/.mounted": undefined } }),
          })
        )
      : []),
    ...(isFirst
      ? (
          [
            ["another Docker with nothing answers", [{ mark: "other-engine" }], NOT_THIS],
            [
              "another Docker with nothing answers a reservation with a dash",
              [{ mark: "other-engine" }, { daemon: "daemon -\n" }],
              NOT_THIS,
            ],
            [
              "another Docker with nothing answers a reservation without a line",
              [{ mark: "other-engine" }, { daemon: "" }],
              "nada prova em que Docker",
            ],
            [
              "Docker says a dash, like the reservation",
              [{ mark: "engine-says", value: "-" }, { daemon: "daemon -\n" }],
              "não disse onde atende",
            ],
            [
              "Docker says two addresses",
              [{ mark: "engine-says", value: "unix:///run/docker.sock\nunix:///x.sock" }],
              "não disse onde atende",
            ],
          ] as const
        ).map(
          ([what, host, prints]): Hazard => ({
            id: `a total loss without its database is not abandoned when ${what}`,
            ...{ after: "load", step: "abandon", ...refused, prints },
            host: [...lostHost, { place: "-" }, ...nothingNew, ...host],
          })
        )
      : []),
    // Who goes on compares the place too, and not only the line of the release.
    ...(isFirst
      ? (
          [
            ["another Docker", "unix:///x.sock - /x", NOT_THIS],
            ["the beginning of this one", "unix:///run/docker - /x", NOT_THIS],
            ["more than this one", "unix:///run/docker.sock2 - /x", NOT_THIS],
            ["a pattern", "unix:///* - /x", NOT_THIS],
            ["no path", "unix:///run/docker.sock -", "não diz onde a origem ficava"],
          ] as const
        ).map(
          ([what, place, prints]): Hazard => ({
            id: `nothing goes on when the place of the origin has ${what}`,
            ...{ after: "close the origin", step: "list the sets", host: [{ place }] },
            ...{ ...refused, prints },
          })
        )
      : []),
    // A refusal keeps the proof of the check that ended before, and runs nothing.
    ...(isFirst
      ? (
          [
            ["verify", "verify", "verify_restored", "abandon"],
            ["verify", "verify", "verify_restored", "keys"],
            ["release", "external backup", "backup_restored backup", "abandon"],
            ["release", "external backup", "backup_restored backup", "keys"],
            ["erase the keys", "directory of the origin", "after_switch", "abandon"],
            ["files of the owner", "close the stack", "stop_services postgres", "abandon"],
            ["load", "new database", "start_restored", "abandon"],
            ["keys in memory", "keys in memory", "open_keys", "abandon"],
            ["recompose", "simulate the signature", ":", "abandon"],
          ] as const
        ).map(
          ([after, step, command, way]): Hazard => ({
            id: `"${command}" does nothing in a block that was loaded before to go on, and now for "${way}"`,
            ...{ after, step, ...refused, prints: "não conferiu a versão" },
            host:
              command === "verify_restored"
                ? [{ mark: `${proof}.new`, value: "x" }]
                : command === "start_restored"
                  ? [{ clear: `container/${NEW}` }]
                  : [],
            lacks: WENT_ON,
            typed: [
              LOADED,
              `${LOADED}\n${LOADED} ${way}\n${command}${command === ":" ? "" : `\necho "${WENT_ON}"`}`,
            ],
          })
        )
      : []),
    ...(isFirst
      ? (
          [
            ["keys in memory", "script", "claim", "keys", lost, "não foi carregado para reservar"],
            ["keys in memory", "script", "claim", "abandon", [], unreadMark],
            ["abandon", "load", "leave_host", "keys", [], "não escolheu um Docker"],
          ] as const
        ).map(
          ([step, after, command, way, host, prints]): Hazard => ({
            id: `"${command}" does nothing in a block that was loaded for "${way}"`,
            ...{ after, step, host, ...refused, prints },
            typed:
              step === "abandon"
                ? [`${LOADED} abandon`, `${LOADED} ${way}\n${command}`]
                : [LOADED, `${LOADED} ${way}\n${command}`],
          })
        )
      : []),
    // The second time that the script is loaded in a shell fails, and nothing is left of the first one.
    ...(isFirst
      ? (
          [
            ["verify", "verify", "", "não conferiu a versão"],
            ["load", "abandon", " abandon", "não escolheu um Docker"],
          ] as const
        ).map(
          ([after, step, way, prints]): Hazard => ({
            id: `"${step}" does nothing with what an earlier load left`,
            ...{ after, step, host: [], ...refused, prints },
            typed: [
              `${LOADED}${way}`,
              `${LOADED}${way}\n: > "$RUNBOOK_ROOT/state/other-engine"\n${LOADED}${way} || :`,
            ],
          })
        )
      : []),
    // Bash compares with [[ and case as the shell of the operator was told to, and what says which one it
    // is counts letter by letter: with that option, without it, and with other separators.
    ...(isFirst
      ? (
          [
            [
              "a place with other capitals and no other proof",
              ["load", "abandon"],
              [
                ...[...lostHost, { daemon: "" }, ...nothingNew],
                { place: "unix:///run/Docker.sock disk-1 <path>" },
              ],
              NOT_THIS,
            ],
            [
              "an origin with other capitals after the switch",
              ["release", "release"],
              [{ reserved: `${OLD.toUpperCase()} no created` }],
              "não é a origem",
            ],
            [
              "a lost origin with other capitals",
              ["simulate the declared loss", "declare the loss"],
              [{ reserved: `${OLD.toUpperCase()} no created` }],
              "não reservou",
            ],
            [
              "an ID with capitals",
              ["files of the owner", "files of the owner"],
              [{ edit: [`ID=${id} `, "ID=2026-A "] }],
              "confira ID: ",
            ],
            [
              "an origin with capitals in the script",
              ["files of the owner", "files of the owner"],
              [{ edit: [`OLD=${OLD} `, `OLD=${OLD.toUpperCase()} `] }],
              "confira ID, OLD e LOST",
            ],
            [
              "a loss with capitals in the script",
              ["files of the owner", "files of the owner"],
              [{ edit: ["LOST=no ", "LOST=NO "] }],
              "confira ID, OLD e LOST",
            ],
            [
              "a manifest with other capitals",
              ["script", "keys in memory"],
              [{ manifest: "with other capitals", isConfirmed: true }],
              NOT_FINAL,
            ],
          ] as const
        ).flatMap(([what, [after, step], host, prints]): Hazard[] =>
          (["nocasematch", "no option"] as const).map((option) => {
            const load = GIVING_UP.some((one) => one === step) ? `${LOADED} abandon` : LOADED
            return {
              id: `${what} is not the same one with ${option}`,
              ...{ after, step, host, ...refused, prints },
              typed: [load, option === "nocasematch" ? `shopt -s nocasematch\n${load}` : load],
            }
          })
        )
      : []),
    ...(isFirst
      ? (
          [
            ["load", "back to the origin", []],
            ["load", "abandon", []],
            ["free the new volume", "release", [{ env: envOf(NEW) }]],
            ["script", "keys in memory", []],
          ] as const
        ).map(([after, step, host]): Hazard => {
          const load = GIVING_UP.some((one) => one === step) ? `${LOADED} abandon` : LOADED
          return {
            id: `"${step}" goes on, and the shell keeps its nocasematch`,
            ...{ after, step, host, succeeds: true, prints: "still on" },
            typed: [
              load,
              `shopt -s nocasematch\n${load}\nread_release "$CHOSEN" >/dev/null || :\nshopt -q nocasematch\necho "still on"`,
            ],
          }
        })
      : []),
    ...(isFirst
      ? [
          {
            id: "a volume with other capitals is not the one of this restoration",
            ...{ after: "discard", step: "remove the volume of the origin", host: [], ...refused },
            typed: ['remove_volume "$OLD"', 'shopt -s nocasematch\nremove_volume "${OLD^^}"'],
            prints: "não é desta restauração",
          } as const,
          {
            id: "a loss is not taken for granted with other separators, when there is another database",
            ...{ after: "script", step: "keys in memory", ...refused },
            host: [...lost, { volume: other }, { volume: "another" }],
            typed: [LOADED, `IFS=:\n${LOADED}`],
            prints: `LOST=yes, mas o volume ${other} existe`,
          } as const,
          {
            id: "the proof of a loss leaves the separators of the shell as they were",
            ...{ after: "script", step: "keys in memory", host: lost, succeeds: true },
            typed: ["claim\n", 'IFS=:; claim; [ "$IFS" = : ]\n'],
          } as const,
          ...[lossPlanOf(OLD)[1]!, lossPlanOf(OLD)[3]!].map(
            (line, at) =>
              ({
                id: `a loss is shown as it was checked, whatever the separators (${at + 1})`,
                ...{ after: "simulate the declared loss", step: "simulate the declared loss" },
                ...{ host: [], succeeds: true, prints: line },
                typed: [LOADED, `IFS=:\n${LOADED}`],
              }) as const
          ),
          {
            id: "a lost origin without its instant is not declared",
            ...{ after: "simulate the declared loss", step: "declare the loss", ...refused },
            ...{ host: [{ reserved: `${OLD} no ` }], prints: "não reservou" },
          } as const,
          {
            id: "every container of a service stops, whatever the separators",
            ...{ after: "files of the owner", step: "close the stack", succeeds: true },
            host: [{ mark: "two-of-worker" }],
            typed: [
              "stop_services api-a api-b worker",
              'IFS=-; stop_services api-a api-b worker; [ "$IFS" = - ]',
            ],
            calls: /^docker rm id-worker-2$/,
          } as const,
        ]
      : []),
    // Only the two functions that prove what they open may open the stack: a call of its own changes
    // nothing, neither the place of the unit nor its state, whatever the shell has from before.
    ...(isFirst
      ? (
          [
            ["for the keys", `${LOADED} keys`],
            ["to give up", `${LOADED} abandon`],
            ["to go on", LOADED],
            ["and then for the keys", `${LOADED}\n${LOADED} keys`],
            [
              "and then without success",
              `${LOADED}\n: > "$RUNBOOK_ROOT/state/other-engine"\n${LOADED} || :`,
            ],
            ["with a value from before", `export opening=${NEW}\n${LOADED} abandon`],
          ] as const
        ).map(
          ([what, load]): Hazard => ({
            id: `the stack is not opened on the new database by a call of its own, loaded ${what}`,
            ...{ after: "free the new volume", step: "release", ...refused, prints: ONLY_BY },
            host: [{ env: envOf(NEW) }, { file: `restoration/${id}.released` }],
            ...{ typed: [LOADED, `${load}\nopen_stack "$NEW"`], unitFile: "masked" },
          })
        )
      : []),
    ...(isFirst
      ? (
          [
            ["for the keys", `${LOADED} keys`, "$OLD", []],
            ["to give up", `${LOADED} abandon`, "$OLD", []],
            ["to go on", LOADED, "$OLD", []],
            ["without a volume", `${LOADED} abandon`, "", []],
            [
              "after the switch",
              `${LOADED} abandon`,
              "$OLD",
              [{ file: `restoration/${id}.released` }],
            ],
          ] as const
        ).map(
          ([what, load, volume, host]): Hazard => ({
            id: `the stack is not opened on the origin by a call of its own, loaded ${what}`,
            ...{ after: "load", step: "back to the origin", host, ...refused, prints: ONLY_BY },
            ...{ typed: [`${LOADED} abandon`, `${load}\nopen_stack "${volume}"`] },
            unitFile: "masked",
          })
        )
      : []),
    ...(isFirst
      ? (["abandon", "keys"] as const).map(
          (way): Hazard => ({
            id: `a return to the origin that stopped before the stack is finished after the script was loaded for "${way}"`,
            ...{ after: "load", step: "back to the origin", succeeds: true, unitFile: "file" },
            ...{ host: [], prints: "origem de volta", leaves: back },
            // The first time stops right before the stack is opened.
            typed: [
              `${LOADED} abandon`,
              `( ${LOADED} abandon; trap - EXIT; open_stack() { false; }; back_to_origin ) || :\n${LOADED} ${way}\n${LOADED} abandon`,
            ],
          })
        )
      : []),
    // A block of the operator that loads the script to give up, or only for the keys, does not go on.
    ...(
      [
        ["files of the owner", "keys in memory", []],
        ["files of the owner", "close the stack", []],
        ["current configuration", "new database", []],
        ["verify", "free the new volume", []],
        ["free the new volume", "release", [{ env: envOf(NEW) }]],
      ] as const
    ).flatMap(([after, step, host]): Hazard[] =>
      (["abandon", "keys"] as const).map((way) => ({
        id: `"${step}" does nothing when the script was loaded for "${way}"`,
        ...{ after, step, host, ...refused, prints: "não conferiu a versão" },
        typed: [LOADED, `${LOADED} ${way}`] as const,
      }))
    ),
    {
      id: "a block that only closes the keys has no Docker",
      ...{ after: "register", step: "who uses the origin", host: [], ...refused },
      ...{ typed: [LOADED, `${LOADED} keys`], prints: "não escolheu um Docker" },
    },
    {
      id: "the script is not loaded for something else",
      ...{ after: "load", step: "erase the keys", host: [], ...refused },
      ...{ typed: [`${LOADED} keys`, `${LOADED} key`], prints: "com abandon ou com keys" },
    },
    // The secrets leave the memory whatever happened to the rest.
    ...(
      [
        ["the manifest of the reservation", [{ reservation: "without its manifest" }]],
        ["the reservation", [{ clear: `../restoration/${id}.id` }]],
        ["an answer of Docker", [{ mark: "silent-context" }]],
        ["the Docker of the reservation", [{ mark: "other-engine" }]],
        ["the database", ["container", "volume"].map((kind) => ({ clear: `${kind}/${NEW}` }))],
        ["the origin", [{ edit: [`OLD=${OLD} `, "OLD=lost "] }]],
        ["the host", [taken]],
        ["portfolio.env", [{ clear: "../etc/portfolio.env" }]],
      ] as const
    ).map(
      ([what, host]): Hazard => ({
        id: `the keys are erased without ${what}`,
        ...{ after: "load", step: "erase the keys", host, succeeds: true },
        ...{ without: /^docker|^systemctl/, files: { "KEYS/.mounted": null } },
        prints: "segredos fora da memória",
      })
    ),
    {
      id: "the keys are erased from a tmpfs that could go to the swap",
      ...{ after: "load", step: "erase the keys", succeeds: true },
      host: [{ mark: "keys-mounted-from", value: "tmpfs" }],
      files: { "KEYS/.mounted": null },
    },
    // Only what is in memory, and only where the keys are.
    ...["erase the keys", "abandon"].flatMap((step): Hazard[] =>
      (
        [
          ["they are a disk", [{ mark: "keys-mounted-from", value: "ext4" }], "KEYS não é memória"],
          [
            "nobody says what they are",
            [{ late: "findmnt", args: "-n -o FSTYPE -T", use: 1 }],
            "não deu para conferir a montagem de KEYS",
          ],
          [
            "two mounts answer",
            [{ mark: "keys-mounted-from", value: "ramfs\next4" }],
            "não é memória",
          ],
        ] as const
      ).map(([what, host, prints]) => ({
        id: `"${step}" unmounts nothing when ${what}`,
        ...{ after: "load", step, host, succeeds: false, prints },
        ...{ lacks: "fora da memória", without: /^umount/, files: { "KEYS/.mounted": undefined } },
      }))
    ),
    {
      id: "keys behind a link are not unmounted",
      ...{ after: "load", step: "erase the keys", ...refused, prints: "KEYS é um link" },
      host: [{ link: `keys-${id}` }],
    },
    // The name of the context is not the Docker: what counts is where it answers, once for each block.
    ...(
      [
        ["close the origin", "list the sets", []],
        ["files of the owner", "keys in memory", []],
        ["simulate the load", "load", []],
        ["load", "abandon", []],
        [
          "free the new volume",
          "release",
          [{ env: envOf(NEW) }, { file: `restoration/${id}.released` }],
        ],
        ["declare the loss", "declare the loss", []],
      ] as const
    ).flatMap(([after, step, host]): Hazard[] =>
      (
        [
          ["another Docker answers", "other-engine", "é outro Docker, e não o da reserva"],
          ["nobody says which Docker it is", "silent-context", "não disse onde atende"],
        ] as const
      ).map(([what, mark, prints]) => ({
        id: `"${step}" after "${after}" does nothing when ${what}`,
        ...{ after, step, host: [...host, { mark }], ...refused, prints },
      }))
    ),
    {
      id: "a context that points to another Docker in the middle of a block changes nothing",
      ...{ after: "simulate the load", step: "load", host: [], succeeds: true },
      typed: ["stage load", ': > "$RUNBOOK_ROOT/state/other-engine"; stage load'],
      ...{ calls: /ops-image .*load --confirm/, without: /unix:/ },
    },
    {
      id: "the same Docker goes on under another name",
      ...{ after: "close the origin", step: "list the sets", succeeds: true },
      ...{ host: [{ edit: ["CTX=default", "CTX=other"] }], calls: /ops-image/ },
    },
    {
      id: "a declared loss of an earlier guide is not told on another Docker",
      ...{ after: "simulate the declared loss", step: "simulate the declared loss", ...refused },
      host: [{ reservation: "of an earlier guide" }, { mark: "other-engine" }],
      prints: "é outro Docker, e não o da reserva, unix:///run/docker.sock",
    },
    {
      id: "no job runs without a reservation",
      ...{ after: "close the origin", step: "list the sets", ...refused },
      ...{
        host: [{ clear: `../restoration/${id}.id` }],
        prints: `não há reserva de ${id}`,
      },
    },
    {
      id: "nothing runs when reading what the reservation chose fails after the right answer",
      ...{ after: "close the origin", step: "list the sets", ...refused },
      ...{ host: [{ late: "tail", args: `${id}.id`, use: 1 }], prints: `não deu para ler WORK.id` },
    },
    {
      id: "nothing is reserved in a total loss without knowing which Docker it is",
      ...{ after: "script", step: "keys in memory", ...refused },
      ...{ host: [...lost, { mark: "silent-context" }], prints: "não disse onde atende" },
    },
    // Whoever began before the release was kept can only give up, and only before the switch.
    ...(
      [
        ["files of the owner", "keys in memory", []],
        ["files of the owner", "close the stack", []],
        ["final export", "close the origin", []],
        ["current configuration", "new database", []],
        ["load", "drop a partial load", []],
        ["close the origin", "list the sets", []],
        ["simulate the load", "load", []],
        ["verify", "free the new volume", []],
        ["free the new volume", "release", [{ env: envOf(NEW) }]],
        ["release", "release", []],
        ["simulate the registration", "register", []],
        ["register", "stale process file", []],
      ] as const
    ).map(
      ([after, step, host]): Hazard => ({
        id: `"${step}" after "${after}" is refused for a reservation of an earlier guide`,
        ...{ after, step, host: [...host, { reservation: "of an earlier guide" }] },
        ...{ succeeds: false, prints: "não fixou uma versão" },
        without: EFFECT,
        files: { "WORK.id": undefined, "WORK.released": undefined },
      })
    ),
    {
      id: "after the switch, a reservation of an earlier guide keeps the new database and its instant",
      ...{ after: "free the new volume", step: "release", ...refused, unitFile: "masked" },
      host: [
        ...[{ env: envOf(NEW) }, { file: `restoration/${id}.released` }],
        { reservation: "of an earlier guide" },
      ],
      prints: "não fixou uma versão",
    },
    ...["simulate the load", "load"].map(
      (step): Hazard => ({
        id: `"${step}" is refused when a file of the operator names another hash of the migrations`,
        ...{ after: "simulate the load", step, succeeds: false, without: /restore-backup/ },
        host: [
          {
            mark: `../keys-${id}/restore.env`,
            value: `PORTFOLIO_EXPECTED_MIGRATIONS_HASH=${"0".repeat(32)}`,
          },
        ],
        prints: "tire PORTFOLIO_EXPECTED_MIGRATIONS_HASH de KEYS/restore.env",
      })
    ),
    {
      id: "the loss is not simulated when reading the reservation fails after the right answer",
      ...{ after: "close the origin", step: "simulate the declared loss", ...refused },
      host: [
        ...[{ clear: `volume/${OLD}` }, { clear: `volumes/${OLD}` }],
        ...[{ edit: ["LOST=no", "LOST=yes"] as const }, { late: "sed", args: "-n 2p", use: 2 }],
      ],
      ...{ prints: "sed: failed after its answer", lacks: "nada mudou" },
    },
    // The same tools in the place of the real ones, without a failure: what refuses is the failure.
    ...(
      [
        ["simulate the load", "load", [], "systemctl", "show -p LoadState"],
        ["simulate the load", "load", [], "findmnt", "FSTYPE,OPTIONS"],
        ["final export", "close the origin", [], "docker", "/origin sh 0"],
        ["load", "back to the origin", [], "docker", "/origin sh 1777"],
        ["free the new volume", "release", [{ env: envOf(NEW) }], "docker", "health=healthy"],
        ["release", "release", [], "docker", "health=healthy"],
        ["release", "external backup", [], "docker", "health=healthy"],
      ] as const
    ).map(
      ([after, step, host, late, args], at): Hazard => ({
        id: `"${step}" goes on after "${after}" when ${at === 0 ? "systemd" : at === 1 ? "the mount" : "Docker"} answers and ends well`,
        ...{ after, step, host: [...host, { late, args, use: 99 }], succeeds: true },
      })
    ),
    ...(
      [
        ["verify", "free the new volume", []],
        ["free the new volume", "release", [{ env: envOf(NEW) }]],
        [
          "free the new volume",
          "release",
          [
            ...[{ env: envOf(NEW) }, { file: `restoration/${id}.released` }],
            ...[{ clear: `volume/${OLD}` }, { clear: `volumes/${OLD}` }],
          ],
        ],
      ] as const
    ).map(
      ([after, step, host]): Hazard => ({
        id: `"${step}" goes on when every reading ends well${host.length > 1 ? ", without the origin after the switch" : ""}`,
        ...{ after, step, succeeds: true },
        host: [
          ...host,
          { late: "cat", args: ".verified", use: 99 },
          { late: "sed", args: "-n 2p", use: 99 },
          { late: "docker", args: ofNew, use: 99 },
        ],
        ...(host.length > 1 ? { without: new RegExp(`${OLD}|^date`) } : {}),
      })
    ),
    // Whatever runs next may change what was checked, also when it is refused after it began.
    ...(
      [
        ["migrate and simulate the merge", false],
        ["simulate the load", false],
        ["load", false],
        ["merge", false],
        ["owner", true],
        ["recompose", true],
        ["download again", true],
        ["set a batch aside", true],
        ["new database", true],
        ["drop a partial load", true],
        ["abandon", true],
      ] as const
    ).map(
      ([step, succeeds]): Hazard => ({
        id: `"${step}" after the check takes its proof away`,
        ...{ after: "verify", step, host: [], succeeds, files: { [VERIFIED]: null } },
      })
    ),
    ...(
      [
        ["is refused", [{ clear: `volume/${NEW}/merged` }], "run merge first"],
        ["could not be audited", [{ mark: "unaudited" }], "restoration failed"],
        ["does not begin", [{ mark: "container/other", value: OLD }], "ainda usa a origem"],
        [
          "does not know its volume",
          [{ mark: `volume/${NEW}/created` }],
          `não disse quando criou ${NEW}`,
        ],
        ["ends on another volume", [{ mark: "swaps-volume" }], `${NEW} mudou durante o verify`],
      ] as const
    ).map(
      ([what, host, prints]): Hazard => ({
        id: `a second check that ${what} leaves no proof, not even the first one`,
        ...{ after: "verify", step: "verify", host, succeeds: false, prints },
        files: { [VERIFIED]: null, [`${VERIFIED}.new`]: undefined },
      })
    ),
    {
      id: "a check can be repeated",
      ...{ after: "verify", step: "verify", host: [], succeeds: true },
      files: { [VERIFIED]: undefined },
    },
    {
      id: "a check that stopped before its end does not get in the way of the next one",
      ...{ after: "owner", step: "verify", succeeds: true },
      host: [{ mark: `${proof}.new`, value: "x" }],
      files: { [VERIFIED]: "600", [`${VERIFIED}.new`]: null },
    },
    {
      id: "a volume that was freed with a stale proof gets its database back, to be checked again",
      ...{ after: "free the new volume", step: "new database", succeeds: true },
      host: [{ mark: proof, value: "of another volume" }],
      ...{ without: /volume create/, files: { [VERIFIED]: null } },
    },
    {
      id: "a volume that lost its proof waits until the active volume is the origin again",
      ...{ after: "free the new volume", step: "new database", ...refused },
      ...{
        host: [{ env: envOf(NEW) }, { clear: proof }],
        prints: "desfaça antes o que o passo 8 mudou nele",
      },
    },
    {
      id: "nothing runs on the new database while the proof cannot be taken away",
      ...{ after: "owner", step: "owner", succeeds: false, without: /bootstrap-owner/ },
      host: [{ file: `restoration/${id}.verified/other` }],
    },
    // --- after the merge, the only way is forward
    ...["simulate the load", "load", "migrate and simulate the merge", "merge"].flatMap((step) =>
      ["merge", "owner"].map(
        (after): Hazard => ({
          id: `"${step}" is not repeated after "${after}"`,
          ...{
            after,
            step,
            host: [],
            succeeds: false,
            prints: "run bootstrap-owner and then verify",
          },
        })
      )
    ),
    {
      id: "the owner can be created again before the last check",
      ...{ after: "owner", step: "owner", host: [], succeeds: true },
    },
    // The process died after the commit and before its own record, and the owner was created.
    ...["migrate and simulate the merge", "merge"].map(
      (step): Hazard => ({
        id: `"${step}" is repeated when the merge was not recorded`,
        ...{ after: "owner", step, host: [{ clear: `volume/${NEW}/merged` }], succeeds: true },
      })
    ),
    {
      id: "the last check does not accept a merge that was not recorded",
      ...{
        after: "owner",
        step: "verify",
        host: [{ clear: `volume/${NEW}/merged` }],
        succeeds: false,
      },
      prints: "run merge first",
    },
    // --- what cannot be examined is not absent
    ...(
      [
        ["script", "keys in memory", `restoration/${id}.id`, []],
        ["script", "keys in memory", `origins/.seal-${OLD}`, []],
        ["script", "keys in memory", `restoration/${id}`, []],
        ["script", "keys in memory", `restoration/${id}.released`, []],
        ["files of the owner", "close the stack", `${UNIT}.closed`, []],
        ["files of the owner", "close the stack", `restoration/${id}.released`, []],
        ["load", "back to the origin", `restoration/${id}.released`, []],
        ["load", "abandon", `restoration/${id}.released`, []],
        ["free the new volume", "release", `restoration/${id}.released`, [{ env: envOf(NEW) }]],
        [
          "files of the owner",
          "close the origin",
          `${UNIT}.closed`,
          [{ move: [UNIT, "units/other"] }, { mark: "unit", value: "not-found" }],
        ],
      ] as const
    ).map(
      ([after, step, path, host]): Hazard => ({
        id: `"${step}" stops when ${path} cannot be examined`,
        ...{ after, step, succeeds: false, prints: "não deu para conferir" },
        host: [...host, { mark: "blind", value: path }],
        // Closing the origin may stop its containers first: they never come back by themselves.
        ...(step === "close the origin" ? { lacks: CLOSED } : { without: EFFECT }),
      })
    ),
    {
      id: "keys that cannot be examined are not forgotten",
      ...{ after: "load", step: "abandon", succeeds: false, prints: "não deu para conferir" },
      ...{ host: [{ mark: "blind", value: `keys-${id}` }], lacks: "restauração abandonada" },
    },
    ...["keys in memory", "close the stack", "back to the origin"].map(
      (step): Hazard => ({
        id: `"${step}" stops when portfolio.env cannot be read`,
        after:
          { "keys in memory": "script", "close the stack": "files of the owner" }[step] ?? "load",
        ...{ step, ...refused, prints: "não deu para ler" },
        host: [{ clear: "../etc/portfolio.env" }, { file: "etc/portfolio.env/other" }],
      })
    ),
    // --- resuming
    {
      id: "a creation that stopped after the volume is completed",
      ...{ after: "new database", step: "new database", succeeds: true },
      ...{ host: [{ clear: `container/${NEW}` }], without: /(?:volume|network) create/ },
    },
    {
      id: "a creation that stopped after the container starts it again",
      ...{ after: "new database", step: "new database", host: [], succeeds: true },
      without: /(?:volume|network) create|--name/,
    },
    {
      id: "a database that does not answer stops the block",
      ...{ after: "new database", step: "new database", succeeds: false },
      ...{
        host: [{ clear: `container/${NEW}` }, { mark: "never-ready" }],
        prints: "não ficou pronto",
        calls: /^docker logs --tail 20 portfolio-restored-/,
        without: /provision-roles/,
      },
    },
    {
      id: "a partial creation is dropped",
      ...{ after: "new database", step: "drop a partial load", succeeds: true },
      host: [{ clear: `container/${NEW}` }, { clear: `network/${NEW}` }],
      prints: `container ${NEW} não existe`,
    },
    {
      id: "the first step can be repeated, and does not mount over the secrets",
      ...{ after: "close the origin", step: "keys in memory", host: [], succeeds: true },
      without: /^mount /,
    },
    {
      id: "a host without portfolio.env has the default volume",
      ...{ after: "script", step: "keys in memory", host: [{ clear: "../etc/portfolio.env" }] },
      succeeds: isFirst,
    },
    {
      id: "a commented line alone does not name the active volume",
      ...{ after: "script", step: "keys in memory", succeeds: isFirst },
      host: [{ env: `# ${envOf(other)}` }],
    },
    {
      id: "what was abandoned can be abandoned again",
      ...{ after: "abandon", step: "abandon", host: [], succeeds: true },
      prints: "restauração abandonada",
    },
    {
      id: "the first step can be repeated after a reboot",
      ...{ after: "close the origin", step: "keys in memory", succeeds: true },
      host: [{ clear: `../keys-${id}` }],
    },
    // --- what the first sweep of the CI with twelve parts found that nothing told
    ...(isFirst
      ? ([
          // Whoever goes on without them makes the directories of a restoration that reserved nothing.
          ["the secret of the reservation", "cat", "/proc/sys/kernel/random/uuid"],
          ["who has the name of the container", "docker", "container ls --quiet --filter name=^"],
          ["who has the name of the volume", "docker", "volume ls --quiet --filter name=^"],
        ] as const)
      : []
    ).map(
      ([what, late, args]): Hazard => ({
        id: `nothing is reserved nor made when reading ${what} fails after the right answer`,
        ...{ after: "script", step: "keys in memory", ...refused, prints: afterAnswer(late) },
        host: [{ late, args, use: 1 }],
      })
    ),
    ...(isFirst
      ? [
          {
            id: "a job tells which file it could not search for the hash of the migrations",
            ...{ after: "simulate the load", step: "load", succeeds: false },
            host: [
              {
                mark: `../keys-${id}/restore.env`,
                value: `PORTFOLIO_EXPECTED_MIGRATIONS_HASH=${"0".repeat(32)}`,
              },
              // What grep did not find is 1, so only another status is a failure.
              { late: "grep", args: "^PORTFOLIO_EXPECTED_MIGRATIONS_HASH=", use: 1, status: 2 },
            ],
            ...{ prints: "não deu para ler KEYS/restore.env", without: /restore-backup/ },
          } satisfies Hazard,
        ]
      : []),
    ...(isFirst
      ? [
          {
            // For who compares the Docker, a tab is the disk. For who reads the place, it is nothing, and the
            // path would be the disk: without this refusal, a loss would be shown that nobody checked.
            id: "a loss is not shown when a tab is in the place of the disk of the origin",
            ...{ after: "close the origin", step: "simulate the declared loss", ...refused },
            host: [
              ...[{ clear: `volume/${OLD}` }, { clear: `volumes/${OLD}` }],
              { edit: ["LOST=no", "LOST=yes"] as const },
              { place: "unix:///run/docker.sock \t <path>" },
            ],
            ...{ prints: "WORK.id não diz onde a origem ficava", lacks: "nada mudou" },
          } satisfies Hazard,
        ]
      : []),
    // --- a start that was not confirmed. The other answers of the guard are in runbook.test.ts, out of
    // the sweep: nothing in the script tells one from another.
    ...(isFirst
      ? ([
          ["files of the owner", "close the stack", [], "file"],
          ["free the new volume", "release", [{ env: envOf(NEW) }], "masked"],
          ["register", "release", [], "file"],
          ["load", "back to the origin", [], "masked"],
        ] as const)
      : []
    ).map(
      ([after, step, host, unitFile]): Hazard => ({
        id: `"${step}" after "${after}" changes nothing while a start waits for the operator`,
        ...{ after, step, ...refused, unitFile, prints: "a última partida do stack" },
        host: [...host, { mark: "start-status", value: "76" }],
      })
    ),
    // --- closing the stack and the origin
    {
      id: "the crash before the mask is completed by the same step",
      ...{ after: "files of the owner", step: "close the stack", host: CRASHED, succeeds: true },
      leaves: { unit: "masked" },
    },
    {
      id: "closing twice changes nothing",
      ...{ after: "close the stack", step: "close the stack", host: [], succeeds: true },
      ...{ without: /systemctl mask/, leaves: { unit: "masked" } },
    },
    {
      id: "a host without the stack has nothing to close",
      ...{ after: "files of the owner", step: "close the stack", succeeds: true },
      host: [{ move: [UNIT, "units/other"] }, { mark: "unit", value: "not-found" }],
      ...{ without: /systemctl mask/, leaves: { unit: "not-found" } },
    },
    {
      id: "a unit installed again does not replace the one that was closed",
      ...{ after: "files of the owner", step: "close the stack", ...refused },
      ...{ host: [{ file: `${UNIT}.closed` }], prints: "guarde só a unidade certa" },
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
      id: "the origin is not said to be protected before the check",
      ...{ after: "load", step: "origin still closed", succeeds: false, lacks: CLOSED },
      ...{ host: [{ mark: "container/other", value: OLD }], prints: "ainda usa a origem" },
    },
    {
      id: "a database on another volume is not closed when Docker does not answer",
      ...{ after: "final export", step: "close the origin", ...refused },
      host: [
        ...[{ volume: other }, { mark: "service-postgres", value: other }],
        // The second question: which container is the database.
        failsAt("close the origin", 2),
      ],
    },
    {
      id: "a loss is not taken for granted when Docker does not answer",
      ...{ after: "files of the owner", step: "close the stack", ...refused },
      host: [...lostHost, failsAt("close the stack", 1)],
    },
    {
      id: "a container on the origin stops every stage",
      ...{ after: "new database", step: "load", succeeds: false },
      host: [{ mark: "container/other", value: OLD }],
      ...{ prints: "ainda usa a origem", without: /restore-backup/ },
    },
    {
      id: "a unit that lost its mask stops every stage",
      ...{ after: "new database", step: "load", ...refused },
      host: [{ clear: `../${UNIT}` }, { mark: "unit", value: "not-found" }],
      prints: "fora do lugar sem máscara",
    },
    {
      id: "an origin that PostgreSQL can read stops every stage",
      ...{ after: "new database", step: "load", succeeds: false },
      host: [{ mark: `volume/${OLD}/mode`, value: "1777" }],
      ...{ prints: "ainda consegue ler", without: /restore-backup/ },
    },
    {
      id: "an origin that keeps its mode is not protected",
      ...{ after: "final export", step: "close the origin", succeeds: false },
      ...{ host: [{ mark: "stuck-mode" }], lacks: CLOSED },
      prints: `a permissão de ${OLD} não mudou`,
    },
    {
      id: "closing the origin again keeps the mode that it had",
      ...{ after: "close the origin", step: "close the origin", host: [], succeeds: true },
      ...{ prints: CLOSED, without: /stat -c %a \/origin sh 0/ },
    },
    {
      id: "an origin closed by someone else is not taken as closed by this restoration",
      ...{ after: "final export", step: "close the origin", succeeds: false },
      host: [{ mark: `volume/${OLD}/mode`, value: "0" }],
      ...{ prints: "não há prova", lacks: CLOSED },
    },
    ...(
      [
        ["close the origin", "close the origin"],
        ["load", "back to the origin"],
        ["register", "simulate the discard"],
        ["register", "discard"],
        ["discard", "remove the volume of the origin"],
      ] as const
    ).map(
      ([after, step]): Hazard => ({
        id: `"${step}" is refused on an origin that another restoration closed`,
        ...{ after, step, succeeds: false, prints: "não há prova de que esta restauração fechou" },
        host: [
          { mark: `../origins/.seal-${OLD}`, value: "1777 00000000-0000-4000-8000-000000000000" },
        ],
        without: /^systemctl (?!show)|isolated-origin|volume rm|chmod.* sh \d/,
      })
    ),
    {
      id: "a reservation without its secret proves nothing",
      ...{ after: "new database", step: "new database", ...refused, prints: "não deu para ler" },
      host: [
        ...lostHost,
        {
          mark: `../restoration/${id}.id`,
          value: `\n${OLD} yes lost\n-\n${boundLines().trimEnd()}`,
        },
      ],
    },
    {
      id: "a new volume that is not there is not free",
      ...{ after: "verify", step: "free the new volume", ...refused, prints: "não há volume" },
      host: [{ clear: `volume/${NEW}` }],
    },
    {
      id: "an origin closed by another restoration is not reserved",
      ...{ after: "script", step: "keys in memory", ...refused },
      host: [{ file: `origins/.seal-${OLD}` }],
      prints: "foi fechado por outra restauração",
    },
    {
      id: "keys on a disk stop every job",
      ...{ after: "close the origin", step: "current configuration", succeeds: false },
      ...{
        host: [{ mark: "keys-on-disk" }],
        prints: "pode ir para o disco",
        without: /docker run/,
      },
    },
    // --- back to the origin
    {
      id: "the origin comes back after a crash before the mask",
      ...{ after: "files of the owner", step: "back to the origin", host: CRASHED, succeeds: true },
      ...{ prints: "origem de volta", leaves: back },
    },
    {
      id: "the origin does not come back while the new database is still there",
      ...{ after: "load", step: "back to the origin", succeeds: false },
      ...{ host: [{ mark: "stuck-volume" }], lacks: "origem de volta" },
      without: /stat -c %a \/origin sh \d|systemctl/,
    },
    {
      id: "the rest is erased after the origin came back",
      ...{ after: "back to the origin", step: "abandon", host: [], succeeds: true },
      prints: "restauração abandonada",
    },
    {
      id: "a crash after the origin was opened does not leave its seal behind",
      ...{ after: "load", step: "back to the origin", succeeds: true, prints: "origem de volta" },
      host: [{ mark: `volume/${OLD}/mode`, value: "1777" }],
      files: { [`ORIGINS/.seal-${OLD}`]: null },
    },
    {
      id: "coming back twice is harmless",
      ...{ after: "back to the origin", step: "back to the origin", host: [], succeeds: true },
      ...{ prints: "origem de volta", without: /stat -c %a \/origin sh 1777/, leaves: back },
    },
    {
      id: "the origin comes back after portfolio.env was changed and changed back",
      ...{ after: "free the new volume", step: "back to the origin", host: [], succeeds: true },
      ...{ prints: "origem de volta", leaves: back },
    },
    // From the first start on, the API may erase a message that the origin still has.
    ...["start-fails", "unhealthy-postgres", "unhealthy-api-a", "unhealthy-rum-b"].map(
      (mark): Hazard => ({
        id: `a release with ${mark} is already the switch`,
        ...{ after: "free the new volume", step: "release", succeeds: false },
        host: [{ env: envOf(NEW) }, { mark }],
        ...{ lacks: "stack no ar", files: { "WORK.released": "600" } },
      })
    ),
    {
      id: "a volume that something else still mounts is not released",
      ...{ after: "verify", step: "release", succeeds: false, prints: "ainda usa" },
      host: [{ env: envOf(NEW) }],
      ...{ without: /systemctl/, files: { "WORK.released": undefined } },
    },
    {
      id: "a crash before the unit is enabled again is completed",
      ...{ after: "back to the origin", step: "back to the origin", succeeds: true },
      ...{ host: [{ clear: "enabled" }], prints: "origem de volta", leaves: back },
    },
    {
      id: "the origin is not opened without the proof of who closed it",
      ...{ after: "load", step: "back to the origin", succeeds: false },
      host: [{ clear: `../origins/.seal-${OLD}` }],
      ...{ prints: "não há prova", lacks: "origem de volta" },
      without: /stat -c %a \/origin sh \d|systemctl/,
    },
    {
      id: "the origin is not back when its mode does not change",
      ...{ after: "load", step: "back to the origin", succeeds: false },
      ...{ host: [{ mark: "stuck-mode" }], lacks: "origem de volta", without: /systemctl/ },
      prints: `a permissão de ${OLD} não voltou`,
    },
    {
      id: "the origin stays closed when the stack does not use it",
      ...{ after: "load", step: "back to the origin", succeeds: false },
      ...(isFirst ? { host: [{ mark: "other-config" }] } : { host: [{ mark: "ignores-volume" }] }),
      ...{ prints: DIVERGES, without: /stat -c %a \/origin|systemctl/ },
    },
    {
      id: "the origin is not back when the unit fails",
      ...{ after: "load", step: "back to the origin", succeeds: false },
      ...{ host: [{ mark: "start-fails" }], lacks: "origem de volta" },
    },
    ...["postgres", "api-a", "api-b", "worker", "web-a", "web-b", "rum-a", "rum-b"].map(
      (name): Hazard => ({
        id: `the origin is not back while ${name} is not healthy`,
        ...{ after: "load", step: "back to the origin", succeeds: false },
        host: [{ mark: `unhealthy-${name}` }],
        ...{ prints: "saudável", lacks: "origem de volta" },
      })
    ),
    {
      id: "the origin is not back on a host without the unit",
      ...{ after: "load", step: "back to the origin", succeeds: false },
      host: [{ move: [`${UNIT}.closed`, "units/other"] }],
      ...{ prints: "não está instalado", lacks: "origem de volta", without: /systemctl unmask/ },
    },
    // --- after the switch, nothing goes back
    ...[
      ...["keys in memory", "close the stack", "final export", "close the origin", "new database"],
      ...["load", "free the new volume", "back to the origin", "abandon", "drop a partial load"],
    ].flatMap((step): Hazard[] =>
      [NEW, OLD].map((volume) => ({
        id: `after the release, "${step}" changes nothing with ${volume === OLD ? "the origin" : "the new volume"} in portfolio.env`,
        ...{ after: "register", step, host: [{ env: envOf(volume) }], ...refused },
      }))
    ),
    {
      id: "a release can be repeated and keeps its instant",
      ...{ after: "register", step: "release", host: [], succeeds: true },
      prints: "stack no ar",
    },
    {
      id: "a release is not repeated over another volume",
      ...{ after: "register", step: "release", host: [{ env: envOf(OLD) }], ...refused },
      prints: "o Compose não usa o volume",
    },
    {
      id: "the stack is not released on the volume of the origin",
      ...{ after: "free the new volume", step: "release", succeeds: false },
      host: [{ env: envOf(NEW) }, { mark: "ignores-volume" }],
      ...{ prints: DIVERGES, lacks: "stack no ar", without: /systemctl/ },
      ...{ leaves: { unit: "masked" }, files: { "WORK.released": undefined } },
    },
    {
      id: "the stack is not released before portfolio.env changes",
      ...{ after: "free the new volume", step: "release", host: [], succeeds: false },
      ...{ prints: "o Compose não usa o volume", lacks: "stack no ar", without: /systemctl/ },
    },
    {
      id: "a volume that something still mounts is not free",
      ...{ after: "verify", step: "free the new volume", succeeds: false },
      ...{ host: [{ mark: "container/other", value: NEW }], lacks: "volume livre" },
    },
    {
      id: "abandoning works after the container was already removed",
      ...{ after: "free the new volume", step: "abandon", host: [], succeeds: true },
      prints: "restauração abandonada",
    },
    ...["stuck-volume", "stuck-keys"].map(
      (mark): Hazard => ({
        id: `the restoration is not abandoned with a ${mark}`,
        ...{ after: "load", step: "abandon", host: [{ mark }], succeeds: false },
        lacks: "restauração abandonada",
      })
    ),
    {
      id: "keys that were on a disk are not forgotten",
      ...{ after: "load", step: "abandon", succeeds: false },
      host: [{ clear: `../keys-${id}/.mounted` }],
      lacks: "restauração abandonada",
    },
    // --- the origin after the switch
    ...[
      ...["directory of the origin", "register", "simulate the discard", "discard", "recover"],
      ...["remove the volume of the origin", "stale process file", "identity of the origin"],
    ].flatMap((step): Hazard[] => [
      {
        id: `"${step}" is refused before the release`,
        ...{ after: "verify", step, host: [], ...refused },
        // Until then the origin is the active volume, which the removal finds first.
        prints: step.startsWith("remove") ? "é o volume ativo" : "ainda não foi liberada",
      },
      {
        id: `"${step}" is refused when the origin is the active volume`,
        ...{ after: "register", step, ...refused, prints: `${OLD} é o volume ativo` },
        // With the database of the stack on it.
        host: [{ env: envOf(OLD) }, { mark: "service-postgres", value: OLD }],
      },
      {
        id: `"${step}" is refused with a database on the new volume that nobody released`,
        ...{ after: "verify", step, ...refused, prints: "ainda não foi liberada" },
        host: [{ env: envOf(NEW) }, { mark: "service-postgres", value: NEW }],
      },
      {
        id: `"${step}" is refused without the proof of who closed the origin`,
        ...{ after: "register", step, ...refused, prints: "não há prova" },
        host: [{ clear: `../origins/.seal-${OLD}` }],
      },
      {
        id: `"${step}" is refused on a volume created again with that name`,
        ...{ after: "register", step, ...refused, prints: "não é a origem que a restauração" },
        host: [{ clear: `volume/${OLD}` }, { volume: OLD, mode: "0" }],
      },
      {
        id: `"${step}" is refused while the active database is not there`,
        ...{ after: "register", step, ...refused, prints: "não há contêiner do banco ativo" },
        host: [{ clear: "service-postgres" }],
      },
    ]),
    {
      id: "the volume of the origin is not removed before its discard",
      ...{ after: "register", step: "remove the volume of the origin", succeeds: false },
      ...{ host: [], prints: "sobrou na origem: /origin/18/docker", without: /volume rm/ },
    },
    ...["other", ".portfolio-database.lock.old", "18/other"].map(
      (path): Hazard => ({
        id: `the volume is not removed while it has ${path}`,
        ...{ after: "discard", step: "remove the volume of the origin", succeeds: false },
        host: [{ mark: `volume/${OLD}/data/${path}` }],
        ...{ prints: `sobrou na origem: /origin/${path}`, lacks: "removido", without: /volume rm/ },
      })
    ),
    {
      id: "the volume is not said to be removed when the active one is not known",
      ...{ after: "discard", step: "remove the volume of the origin", ...refused },
      ...{ host: [{ env: `PORTFOLIO_POSTGRES_VOLUME="${NEW}"\n` }], lacks: "removido" },
    },
    {
      id: "the volume is not removed while the state does not say that the origin was discarded",
      ...{ after: "discard", step: "remove the volume of the origin", succeeds: false },
      ...{ host: [{ mark: "status-fails" }], lacks: "removido", without: /volume rm/ },
    },
    // An empty tree, a state and an audit: each one alone proves nothing.
    ...(
      [
        [
          "the origin is empty and still waits",
          "register",
          [{ clear: `volume/${OLD}/data/18/docker` }],
          "origin was not discarded",
        ],
        [
          "the audit was written and the state was not",
          "discard",
          [{ mark: `origin-origin-${id}`, value: "isolated" }],
          "origin was not discarded",
        ],
        [
          "the audit has no entry of the discard",
          "discard",
          [{ clear: `audited-origin-${id}` }],
          "is not proved by its audit",
        ],
        ["the answer is empty", "discard", [{ mark: "status-says" }], "nada prova o descarte"],
        [
          "the answer is right and the job fails",
          "discard",
          [
            { mark: "status-says", value: `discard proved: origin-${id}` },
            { mark: "status-fails" },
          ],
          `discard proved: origin-${id}`,
        ],
        ...[
          `origin: id=origin-${id} path="/origin/discard proved: origin-${id}"`,
          `discard proved: origin-${id}0`,
          "discard proved: origin-other",
          `origin discarded at 2026-12-20T10:00:00.000Z`,
        ].map(
          (value) =>
            [
              `it only says ${value}`,
              "discard",
              [{ mark: "status-says", value }],
              "nada prova o descarte",
            ] as const
        ),
      ] as const
    ).map(
      ([what, after, host, prints]): Hazard => ({
        id: `the volume of the origin and its seal stay when ${what}`,
        ...{ after, step: "remove the volume of the origin", succeeds: false, host, prints },
        ...{ lacks: "removido", without: /volume rm/ },
        files: { [`ORIGINS/.seal-${OLD}`]: undefined },
      })
    ),
  ]
  if (isFirst) return hazards
  // The script of the first restoration, still in the home of the operator.
  const first = FIRST_CYCLE
  const stale = [{ script: first }] as const
  const both: Volumes = { [first.old]: "0:database", [OLD]: "1777:database" }
  return [
    ...hazards,
    ...[
      ...["keys in memory", "close the stack", "final export", "close the origin", "new database"],
      ...["load", "free the new volume", "back to the origin", "abandon", "drop a partial load"],
    ].flatMap((step): Hazard[] =>
      [OLD, first.old].map((volume) => ({
        id: `with the values of the first restoration, "${step}" changes nothing with ${volume} active`,
        ...{ after: "script", step, host: [...stale, { env: envOf(volume) }], ...refused },
        volumes: both,
      }))
    ),
    ...["keys in memory", "close the stack", "new database", "abandon"].flatMap(
      (step): Hazard[] => [
        {
          id: `with a new ID and the old origin, "${step}" changes nothing`,
          ...{ after: "script", step, ...refused, volumes: both },
          host: [{ edit: [`OLD=${OLD} `, `OLD=${first.old} `] }],
        },
        {
          id: `with the old ID and the right origin, "${step}" changes nothing`,
          ...{ after: "script", step, ...refused, volumes: both },
          ...{
            host: [{ edit: [`ID=${id} `, `ID=${first.id} `] }],
            prints: "confira ID, OLD e LOST",
          },
        },
      ]
    ),
    {
      id: "the origin of the first restoration is not reserved, even as the active volume",
      ...{ after: "script", step: "keys in memory", ...refused, volumes: both },
      host: [{ edit: [`OLD=${OLD} `, `OLD=${first.old} `] }, { env: envOf(first.old) }],
      prints: "foi fechado por outra restauração",
    },
    // The first script opened the stack and made its backups. From the reservation of the second
    // restoration on, it does neither, whatever portfolio.env says.
    ...["keys in memory", "final export", "load", "free the new volume", "release"].flatMap(
      (after): Hazard[] =>
        [OLD, NEW].flatMap((volume) =>
          ["release", "external backup", "local backup"].map((step) => ({
            id: `after "${after}", "${step}" of the first restoration is refused with ${volume === OLD ? "its volume" : "the new volume"} in portfolio.env`,
            ...{ after, step, host: [...stale, { env: envOf(volume) }], ...refused },
            prints: `${isCurrent} ${id}, e não ${first.id}`,
            lacks: "stack no ar",
            ...(["keys in memory", "release"].includes(after)
              ? { unitFile: "file" as const }
              : { leaves: { unit: "masked" }, unitFile: "masked" as const }),
          }))
        )
    ),
    // Without the second one, it is the current restoration again.
    ...["release", "external backup", "local backup"].map(
      (step): Hazard => ({
        id: `after the second restoration was abandoned, "${step}" of the first one works again`,
        ...{ after: "back to the origin", step, host: stale, succeeds: true },
        leaves: back,
        files: { [CURRENT]: undefined },
        ...(step === "release"
          ? {}
          : {
              env: {
                call: /^docker compose .* run .*backup$/,
                values: { PORTFOLIO_POSTGRES_VOLUME: OLD },
              },
            }),
      })
    ),
    {
      id: "the first restoration still discards its own origin after the second release",
      ...{ after: "register", step: "discard", host: stale, succeeds: true },
      volumes: { [first.old]: "0:empty", [OLD]: "0:database", [NEW]: "1777:database" },
    },
    {
      id: "the first restoration does not discard anything while no database is active",
      ...{ after: "load", step: "discard", host: stale, ...refused },
      prints: "não há contêiner do banco ativo",
    },
  ].map((hazard) => ({ ...hazard, id: `second restoration: ${hazard.id}` }) as Hazard)
}

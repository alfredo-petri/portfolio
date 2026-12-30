import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  commandOf,
  COMMANDS,
  inputsOf,
  type Command,
  type CommandInputs,
  type InputOf,
} from "./testing/command-inputs.ts"
import { DOCKER_DEADLINE, removeContainers, runGroup } from "./testing/processes.ts"
import { functionsOf } from "./testing/runbook-mutants.ts"

const POSTGRES =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
// Any glibc image serves the node binary of the test; the job never uses its PostgreSQL.
const JOB =
  "postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774"
const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const LIBATOMIC = "/usr/lib/x86_64-linux-gnu/libatomic.so.1"
const LOCK = "/usr/local/libexec/portfolio/postgres-lock.sh"
const PASSWORD = "synthetic-backup-password"
const ORIGIN_ID = "origin-cli"

const TEST = `portfolio.test=origin-cli-${randomUUID()}`
const docker = (...given: string[]) => {
  const env = { ...process.env }
  delete env.DOCKER_HOST
  const args = given[0] === "run" ? ["run", "--label", TEST, ...given.slice(1)] : given
  const result = spawnSync(
    "docker",
    ["--context", process.env.PORTFOLIO_DOCKER_CONTEXT ?? "missing", ...args],
    { encoding: "utf8", env, ...DOCKER_DEADLINE }
  )
  if (result.error) throw result.error
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}
const dockerOk = (...args: string[]): string => {
  const result = docker(...args)
  expect(result.code, result.stderr).toBe(0)
  return result.stdout.trim()
}

type JobOptions = {
  origin?: string
  active?: string
  hostProcesses?: boolean
  capabilities?: string[]
  user?: string
  confirmation?: object
  switchedAt?: string
  originId?: string
  env?: Record<string, string>
  // Container whose network, and so whose database, the job uses.
  network?: string
}

// One way of changing each input between the simulation and the confirmation.
type Change = {
  apply?: () => unknown
  undo?: () => unknown
  options?: JobOptions
  // Refused before the code is compared, or, for an input that is not in it, by the simulation.
  refusal?: RegExp
}

// Two real PostgreSQL 18 servers in the official layout, each with its own volume, and the CLI in a
// container with the privileges documented for the job. Only volumes created here are touched.
describe("isolated-origin CLI (Spec 004, 8.2, T41)", () => {
  const id = randomUUID().slice(0, 8)
  const names = {
    origin: `portfolio-origin-cli-${id}-origin`,
    active: `portfolio-origin-cli-${id}-active`,
    state: `portfolio-origin-cli-${id}-state`,
    other: `portfolio-origin-cli-${id}-other`,
    third: `portfolio-origin-cli-${id}-third`,
    recorded: `portfolio-origin-cli-${id}-recorded`,
  }

  const start = (name: string): void => {
    dockerOk(
      ...["run", "-d", "--name", name, "-v", `${name}:/var/lib/postgresql`],
      ...["-e", "POSTGRES_PASSWORD=synthetic-admin", "--memory", "512m"],
      // As every server on a volume of the Portfolio, so the discard meets the file of the lock.
      ...["--mount", `type=bind,src=${ROOT}infra/compose/postgres-lock.sh,dst=${LOCK},readonly`],
      ...["--entrypoint", "/bin/sh", POSTGRES, LOCK, "postgres"]
    )
    for (let attempt = 0; ; attempt += 1) {
      // The init server only listens on its socket, so TCP means the final one is ready.
      const ready = docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres")
      if (ready.code === 0) break
      if (attempt > 120) throw new Error("PostgreSQL did not start")
      spawnSync("sleep", ["0.5"])
    }
  }
  const query = (name: string, sql: string): string =>
    dockerOk("exec", name, "psql", "-U", "postgres", "-Atc", sql)

  // Runs a shell or the CLI in the job container with the mounts of the documented job.
  const runJob = (argv: string[], options: JobOptions = {}) => {
    const {
      origin = names.origin,
      active = names.active,
      confirmation,
      switchedAt = new Date().toISOString(),
    } = options
    const environment = {
      DATABASE_URL: `postgres://portfolio_backup:${PASSWORD}@127.0.0.1:5432/postgres`,
      PORTFOLIO_ORIGIN_STATE_DIRECTORY: "/state",
      PORTFOLIO_ORIGIN_DATA_PATH: "/origin/18/docker",
      PORTFOLIO_ACTIVE_DATA_PATH: "/active",
      PORTFOLIO_ORIGIN_CONFIRMATION_FILE: "/tmp/confirmation.json",
      PORTFOLIO_ORIGIN_SWITCHED_AT: switchedAt,
      CONFIRMATION: JSON.stringify(confirmation ?? null),
      RECORD_INPUTS_FILE: "/recorded/inputs.jsonl",
      ...options.env,
    }
    const result = docker(
      ...["run", "--rm", "--read-only", "--tmpfs", "/tmp", "--user", options.user ?? "0:0"],
      ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges:true"],
      ...(options.capabilities ?? ["DAC_OVERRIDE", "SYS_PTRACE"]).flatMap((name) => [
        "--cap-add",
        name,
      ]),
      ...(options.hostProcesses === false ? [] : ["--pid", "host"]),
      ...["--network", `container:${options.network ?? names.active}`],
      ...["-v", `${origin}:/origin`, "-v", `${active}:/active:ro`, "-v", `${names.state}:/state`],
      ...["-v", `${names.recorded}:/recorded`, "-v", `${active}:/elsewhere:ro`],
      ...["-v", `${ROOT}:/work:ro`, "-v", `${process.execPath}:/usr/local/bin/node:ro`],
      ...["-v", `${LIBATOMIC}:${LIBATOMIC}:ro`],
      ...Object.entries(environment).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
      ...["--entrypoint", "sh", JOB, "-c"],
      'umask 077; [ "$CONFIRMATION" = null ] || printf %s "$CONFIRMATION" > /tmp/confirmation.json; exec "$@"',
      "job",
      ...argv
    )
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/synthetic-backup|Synthetic Owner/)
    return result
  }
  const cli = (args: string[], options?: JobOptions) =>
    runJob(
      [
        "node",
        "--conditions=development",
        "--import",
        "/work/packages/operations/src/testing/record-inputs.ts",
        "/work/packages/operations/src/cli/isolated-origin.ts",
        ...args,
        "--origin-id",
        options?.originId ?? ORIGIN_ID,
      ],
      options
    )
  // Node without arguments, to edit the recorded state as a test fixture.
  const fixture = (script: string, options: JobOptions = {}) =>
    runJob(["node", "-e", script], options)
  const codeOf = (outcome: { code: number | null; stdout: string; stderr: string }): string => {
    expect(outcome.code, outcome.stderr).toBe(0)
    expect(outcome.stdout).toContain("nothing was changed")
    return / --confirm ([0-9a-f]{12})/.exec(outcome.stdout)![1]!
  }
  const confirmRegister = (options: JobOptions = {}) => {
    const code = codeOf(cli(["register", "--dry-run"], options))
    return cli(["register", "--confirm", code], options)
  }
  const inVolume = (volume: string, script: string): string =>
    dockerOk(
      ...["run", "--rm", "--network", "none", "--user", "0:0", "-v", `${volume}:/data`],
      ...["--entrypoint", "sh", JOB, "-c", script]
    )
  // Changes one input at a time. What the table puts in the code must be refused, and what it leaves
  // out must keep the code or be refused by the simulation itself.
  const proveInputs = <C extends Command>(
    command: C,
    base: JobOptions,
    changes: Record<InputOf<C>, Change>
  ): string => {
    const verb = command.split(" ")[1]!
    const code = codeOf(cli([verb, "--dry-run"], base))
    const rows = inputsOf(command)
    expect(Object.keys(changes).sort()).toEqual(rows.map(({ id: row }) => row).sort())
    for (const { id: row, input } of rows) {
      const { apply, undo, options, refusal } = changes[row as InputOf<C>]
      apply?.()
      const merged = { ...base, ...options, env: { ...base.env, ...options?.env } }
      const label = `${command} ${row}`
      if (input.digest || refusal !== undefined) {
        const args = input.digest ? [verb, "--confirm", code] : [verb, "--dry-run"]
        const attempt = cli(args, merged)
        expect(attempt.code, label).toBe(1)
        expect(attempt.stderr, label).toMatch(refusal ?? /confirmation code does not match/)
      } else expect(codeOf(cli([verb, "--dry-run"], merged)), label).toBe(code)
      undo?.()
    }
    expect(codeOf(cli([verb, "--dry-run"], base))).toBe(code)
    return code
  }
  // The rows that every verb shares.
  const sharedChanges = () => ({
    // Another cluster in the same place, and the same cluster in another place.
    "env:DATABASE_URL": {
      options: { network: names.third },
      refusal: /active_target_mismatch|active_server_not_visible/,
    },
    "env:PORTFOLIO_ORIGIN_STATE_DIRECTORY": {
      options: { env: { PORTFOLIO_ORIGIN_STATE_DIRECTORY: "/state/." } },
    },
    "env:PORTFOLIO_ACTIVE_DATA_PATH": {
      options: { env: { PORTFOLIO_ACTIVE_DATA_PATH: "/elsewhere" } },
    },
    "world:active cluster": { options: { network: names.third, active: names.third } },
    "world:origin tree": {
      apply: () =>
        inVolume(names.origin, "cd /data/18/docker && touch -r base /data/when && echo > base/new"),
      undo: () =>
        inVolume(names.origin, "cd /data/18/docker && rm base/new && touch -r /data/when base"),
    },
    "world:active tree": {
      apply: () => query(names.active, "create table if not exists grown as select 1 as x"),
    },
    "world:host processes": {
      apply: () =>
        dockerOk(
          ...["run", "-d", "--name", names.other, "-v", `${names.origin}:/data:ro`],
          ...["--entrypoint", "sleep", JOB, "300"]
        ),
      undo: () => dockerOk("rm", "-f", names.other),
      refusal: /in use|target_in_use/,
    },
    "world:clock": { apply: () => spawnSync("sleep", ["1.1"]) },
  })
  const editState = (script: string): void => {
    const edited = fixture(`const fs = require("node:fs"); const p = "/state/origin.json"
      const s = JSON.parse(fs.readFileSync(p, "utf8")); ${script}
      fs.writeFileSync(p, JSON.stringify(s))`)
    expect(edited.code, edited.stderr).toBe(0)
  }
  const digest = (volume: string): string =>
    dockerOk(
      ...["run", "--rm", "--network", "none", "-v", `${volume}:/data:ro`, "--entrypoint", "sh"],
      ...[JOB, "-c", "cd /data && find . -type f -exec sha256sum {} + | sort | sha256sum"]
    )

  // The functions of the guide, as the operator has them, with the Docker and the image where the script
  // leaves them. That it is the origin of this restoration, and that its reservation is whole, is proved
  // by runbook.test.ts.
  const originEmpty = () => {
    const guide = readFileSync(join(ROOT, "aicontext/infraestrutura.md"), "utf8")
    const called = ["refuse", "docker_known", "dk", "chosen", "in_origin", "origin_empty"]
    const definitions = functionsOf(guide, called, ["after_switch"])
    const given = `after_switch() { :; }
      ENDPOINT=$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$CTX")`
    return runGroup("bash", ["-euc", `${definitions}\n${given}\norigin_empty`], {
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        CTX: process.env.PORTFOLIO_DOCKER_CONTEXT,
        OLD: names.origin,
        ID: TEST,
        FIXED: `manifest sha256:${"0".repeat(64)}\napi none.invalid/api\noperations ${JOB}`,
      },
    })
  }

  beforeAll(() => {
    start(names.origin)
    start(names.active)
    query(names.active, `create role portfolio_backup login password '${PASSWORD}'`)
  }, 180_000)
  afterAll(() => {
    removeContainers(TEST)
    for (const name of [names.other, names.origin, names.active, names.third]) {
      docker("rm", "-f", "-v", name)
    }
    for (const name of [names.origin, names.active, names.state, names.third, names.recorded]) {
      docker("volume", "rm", name)
    }
  })

  it("registers, waits, shows and discards only the stopped origin", async () => {
    // The origin still runs, and both volumes given in the wrong order are refused.
    expect(cli(["register"]).stderr).toContain("Usage:")
    const running = cli(["register", "--dry-run"])
    expect(running.stderr).toContain("origin target is in use")
    expect(running.code).toBe(1)
    dockerOk("stop", names.origin)
    dockerOk("rm", names.origin)
    const swapped = { origin: names.active, active: names.origin }
    expect(cli(["register", "--dry-run"], swapped)).toMatchObject({ code: 1, stdout: "" })
    // The deadline runs from the switch, which cannot precede the cluster or the present.
    expect(
      cli(["register", "--dry-run"], { switchedAt: "2000-01-01T00:00:00.000Z" }).stderr
    ).toContain("origin switch instant precedes the active database cluster")
    expect(
      cli(["register", "--dry-run"], { switchedAt: "2099-01-01T00:00:00.000Z" }).stderr
    ).toContain("origin switch instant is in the future")
    // Traffic left the origin after the active cluster started.
    const switchedAt = new Date(Date.now() - 1_000).toISOString()
    const before = digest(names.origin)

    // The plan of a registration includes the switch instant: another instant needs another code.
    const registerCode = codeOf(cli(["register", "--dry-run"], { switchedAt }))
    expect(
      cli(["register", "--confirm", registerCode], {
        switchedAt: new Date(Date.parse(switchedAt) + 1_000).toISOString(),
      }).stderr
    ).toContain("origin confirmation code does not match this plan")
    const registered = cli(["register", "--confirm", registerCode], { switchedAt })
    expect(registered.code, registered.stderr).toBe(0)
    expect(registered.stdout).toContain('path="/origin/18/docker"')
    // The evaluator reads exactly the state that the CLI wrote, under origins/<id>/origin.json.
    const stateText = dockerOk(
      ...["run", "--rm", "--network", "none", "-v", `${names.state}:/state:ro`],
      ...["--entrypoint", "cat", JOB, "/state/origin.json"]
    )
    const stateDir = mkdtempSync(join(tmpdir(), "portfolio-origins-"))
    try {
      mkdirSync(join(stateDir, ORIGIN_ID))
      writeFileSync(join(stateDir, ORIGIN_ID, "origin.json"), stateText, { mode: 0o600 })
      const evaluated = spawnSync(
        "python3",
        [
          "-c",
          `import importlib.util, json, pathlib, sys, datetime
spec = importlib.util.spec_from_file_location("evaluator", sys.argv[1])
e = importlib.util.module_from_spec(spec); spec.loader.exec_module(e)
origins = e.observe_origins(pathlib.Path(sys.argv[2]))
state = json.loads(pathlib.Path(sys.argv[3]).read_text())
due = datetime.datetime.fromisoformat(state["discardAfter"]).timestamp()
before = e.Findings(); e.check_origins(before, origins, due - 1)
after = e.Findings(); e.check_origins(after, origins, due + 1)
print(json.dumps({"origins": len(origins), "before": sorted(before.problems["erasure-origin-expiry"]), "after": sorted(after.problems["erasure-origin-expiry"]), "unknown": sorted(code for code, checks in after.unanswered.items() if checks)}))`,
          join(ROOT, "infra/alerting/evaluator.py"),
          stateDir,
          join(stateDir, ORIGIN_ID, "origin.json"),
        ],
        {
          ...{ encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        }
      )
      expect(evaluated.status, evaluated.stderr).toBe(0)
      const report = JSON.parse(evaluated.stdout) as {
        origins: number
        before: string[]
        after: string[]
        unknown: string[]
      }
      expect(report.origins).toBe(1)
      expect(report.before).toEqual([])
      expect(report.after).toContain("an isolated origin is due for discard")
      expect(report.unknown).not.toContain("erasure-origin-expiry")
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
    expect(registered.stdout).toContain(`switched_at=${switchedAt}`)
    expect(cli(["status"])).toMatchObject({ code: 0, stderr: "" })
    const early = cli(["discard", "--dry-run"], {
      confirmation: {
        kind: "origin-discard",
        originId: ORIGIN_ID,
        owner: "Synthetic Owner",
        confirmedAt: new Date(Date.now() - 1_000).toISOString(),
      },
    })
    expect(early.code).toBe(1)
    expect(early.stderr).toContain("retention_period_not_elapsed")

    // The deadline is moved to the past instead of waiting for seven days.
    const expire = fixture(`const fs = require("node:fs"); const path = "/state/origin.json"
       const state = JSON.parse(fs.readFileSync(path, "utf8"))
       fs.writeFileSync(path, JSON.stringify({ ...state, discardAfter: state.switchedAt }))`)
    expect(expire.code, expire.stderr).toBe(0)
    const due = cli(["status"])
    expect(due.code).toBe(1)
    expect(due.stderr).toContain("deadline is over")

    const refusals: ReadonlyArray<readonly [string, string[], JobOptions]> = [
      ["active_server_not_visible", ["discard", "--dry-run"], { hostProcesses: false }],
      ["target_isolation_unverifiable", ["discard", "--dry-run"], { capabilities: [] }],
      // Swapped volumes: the path now holds the active database.
      ["target_", ["discard", "--dry-run"], swapped],
    ]
    const confirmation = {
      kind: "origin-discard",
      originId: ORIGIN_ID,
      owner: "Synthetic Owner",
      confirmedAt: new Date(Date.now() - 1_000).toISOString(),
    }
    for (const [reason, args, options] of refusals) {
      const refused = cli(args, { confirmation, ...options })
      expect(refused.stderr, reason).toContain(`isolated origin failed: ${reason}`)
      expect(refused.code).toBe(1)
    }
    dockerOk(
      ...["run", "-d", "--name", names.other, "-v", `${names.origin}:/data:ro`],
      ...["--entrypoint", "sleep", JOB, "300"]
    )
    expect(cli(["discard", "--dry-run"], { confirmation }).stderr).toContain("target_in_use")
    // The mount is seen even by a job that may not inspect the other process.
    expect(
      cli(["discard", "--dry-run"], { confirmation, capabilities: ["DAC_OVERRIDE"] }).stderr
    ).toContain("target_in_use")
    dockerOk("rm", "-f", names.other)

    // The owner confirmation is part of the plan: a new confirmation needs a new code.
    expect(cli(["discard", "--dry-run"]).stderr).toContain(
      "PORTFOLIO_ORIGIN_CONFIRMATION_FILE is not readable"
    )
    const shown = cli(["discard", "--dry-run"], { confirmation })
    const code = codeOf(shown)
    expect(shown.stdout).toContain("tree: entries=")
    const later = { ...confirmation, confirmedAt: new Date().toISOString() }
    expect(cli(["discard", "--confirm", code], { confirmation: later }).stderr).toContain(
      "origin confirmation code does not match this plan"
    )
    expect(cli(["discard"]).stderr).toContain("Usage:")
    expect(cli(["discard", "--confirm", "000000000000"], { confirmation }).stderr).toContain(
      "confirmation code does not match this plan"
    )
    expect(
      cli(["discard", "--confirm", code], {
        confirmation: { ...confirmation, kind: "restoration" },
      }).stderr
    ).toContain("has invalid fields: kind")
    // A new file in the origin changes what will be removed and invalidates the code.
    const planted = dockerOk(
      ...["run", "--rm", "--user", "0:0", "--entrypoint", "sh", "-v", `${names.origin}:/origin`],
      ...[
        JOB,
        "-c",
        "echo new > /origin/18/docker/new-file && chmod 600 /origin/18/docker/new-file",
      ]
    )
    expect(planted).toBe("")
    expect(cli(["discard", "--confirm", code], { confirmation }).stderr).toContain(
      "origin confirmation code does not match this plan"
    )
    expect(cli(["discard", "--confirm", code], { ...swapped, confirmation }).code).toBe(1)
    // The origin was free in the simulation, and something mounts it before the confirmation.
    const free = codeOf(cli(["discard", "--dry-run"], { confirmation }))
    dockerOk(
      ...["run", "-d", "--name", names.other, "-v", `${names.origin}:/data:ro`],
      ...["--entrypoint", "sleep", JOB, "300"]
    )
    expect(cli(["discard", "--confirm", free], { confirmation }).stderr).toContain("target_in_use")
    dockerOk("rm", "-f", names.other)
    expect(digest(names.origin)).not.toBe(before)

    const fresh = cli(["discard", "--dry-run"], { confirmation })
    const freshCode = codeOf(fresh)
    const discarded = cli(["discard", "--confirm", freshCode], { confirmation })
    expect(discarded.code, discarded.stderr).toBe(0)
    expect(discarded.stdout).toContain("origin discarded\n")
    expect(inVolume(names.origin, "find /data -mindepth 1").split("\n").sort()).toEqual([
      "/data/.portfolio-database.lock",
      "/data/18",
    ])
    // The last check of the guide accepts exactly that.
    expect(await originEmpty()).toMatchObject({ status: 0, stdout: "" })
    for (const [plant, undo, left] of [
      ["touch /data/other", "rm /data/other", "/origin/other"],
      ["mkdir /data/18/docker", "rmdir /data/18/docker", "/origin/18/docker"],
      ["touch /data/.hidden", "rm /data/.hidden", "/origin/.hidden"],
      [
        "cd /data && mv .portfolio-database.lock 18/ && mkdir .portfolio-database.lock",
        "cd /data && rmdir .portfolio-database.lock && mv 18/.portfolio-database.lock .",
        "/origin/.portfolio-database.lock",
      ],
    ] as const) {
      inVolume(names.origin, plant)
      const refused = await originEmpty()
      expect(refused.status, plant).toBe(1)
      expect(refused.stderr, plant).toContain("sobrou na origem")
      expect(refused.stderr.split(/\s/), plant).toContain(left)
      inVolume(names.origin, undo)
    }
    expect((await originEmpty()).status).toBe(0)
    // The active database never stopped, and the discard is not repeated.
    expect(query(names.active, "select count(*) from pg_class")).toMatch(/^[0-9]+$/)
    expect(cli(["status"])).toMatchObject({ code: 0 })
    expect(cli(["discard", "--dry-run"], { confirmation }).stderr).toContain("already_discarded")
    expect(cli(["discard", "--confirm", freshCode], { confirmation }).stderr).toContain(
      "already_discarded"
    )
    // One entry for each attempt with a code, by whoever refused it, and none for a simulation.
    const audited = inVolume(names.state, "cat /data/audit.jsonl")
    expect(audited).not.toMatch(/Synthetic|synthetic|000000000000/)
    const entries = audited.split("\n").map((line) => JSON.parse(line) as Record<string, string>)
    expect(entries.map(({ reason, result }) => result ?? reason)).toEqual([
      ...["confirmation_code_mismatch", "confirmation_code_mismatch", "confirmation_invalid"],
      ...["confirmation_code_mismatch", expect.stringMatching(/^(?:target|active)_/)],
      ...["target_in_use", "removed", "already_discarded"],
    ])
    for (const { action, originId, target, occurredAt } of entries) {
      expect([action, originId, target]).toEqual(["origin.discard", ORIGIN_ID, "/origin/18/docker"])
      expect(occurredAt).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
    }
    // The state proves the discard by its own entry, and not by the last one.
    const success = entries.find(({ result }) => result === "removed")!
    expect(cli(["status"]).stdout.split("\n").slice(-3)).toEqual([
      `origin discarded at ${success.occurredAt}`,
      `discard audited: action=origin.discard origin=${ORIGIN_ID} target="/origin/18/docker" at=${success.occurredAt} result=removed`,
      "",
    ])
    expect(cli(["status", "--discarded"])).toMatchObject({
      code: 0,
      stdout: expect.stringContaining(`\ndiscard proved: ${ORIGIN_ID}\n`) as string,
    })
    inVolume(names.state, `sed -i '/"result":"removed"/d' /data/audit.jsonl`)
    expect(cli(["status", "--discarded"])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("origin discard is not proved by its audit") as string,
    })
    expect(cli(["status"])).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("discard audited: no\n") as string,
    })
  }, 300_000)

  it("recovers a changed device and a legacy state only after its own simulation", () => {
    // A fresh origin registered with the current layout.
    start(names.origin)
    dockerOk("stop", names.origin)
    dockerOk("rm", names.origin)
    expect(
      fixture(
        `for (const f of ["origin.json", "audit.jsonl"]) { try { require("node:fs").rmSync("/state/" + f) } catch {} }`
      ).code
    ).toBe(0)
    const switchedAt = new Date(Date.now() - 1_000).toISOString()
    const registered = confirmRegister({ switchedAt })
    expect(registered.code, registered.stderr).toBe(0)
    // Device number changed by a reboot: the owner reads the identity inside the job.
    const identity = dockerOk(
      ...["run", "--rm", "-v", `${names.origin}:/origin:ro`, "--entrypoint", "stat", JOB],
      ...["-c", "%d %i", "/origin/18/docker"]
    ).split(" ")
    // The deadline is moved to the past too, so the identity is what is refused.
    const forge = fixture(`const fs = require("node:fs"); const p = "/state/origin.json"
      const s = JSON.parse(fs.readFileSync(p, "utf8"))
      fs.writeFileSync(p, JSON.stringify({ ...s, targetDev: "999999", discardAfter: s.switchedAt }))`)
    expect(forge.code, forge.stderr).toBe(0)
    const change = {
      kind: "origin-identity-change",
      originId: ORIGIN_ID,
      owner: "Synthetic Owner",
      confirmedAt: new Date(Date.now() - 1_000).toISOString(),
      targetDev: identity[0]!,
      targetIno: identity[1]!,
    }
    const refuse = cli(["discard", "--dry-run"], {
      confirmation: {
        kind: "origin-discard",
        originId: ORIGIN_ID,
        owner: "Synthetic Owner",
        confirmedAt: change.confirmedAt,
      },
    })
    expect(refuse.stderr).toContain("target_identity_mismatch")
    expect(cli(["recover"]).stderr).toContain("Usage:")
    const recovery = codeOf(cli(["recover", "--dry-run"], { confirmation: change }))
    expect(
      cli(["recover", "--confirm", recovery], {
        confirmation: { ...change, owner: "Another Owner" },
      }).stderr
    ).toContain("confirmation code does not match this plan")
    const recovered = cli(["recover", "--confirm", recovery], { confirmation: change })
    expect(recovered.code, recovered.stderr).toBe(0)
    expect(recovered.stdout).toContain("origin identity recorded")

    // Legacy state without device and inode: its own confirmation kind.
    const strip = fixture(`const fs = require("node:fs"); const p = "/state/origin.json"
       const s = JSON.parse(fs.readFileSync(p, "utf8"))
       for (const k of ["targetDev", "targetIno", "targetBirthtime", "targetFingerprint"]) delete s[k]
       fs.writeFileSync(p, JSON.stringify(s))`)
    expect(strip.code, strip.stderr).toBe(0)
    expect(cli(["recover", "--dry-run"], { confirmation: change }).stderr).toContain(
      "confirmation_kind_invalid"
    )
    const legacy = {
      kind: "origin-identity",
      originId: ORIGIN_ID,
      owner: "Synthetic Owner",
      confirmedAt: new Date(Date.now() - 1_000).toISOString(),
    }
    expect(cli(["recover", "--confirm", recovery], { confirmation: legacy }).stderr).toContain(
      "confirmation code does not match this plan"
    )
    const legacyCode = codeOf(cli(["recover", "--dry-run"], { confirmation: legacy }))
    const legacyRecovered = cli(["recover", "--confirm", legacyCode], { confirmation: legacy })
    expect(legacyRecovered.code, legacyRecovered.stderr).toBe(0)
    expect(legacyRecovered.stdout).toContain("origin identity recorded")

    // The job was killed after the removal and before its final record. The origin is absent, and
    // only a newer confirmation, with its own simulation, completes the discard.
    const killed = fixture(`const fs = require("node:fs"); const p = "/state/origin.json"
      const s = JSON.parse(fs.readFileSync(p, "utf8"))
      const parent = fs.statSync("/origin/18", { bigint: true })
      fs.rmSync("/origin/18/docker", { recursive: true })
      fs.writeFileSync(p, JSON.stringify({ ...s, removalStartedAt: new Date(Date.now() - 1000).toISOString(),
        parentIno: String(parent.ino), parentBirthtime: String(parent.birthtimeNs) }))`)
    expect(killed.code, killed.stderr).toBe(0)
    const confirmation = {
      kind: "origin-discard",
      originId: ORIGIN_ID,
      owner: "Synthetic Owner",
      confirmedAt: new Date().toISOString(),
    }
    const resumed = cli(["discard", "--dry-run"], { confirmation })
    const resumeCode = codeOf(resumed)
    expect(resumed.stdout).toContain("tree: absent")
    const completed = cli(["discard", "--confirm", resumeCode], { confirmation })
    expect(completed.code, completed.stderr).toBe(0)
    expect(cli(["status"])).toMatchObject({ code: 0 })
  }, 300_000)

  it("requires a new simulation when any input of register, recover or discard changes", () => {
    start(names.origin)
    dockerOk("stop", names.origin)
    dockerOk("rm", names.origin)
    // The guide closes the volume to PostgreSQL; the job still reads and removes the origin.
    inVolume(names.origin, "chmod 0 /data")
    start(names.third)
    query(names.third, `create role portfolio_backup login password '${PASSWORD}'`)
    fixture(
      `for (const f of ["origin.json", "audit.jsonl"]) { try { require("node:fs").rmSync("/state/" + f) } catch {} }`
    )
    const switchedAt = new Date(Date.now() - 1_000).toISOString()
    const registerCode = proveInputs(
      "isolated-origin register",
      { switchedAt },
      {
        ...sharedChanges(),
        "arguments:origin-id": { options: { originId: "origin-other" } },
        "env:PORTFOLIO_ORIGIN_DATA_PATH": {
          apply: () => inVolume(names.origin, "cp -a /data/18/docker /data/18/other"),
          undo: () => inVolume(names.origin, "rm -r /data/18/other"),
          options: { env: { PORTFOLIO_ORIGIN_DATA_PATH: "/origin/18/other" } },
        },
        "env:PORTFOLIO_ORIGIN_SWITCHED_AT": {
          options: { switchedAt: new Date(Date.parse(switchedAt) + 1).toISOString() },
        },
        "env:PORTFOLIO_ORIGIN_RETENTION_DAYS": {
          options: { env: { PORTFOLIO_ORIGIN_RETENTION_DAYS: "8" } },
        },
        "work:origin": {
          apply: () =>
            fixture(
              `require("node:fs").writeFileSync("/state/origin.json", "{}", { mode: 0o600 })`
            ),
          undo: () => fixture(`require("node:fs").rmSync("/state/origin.json")`),
          refusal: /already registered here/,
        },
      }
    )
    const days = (value: string) =>
      cli(["register", "--dry-run"], {
        switchedAt,
        env: { PORTFOLIO_ORIGIN_RETENTION_DAYS: value },
      })
    expect(days("366").code).toBe(0)
    for (const value of ["367", "9999", "0", "1.5"]) {
      expect(days(value).stderr, value).toContain(
        "PORTFOLIO_ORIGIN_RETENTION_DAYS must be a whole number of days, at most 366"
      )
    }
    const registered = cli(["register", "--confirm", registerCode], { switchedAt })
    expect(registered.code, registered.stderr).toBe(0)
    // A state written before the limit is read, reported and still protects the origin.
    editState("s.discardAfter = '2099-01-01T00:00:00.000Z'")
    const overlong = cli(["status"])
    expect(overlong.code).toBe(1)
    expect(overlong.stdout).toContain("discard_after=2099-01-01")
    expect(overlong.stderr).toContain("more than 366 days after the switch")
    expect(
      cli(["discard", "--dry-run"], {
        confirmation: {
          kind: "origin-discard",
          originId: ORIGIN_ID,
          owner: "Synthetic Owner",
          confirmedAt: switchedAt,
        },
      }).stderr
    ).toContain("retention_period_not_elapsed")

    const confirmedAt = new Date(Date.now() - 1_000).toISOString()
    const owned = { originId: ORIGIN_ID, owner: "Synthetic Owner", confirmedAt }
    const another = { confirmation: { ...owned, owner: "Another Owner" } }
    editState(`s.discardAfter = s.switchedAt; s.targetDev = "999999"`)
    const [targetDev, targetIno] = inVolume(names.origin, "stat -c '%d %i' /data/18/docker").split(
      " "
    )
    const change = { kind: "origin-identity-change", targetDev, targetIno }
    const stateChange = {
      apply: () =>
        editState("s.discardAfter = new Date(Date.parse(s.discardAfter) + 1).toISOString()"),
      undo: () =>
        editState("s.discardAfter = new Date(Date.parse(s.discardAfter) - 1).toISOString()"),
    }
    const recoverCode = proveInputs(
      "isolated-origin recover",
      { confirmation: { ...owned, ...change } },
      {
        ...sharedChanges(),
        "arguments:origin-id": {
          options: { originId: "origin-other" },
          refusal: /origin_mismatch/,
        },
        "env:PORTFOLIO_ORIGIN_CONFIRMATION_FILE": {
          options: { confirmation: { ...another.confirmation, ...change } },
        },
        "work:origin": stateChange,
      }
    )
    const recovered = cli(["recover", "--confirm", recoverCode], {
      confirmation: { ...owned, ...change },
    })
    expect(recovered.code, recovered.stderr).toBe(0)

    const discard = { kind: "origin-discard" }
    const before = digest(names.origin)
    const discardCode = proveInputs(
      "isolated-origin discard",
      { confirmation: { ...owned, ...discard } },
      {
        ...sharedChanges(),
        "arguments:origin-id": {
          options: { originId: "origin-other" },
          refusal: /origin_mismatch/,
        },
        "env:PORTFOLIO_ORIGIN_CONFIRMATION_FILE": {
          options: { confirmation: { ...another.confirmation, ...discard } },
        },
        "work:origin": stateChange,
      }
    )
    expect(digest(names.origin)).toBe(before)
    const discarded = cli(["discard", "--confirm", discardCode], {
      confirmation: { ...owned, ...discard },
    })
    expect(discarded.code, discarded.stderr).toBe(0)
    expect(cli(["status"]).code).toBe(0)
  }, 600_000)

  // Runs last: every process of this file wrote down what it read.
  it("reads no variable that the table of inputs does not have", () => {
    const seen = new Map<Command, Set<string>>()
    for (const line of inVolume(names.recorded, "cat /data/inputs.jsonl").split("\n")) {
      const { argv, kind, name } = JSON.parse(line) as {
        argv: string[]
        kind: string
        name: string
      }
      const command = commandOf("isolated-origin", argv.slice(1))
      if (kind !== "env" || command === null) continue
      seen.set(command, (seen.get(command) ?? new Set()).add(name))
    }
    for (const command of (Object.keys(COMMANDS) as Command[]).filter((name) =>
      name.startsWith("isolated-origin")
    )) {
      const declared = Object.keys((COMMANDS[command] as CommandInputs).env).sort()
      expect([...(seen.get(command) ?? [])].sort(), command).toEqual(declared)
    }
  })
})

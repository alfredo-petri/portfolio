import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

const POSTGRES =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
// Any glibc image serves the node binary of the test; the job never uses its PostgreSQL.
const JOB =
  "postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774"
const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const LIBATOMIC = "/usr/lib/x86_64-linux-gnu/libatomic.so.1"
const PASSWORD = "synthetic-backup-password"
const ORIGIN_ID = "origin-cli"

const docker = (...args: string[]) => {
  const env = { ...process.env }
  delete env.DOCKER_HOST
  const result = spawnSync(
    "docker",
    ["--context", process.env.PORTFOLIO_DOCKER_CONTEXT ?? "missing", ...args],
    { encoding: "utf8", env, timeout: 120_000 }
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
  script?: string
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
  }

  const start = (name: string): void => {
    dockerOk(
      ...["run", "-d", "--name", name, "-v", `${name}:/var/lib/postgresql`],
      ...["-e", "POSTGRES_PASSWORD=synthetic-admin", POSTGRES]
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
    }
    const result = docker(
      ...["run", "--rm", "--read-only", "--tmpfs", "/tmp", "--user", options.user ?? "0:0"],
      ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges:true"],
      ...(options.capabilities ?? ["DAC_OVERRIDE", "SYS_PTRACE"]).flatMap((name) => [
        "--cap-add",
        name,
      ]),
      ...(options.hostProcesses === false ? [] : ["--pid", "host"]),
      ...["--network", `container:${names.active}`],
      ...["-v", `${origin}:/origin`, "-v", `${active}:/active:ro`, "-v", `${names.state}:/state`],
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
        "/work/packages/operations/src/cli/isolated-origin.ts",
        ...args,
        "--origin-id",
        ORIGIN_ID,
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
  const digest = (volume: string): string =>
    dockerOk(
      ...["run", "--rm", "--network", "none", "-v", `${volume}:/data:ro`, "--entrypoint", "sh"],
      ...[JOB, "-c", "cd /data && find . -type f -exec sha256sum {} + | sort | sha256sum"]
    )

  beforeAll(() => {
    start(names.origin)
    start(names.active)
    query(names.active, `create role portfolio_backup login password '${PASSWORD}'`)
  }, 180_000)
  afterAll(() => {
    for (const name of [names.other, names.origin, names.active]) docker("rm", "-f", "-v", name)
    for (const name of [names.origin, names.active, names.state]) docker("volume", "rm", name)
  })

  it("registers, waits, shows and discards only the stopped origin", () => {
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
    expect(digest(names.origin)).not.toBe(before)

    const fresh = cli(["discard", "--dry-run"], { confirmation })
    const freshCode = codeOf(fresh)
    const discarded = cli(["discard", "--confirm", freshCode], { confirmation })
    expect(discarded.code, discarded.stderr).toBe(0)
    expect(discarded.stdout).toContain("origin discarded\n")
    expect(
      dockerOk(
        ...["run", "--rm", "-v", `${names.origin}:/data:ro`, "--entrypoint", "find", JOB],
        ...["/data", "-mindepth", "1"]
      )
    ).toBe("/data/18")
    // The active database never stopped, and the discard is not repeated.
    expect(query(names.active, "select count(*) from pg_class")).toMatch(/^[0-9]+$/)
    expect(cli(["status"])).toMatchObject({ code: 0 })
    expect(cli(["discard", "--dry-run"], { confirmation }).stderr).toContain("already_discarded")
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
})

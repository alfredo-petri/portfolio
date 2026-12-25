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

  const node = (args: string[], options: JobOptions = {}) => {
    const { origin = names.origin, active = names.active, confirmation } = options
    const environment = {
      DATABASE_URL: `postgres://portfolio_backup:${PASSWORD}@127.0.0.1:5432/postgres`,
      PORTFOLIO_ORIGIN_STATE_DIRECTORY: "/state",
      PORTFOLIO_ORIGIN_DATA_PATH: "/origin/18/docker",
      PORTFOLIO_ACTIVE_DATA_PATH: "/active",
      PORTFOLIO_ORIGIN_CONFIRMATION_FILE: "/tmp/confirmation.json",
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
      'umask 077; [ "$CONFIRMATION" = null ] || printf %s "$CONFIRMATION" > /tmp/confirmation.json; exec node "$@"',
      "job",
      ...args
    )
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/synthetic-backup|Synthetic Owner/)
    return result
  }
  const cli = (args: string[], options?: JobOptions) =>
    node(
      [
        "--conditions=development",
        "/work/packages/operations/src/cli/isolated-origin.ts",
        ...args,
        ...["--origin-id", ORIGIN_ID],
      ],
      options
    )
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
    const running = cli(["register"])
    expect(running.stderr).toContain("origin target is in use")
    expect(running.code).toBe(1)
    dockerOk("stop", names.origin)
    dockerOk("rm", names.origin)
    const swapped = { origin: names.active, active: names.origin }
    expect(cli(["register"], swapped)).toMatchObject({ code: 1, stdout: "" })
    const before = digest(names.origin)

    const registered = cli(["register"])
    expect(registered.code, registered.stderr).toBe(0)
    expect(registered.stdout).toContain('path="/origin/18/docker"')
    expect(cli(["status"])).toMatchObject({ code: 0, stderr: "" })
    const early = cli(["discard", "--dry-run"])
    expect(early).toMatchObject({ code: 1 })
    expect(early.stderr).toContain("retention_period_not_elapsed")

    // The deadline is moved to the past instead of waiting for seven days.
    const expire = node([
      "-e",
      `const fs = require("node:fs"); const path = "/state/origin.json"
       const state = JSON.parse(fs.readFileSync(path, "utf8"))
       fs.writeFileSync(path, JSON.stringify({ ...state, discardAfter: state.switchedAt }))`,
    ])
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
    for (const [reason, args, options] of refusals) {
      const refused = cli(args, options)
      expect(refused.stderr, reason).toContain(`isolated origin failed: ${reason}`)
      expect(refused.code).toBe(1)
    }
    dockerOk(
      ...["run", "-d", "--name", names.other, "-v", `${names.origin}:/data:ro`],
      ...["--entrypoint", "sleep", JOB, "300"]
    )
    expect(cli(["discard", "--dry-run"]).stderr).toContain("target_in_use")
    // The mount is seen even by a job that may not inspect the other process.
    expect(cli(["discard", "--dry-run"], { capabilities: ["DAC_OVERRIDE"] }).stderr).toContain(
      "target_in_use"
    )
    dockerOk("rm", "-f", names.other)

    const shown = cli(["discard", "--dry-run"])
    expect(shown.code, shown.stderr).toBe(0)
    const code = / --confirm ([0-9a-f]{12})/.exec(shown.stdout)![1]!
    const confirmation = {
      kind: "origin-discard",
      originId: ORIGIN_ID,
      owner: "Synthetic Owner",
      confirmedAt: new Date(Date.now() - 1_000).toISOString(),
    }
    expect(cli(["discard"]).stderr).toContain("Usage:")
    expect(cli(["discard", "--confirm", code]).stderr).toContain(
      "PORTFOLIO_ORIGIN_CONFIRMATION_FILE is not readable"
    )
    expect(cli(["discard", "--confirm", "000000000000"], { confirmation }).stderr).toContain(
      "confirmation code does not match"
    )
    expect(
      cli(["discard", "--confirm", code], {
        confirmation: { ...confirmation, kind: "restoration" },
      }).stderr
    ).toContain("has invalid fields: kind")
    expect(cli(["discard", "--confirm", code], { ...swapped, confirmation }).code).toBe(1)
    expect(digest(names.origin)).toBe(before)

    const discarded = cli(["discard", "--confirm", code], { confirmation })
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
    expect(cli(["discard", "--dry-run"]).stderr).toContain("already_discarded")
  }, 300_000)
})

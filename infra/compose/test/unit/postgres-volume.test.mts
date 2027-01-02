import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, describe, it } from "node:test"

import { POSTGRES_VOLUME } from "../../validate.mts"
import { runProcess } from "../helpers/alerting.mts"
import { FIXTURE_ENV } from "../helpers/compose.mts"
import { install, start } from "../helpers/product.mts"

const SCRIPT = resolve(import.meta.dirname, "../../postgres-volume.sh")

const VOLUME = "portfolio_postgres-data"
const IMAGE = "postgres:18-alpine@sha256:0"
// Whole identifiers, and the lines of the list.
const PRODUCT_ID = "a1".repeat(32)
const FOREIGN_ID = "0f".repeat(32)
const EXPECTED = `${PRODUCT_ID} product`
const FOREIGN = `${FOREIGN_ID} other`

// Result of the script with a stand-in docker and the Docker calls that it made.
const run = (
  directory: string,
  docker: string,
  mode: "before" | "all" | "running" = "before",
  volume = VOLUME,
  path = process.env.PATH ?? ""
) => {
  const program = join(directory, "docker")
  const calls = join(directory, "calls")
  rmSync(calls, { force: true })
  writeFileSync(program, `#!/bin/sh\necho "$@" >> ${calls}\n${docker}\n`)
  chmodSync(program, 0o755)
  return runProcess("sh", [SCRIPT, mode, program, "test", volume], { PATH: path })
}

// The behavior with a real Docker is in postgres-volume.integration.test.mts.
describe("name of the active PostgreSQL volume (T41)", () => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-volume-"))
  after(() => rmSync(directory, { recursive: true, force: true }))
  const check = (docker: string, volume?: string) => run(directory, docker, "before", volume)

  it("accepts the same names as the validator and refuses the others before calling Docker", async () => {
    for (const [name, valid] of [
      ["portfolio_postgres-data", true],
      ["portfolio-restored", true],
      ["portfolio-restored-2", true],
      [`portfolio-${"a".repeat(54)}`, true],
      [`portfolio-${"a".repeat(55)}`, false],
      ["portfolio-", false],
      ["portfolio", false],
      ["portfolio-Restored", false],
      ["portfolio-a_b", false],
      ["portfolio-a/../b", false],
      ["portfolio-a b", false],
      ["portfolio-a\nother", false],
      ["portfolio_postgres-data\n", false],
      ["portfolio_signoz-metadata-data", false],
      ["portfolio_signoz-clickhouse-data", false],
      ["other_postgres-data", false],
      ["--help", false],
      ["/var/lib/postgresql", false],
    ] as const) {
      assert.equal(POSTGRES_VOLUME.test(name), valid, JSON.stringify(name))
      rmSync(join(directory, "calls"), { force: true })
      const { status, stderr } = await check("", name)
      assert.equal(status, 1)
      const reason = valid ? /does not exist/ : /PORTFOLIO_POSTGRES_VOLUME must be/
      assert.match(stderr, reason, JSON.stringify(name))
      assert.equal(existsSync(join(directory, "calls")), valid, JSON.stringify(name))
    }
  })

  it("uses the current volume without the variable or with an empty one", async (t) => {
    const host = install(t)
    for (const value of [undefined, ""]) {
      host.environment = { ...FIXTURE_ENV }
      if (value === undefined) delete host.environment.PORTFOLIO_POSTGRES_VOLUME
      else host.environment.PORTFOLIO_POSTGRES_VOLUME = value
      for (const key of ["start", "reload"] as const) {
        const label = `${key} with ${JSON.stringify(value)}`
        const absent = await start(host, key, { volumes: ["portfolio-other"] })
        assert.equal(absent.status, 1, label)
        assert.match(absent.stderr, /: portfolio_postgres-data does not exist/, label)
        assert.equal(absent.used, undefined, `${label}: nothing started`)

        const { status, stderr, used, calls } = await start(host, key)
        assert.equal(status, 0, `${label}: ${stderr}`)
        // The one that was checked is the one that PostgreSQL mounts.
        assert.match(calls, /volume=portfolio_postgres-data /, label)
        assert.match(calls, /type=volume,src=portfolio_postgres-data,/, label)
        assert.equal(used?.volumes["postgres-data"]?.name, "portfolio_postgres-data", label)
      }
    }
  })

  it("needs the volume of the project that starts", async () => {
    for (const args of [
      [],
      ["before", "docker", "test"],
      ["before", "docker", "test", VOLUME, IMAGE],
      ["all", "docker", "test"],
      ["after", "docker", "test", VOLUME],
      ["reload", "docker", "test", VOLUME],
    ]) {
      const { status, stderr } = await runProcess("sh", [SCRIPT, ...args], {
        PATH: process.env.PATH,
      })
      assert.equal(status, 1, args.join(" "))
      assert.match(stderr, /postgres volume: usage/, args.join(" "))
    }
  })

  it("never accepts because a tool of the machine failed (T41)", async () => {
    const tools = join(directory, "tools")
    mkdirSync(tools)
    const listed = `case "$*" in *"volume ls"*) echo ${VOLUME};; *"ps "*) echo '${FOREIGN}';; esac`
    for (const code of [0, 1, 2]) {
      for (const tool of ["grep", "cut", "tr", "sed", "sort"]) {
        writeFileSync(join(tools, tool), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 })
      }
      const path = `${tools}:${process.env.PATH ?? ""}`
      const used = await run(directory, listed, "before", VOLUME, path)
      assert.equal(used.status, 1)
      assert.match(
        used.stderr,
        new RegExp(`is also used by a container to remove first: ${FOREIGN_ID}\\n$`)
      )
      const absent = await run(directory, "echo portfolio-other", "before", VOLUME, path)
      assert.equal(absent.status, 1)
      assert.match(absent.stderr, /does not exist/)
      const all = await run(directory, listed, "all", VOLUME, path)
      assert.deepEqual([all.status, all.stdout], [0, `${FOREIGN}\n`])
    }
  })

  it("refuses when Docker does not answer, at any step", async () => {
    const steps = ["volume ls", "ps --all"]
    for (const step of steps) {
      const { status, stderr } = await check(
        `case "$*" in *"${step}"*) exit 1;; *"volume ls"*) echo portfolio_postgres-data;; esac`
      )
      assert.equal(status, 1, step)
      assert.match(stderr, /^postgres volume: /, step)
    }
    const { status } = await check(
      'case "$*" in *"volume ls"*) echo portfolio_postgres-data;; esac'
    )
    assert.equal(status, 0)
    // It only reads. What looks inside the volume creates a container, so start-guard.py does it.
    const calls = readFileSync(join(directory, "calls"), "utf8").split("\n").filter(Boolean)
    assert.equal(calls.length, 2)
    assert.match(calls.join(), / volume ls .* ps --all /)
  })

  it("gives the containers of the volume, and only a list that came whole", async () => {
    const listed = `${EXPECTED}\n${FOREIGN}\n`
    for (const [mode, asked] of [
      ["all", "ps --all --no-trunc --filter"],
      ["running", "ps --no-trunc --filter"],
    ] as const) {
      const says = (out: string, status = 0) =>
        run(
          directory,
          `case "$*" in *"${asked} volume=${VOLUME} --format "*) printf '%s' '${out}'; echo SENTINEL >&2; exit ${status};; esac; exit 97`,
          mode
        )
      assert.deepEqual(await says(listed), { status: 0, stdout: listed, stderr: "" }, mode)
      const calls = readFileSync(join(directory, "calls"), "utf8").split("\n").filter(Boolean)
      assert.equal(calls.length, 1, "it only asks, and stops nothing")
      assert.deepEqual(await says(""), { status: 0, stdout: "", stderr: "" }, "an empty volume")
      for (const [name, out, status] of [
        ["a failure after the whole list", listed, 1],
        ["an empty line", "\n", 0],
        ["an empty line in the middle", `${EXPECTED}\n\n${FOREIGN}\n`, 0],
        ["a short identifier", `${FOREIGN_ID.slice(1)} other\n`, 0],
        ["another word", `${FOREIGN_ID} stranger\n`, 0],
        ["one more word", `${EXPECTED} other\n`, 0],
        ["a text", "SENTINEL\n", 0],
      ] as const) {
        const answer = await says(out, status)
        assert.deepEqual(answer, { status: 1, stdout: "", stderr: "" }, `${mode}: ${name}`)
      }
    }
  })
})

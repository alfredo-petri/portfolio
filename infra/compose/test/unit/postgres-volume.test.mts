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

// Result of the script with a stand-in docker and the Docker calls that it made.
const run = (
  directory: string,
  docker: string,
  mode: "before" | "after" = "before",
  volume = VOLUME,
  path = process.env.PATH ?? ""
) => {
  const program = join(directory, "docker")
  const calls = join(directory, "calls")
  rmSync(calls, { force: true })
  writeFileSync(program, `#!/bin/sh\necho "$@" >> ${calls}\n${docker}\n`)
  chmodSync(program, 0o755)
  const image = mode === "before" ? [IMAGE] : []
  return runProcess("sh", [SCRIPT, mode, program, "test", volume, ...image], { PATH: path })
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

  it("needs the volume and the image of the project that starts", async () => {
    for (const args of [
      [],
      ["before", "docker", "test", VOLUME],
      ["after", "docker", "test"],
      ["reload", "docker", "test", VOLUME, IMAGE],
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
    const user = "id-bad|intruder|//"
    const listed = `case "$*" in *"volume ls"*) echo ${VOLUME};; *"ps "*) echo '${user}';; esac`
    for (const code of [0, 1, 2]) {
      for (const tool of ["grep", "cut", "tr", "sed", "sort"]) {
        writeFileSync(join(tools, tool), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 })
      }
      const path = `${tools}:${process.env.PATH ?? ""}`
      const used = await run(directory, listed, "before", VOLUME, path)
      assert.equal(used.status, 1)
      assert.match(used.stderr, /is also used by a container to remove first: intruder/)
      const absent = await run(directory, "echo portfolio-other", "before", VOLUME, path)
      assert.equal(absent.status, 1)
      assert.match(absent.stderr, /does not exist/)
      const after = await run(
        directory,
        `case "$*" in *"ps "*) printf '%s\\n' 'id-pg|pg|portfolio/postgres/False' '${user}';; esac`,
        "after",
        VOLUME,
        path
      )
      assert.equal(after.status, 1)
      assert.match(after.stderr, /could not stop the unexpected container/)
    }
  })

  it("refuses when Docker does not answer, at any step", async () => {
    const steps = ["volume ls", "ps --all", "run --rm"]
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
    // The probe of the volume does not download the image of the server either.
    const calls = readFileSync(join(directory, "calls"), "utf8")
    assert.match(calls, / run --rm --pull never /)
    assert.doesNotMatch(calls, / pull [^n]| create /)
  })

  it("fails when the second list of containers does not arrive", async () => {
    const result = await run(
      directory,
      `case "$*" in
        *"ps --all --filter volume="*) printf '%s\\n' 'id-pg|pg|portfolio/postgres/False' 'id-bad|x|//';;
        *"ps --filter volume="*) exit 1;;
      esac`,
      "after"
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /could not stop the unexpected container/)
    assert.match(readFileSync(join(directory, "calls"), "utf8"), /stop id-pg/)
  })

  it("stops an unexpected container after the start and fails naming it", async () => {
    const expected = "id-pg|portfolio-postgres-1|portfolio/postgres/False"
    const foreign = "id-bad|intruder|//"
    const result = await run(
      directory,
      `case "$*" in
        *"ps --all --filter volume="*) printf '%s\\n' "${expected}" "${foreign}";;
        *"ps --filter volume="*) printf '%s\\n' "${expected}";;
      esac`,
      "after"
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /unexpected container\(s\).*intruder/)
    const calls = readFileSync(join(directory, "calls"), "utf8")
    assert.match(calls, /stop id-bad/)
    assert.doesNotMatch(calls, /stop id-pg/)
  })

  it("passes after the start when only the expected container mounts the volume", async () => {
    const result = await run(
      directory,
      `echo 'id-pg|portfolio-postgres-1|portfolio/postgres/False'`,
      "after"
    )
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(readFileSync(join(directory, "calls"), "utf8"), /stop /)
  })

  it("stops the expected container when an unexpected one cannot be stopped", async () => {
    const expected = "id-pg|portfolio-postgres-1|portfolio/postgres/False"
    const foreign = "id-bad|intruder|//"
    const result = await run(
      directory,
      `case "$*" in
        *"stop id-bad"*) exit 1;;
        *"ps --all --filter volume="*) printf '%s\\n' "${expected}" "${foreign}";;
        *"ps --filter volume="*) printf '%s\\n' "${expected}" "${foreign}";;
      esac`,
      "after"
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /could not stop the unexpected container/)
    const calls = readFileSync(join(directory, "calls"), "utf8")
    assert.match(calls, /stop id-bad/)
    assert.match(calls, /stop id-pg/)
  })

  it("says that the database stopped only when Docker confirms it", async () => {
    const expected = "id-pg|portfolio-postgres-1|portfolio/postgres/False"
    const foreign = "id-bad|intruder|//"
    const confirmed = /; the expected container was stopped too\n$/
    const unknown =
      /; the stop of the expected container was not confirmed, so PostgreSQL may still be running\n$/
    const done = join(directory, "asked")
    const before = `printf '%s\\n' "${expected}" "${foreign}"`
    // `stop` answers the stop of the database, and `list` the list that comes after it.
    for (const [name, stop, list, message] of [
      ["it stopped", "exit 0", `echo "${foreign}"`, confirmed],
      ["it was already stopped", "exit 1", `echo "${foreign}"`, confirmed],
      ["the stop failed", "exit 1", before, unknown],
      ["the stop says yes and it still runs", "exit 0", before, unknown],
      ["the list did not come", "exit 0", "exit 1", unknown],
      ["the list was cut", "exit 0", `echo "${expected}"; exit 1`, unknown],
    ] as const) {
      rmSync(done, { force: true })
      const result = await run(
        directory,
        `case "$*" in
          *"stop id-bad"*) exit 1;;
          *"stop id-pg"*) : > ${done}; ${stop};;
          *"ps "*) if [ -e ${done} ]; then ${list}; else ${before}; fi;;
        esac`,
        "after"
      )
      assert.equal(result.status, 1, name)
      assert.match(result.stderr, /could not stop the unexpected container/, name)
      assert.match(result.stderr, message, name)
      assert.match(readFileSync(join(directory, "calls"), "utf8"), /stop id-pg/, name)
    }
  })

  it("refuses after the start when the expected container is not unique", async () => {
    const result = await run(directory, `echo 'id-other|other|//'`, "after")
    assert.equal(result.status, 1)
    assert.match(result.stderr, /expected one portfolio\/postgres container/)
  })
})

import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, describe, it } from "node:test"

import { POSTGRES_VOLUME } from "../../validate.mts"
import { runProcess } from "../helpers/alerting.mts"

const SCRIPT = resolve(import.meta.dirname, "../../postgres-volume.sh")

// Result of the script with a stand-in docker and the Docker calls that it made.
const run = (
  directory: string,
  docker: string,
  args: readonly string[] = [],
  extra: Record<string, string> = {}
) => {
  const path = join(directory, "docker")
  const calls = join(directory, "calls")
  rmSync(calls, { force: true })
  writeFileSync(path, `#!/bin/sh\necho "$@" >> ${calls}\n${docker}\n`)
  chmodSync(path, 0o755)
  return runProcess("sh", [SCRIPT, ...args], {
    PATH: `${directory}:${process.env.PATH}`,
    ...extra,
  })
}

// The behavior with a real Docker is in postgres-volume.integration.test.mts.
describe("name of the active PostgreSQL volume (T41)", () => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-volume-"))
  after(() => rmSync(directory, { recursive: true, force: true }))
  const check = (docker: string, volume?: string) =>
    run(directory, docker, [], volume === undefined ? {} : { PORTFOLIO_POSTGRES_VOLUME: volume })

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

  it("uses the current volume without the variable or with an empty one", async () => {
    for (const value of [undefined, ""]) {
      assert.match((await check("", value)).stderr, /: portfolio_postgres-data does not exist/)
    }
  })

  it("refuses when Docker does not answer, at any step", async () => {
    const steps = ["volume ls", "ps --all", "config --images", "run --rm"]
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

  it("stops an unexpected container after the start and fails naming it", async () => {
    const expected = "id-pg|portfolio-postgres-1|portfolio/postgres/False"
    const foreign = "id-bad|intruder|//"
    const result = await run(
      directory,
      `case "$*" in
        *"ps --all --filter volume="*) printf '%s\\n' "${expected}" "${foreign}";;
        *"ps --filter volume="*) printf '%s\\n' "${expected}";;
      esac`,
      ["after"]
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
      ["after"]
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
      ["after"]
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /could not stop the unexpected container/)
    const calls = readFileSync(join(directory, "calls"), "utf8")
    assert.match(calls, /stop id-bad/)
    assert.match(calls, /stop id-pg/)
  })

  it("refuses after the start when the expected container is not unique", async () => {
    const result = await run(directory, `echo 'id-other|other|//'`, ["after"])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /expected one portfolio\/postgres container/)
  })
})

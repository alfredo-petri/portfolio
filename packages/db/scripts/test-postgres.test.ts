import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

const SCRIPT = fileURLToPath(new URL("./test-postgres.sh", import.meta.url))
const CONTAINER = "portfolio-test-pg-example"
const PASSWORD = "example-password-value"

// A stand-in for the Docker CLI: records every call and answers according to FAKE_DOCKER_MODE.
const FAKE_DOCKER = `#!/usr/bin/env sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
command="$3"
case "$FAKE_DOCKER_MODE:$command" in
  stopped:*) echo "Error: No such container: $4" >&2; exit 1 ;;
  running:port) echo "127.0.0.1:41234"; echo "[::1]:41234" ;;
  bad-port:port) echo "127.0.0.1:" ;;
  no-password:port) echo "127.0.0.1:41234" ;;
  taken-once:run) [ "$(grep -c ' run ' "$FAKE_DOCKER_LOG")" -gt 1 ] || {
    echo "listen tcp4 127.0.0.1:33290: bind: address already in use" >&2; exit 125; } ;;
  taken:run) echo "listen tcp4 127.0.0.1:33290: bind: address already in use" >&2; exit 125 ;;
  conflict:run) echo "Conflict. The container name is already in use by container 0123" >&2; exit 125 ;;
  taken-once:exec | *:rm) ;;
  taken-once:port) echo "127.0.0.1:41234" ;;
  running:inspect | taken-once:inspect) printf 'PATH=/usr/bin\\nPOSTGRES_PASSWORD=${PASSWORD}\\nPGDATA=/data\\n' ;;
  no-password:inspect) printf 'PATH=/usr/bin\\n' ;;
  *) echo "unexpected call" >&2; exit 99 ;;
esac
`

describe("test-postgres.sh", () => {
  let directory: string
  let log: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "portfolio-docker-"))
    log = join(directory, "calls.log")
    writeFileSync(log, "")
    const docker = join(directory, "docker")
    writeFileSync(docker, FAKE_DOCKER)
    chmodSync(docker, 0o755)
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  const run = (mode: string, command = "url") =>
    spawnSync("sh", [SCRIPT, command], {
      encoding: "utf8",
      env: {
        PATH: `${directory}:${process.env.PATH ?? ""}`,
        PORTFOLIO_DOCKER_CONTEXT: "example-context",
        PORTFOLIO_TEST_PG_CONTAINER: CONTAINER,
        FAKE_DOCKER_MODE: mode,
        FAKE_DOCKER_LOG: log,
      },
    })

  it("prints the connection URL of a running container using the explicit context", () => {
    const result = run("running")

    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`postgres://postgres:${PASSWORD}@127.0.0.1:41234/postgres\n`)
    expect(result.stderr).toBe("")
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      `--context example-context port ${CONTAINER} 5432/tcp`,
      `--context example-context inspect --format {{range .Config.Env}}{{println .}}{{end}} ${CONTAINER}`,
    ])
  })

  it("fails without printing a URL when the container is stopped", () => {
    const result = run("stopped")

    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain(`Container ${CONTAINER} does not publish PostgreSQL.`)
  })

  it("fails without printing a URL when Docker reports no valid port", () => {
    const result = run("bad-port")

    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("has no valid published port")
  })

  it("fails without printing a URL or secrets when the password is missing", () => {
    const result = run("no-password")

    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("has no PostgreSQL password")
    expect(result.stderr).not.toContain(PASSWORD)
  })
  const calls = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((call) => call.split(" ")[2])

  it("starts on another port when the chosen one is taken", () => {
    const result = run("taken-once", "start")

    expect(result).toMatchObject({
      status: 0,
      stdout: `postgres://postgres:${PASSWORD}@127.0.0.1:41234/postgres\n`,
      stderr: "",
    })
    expect(calls()).toEqual(["run", "rm", "run", "exec", "port", "inspect"])
  })

  it("gives up after five taken ports and shows the reason", () => {
    const result = run("taken", "start")

    expect(result).toMatchObject({ status: 1, stdout: "" })
    expect(result.stderr).toContain("address already in use")
    expect(calls().filter((call) => call === "run")).toHaveLength(5)
  })

  it("does not retry, or remove a container, on any other failure", () => {
    const result = run("conflict", "start")

    expect(result).toMatchObject({ status: 1, stdout: "" })
    expect(result.stderr).toContain("The container name is already in use")
    expect(calls()).toEqual(["run"])
  })
})

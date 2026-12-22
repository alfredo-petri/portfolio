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
  running:inspect) printf 'PATH=/usr/bin\\nPOSTGRES_PASSWORD=${PASSWORD}\\nPGDATA=/data\\n' ;;
  no-password:inspect) printf 'PATH=/usr/bin\\n' ;;
  *) echo "unexpected call" >&2; exit 99 ;;
esac
`

describe("test-postgres.sh url", () => {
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

  const run = (mode: string) =>
    spawnSync("sh", [SCRIPT, "url"], {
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
})

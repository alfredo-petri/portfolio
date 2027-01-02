import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it, vi } from "vitest"

import { redactSecrets, skipsBackupDrill } from "./testing/backup-drill.ts"

const SCRIPT = fileURLToPath(new URL("../scripts/backup-restore.sh", import.meta.url))
const DRILL_TIMEOUT_MS = 120_000
// Longer than the drill, so that a drill stopped by its own limit still reports its stderr.
const TEST_TIMEOUT_MS = DRILL_TIMEOUT_MS + 30_000

// `tamper` is SQL that the script runs on the restored database before comparing it.
const runDrill = (tamper?: string, env: NodeJS.ProcessEnv = {}) => {
  const tempRoot = mkdtempSync(resolve(tmpdir(), "portfolio-backup-test-"))
  try {
    const result = spawnSync("sh", tamper ? [SCRIPT, tamper] : [SCRIPT], {
      encoding: "utf8",
      env: { ...process.env, ...env, TMPDIR: tempRoot },
      timeout: DRILL_TIMEOUT_MS,
    })
    return {
      status: result.status,
      signal: result.signal,
      stderr: redactSecrets(result.stderr),
      stdout: result.stdout,
      leftovers: readdirSync(tempRoot),
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

// Puts a substitute in front of a command of the script. SHIM_RECORD tells it where to record that
// it ran. TMPDIR is relative and has a space and a literal `$`, all of them valid in a path.
const withShim = (
  command: string,
  source: string,
  check: (env: NodeJS.ProcessEnv, record: string) => void
) => {
  const root = mkdtempSync(resolve(tmpdir(), "portfolio shim $USER-"))
  const record = join(root, "record")
  writeFileSync(join(root, command), source, { mode: 0o755 })
  vi.stubEnv("TMPDIR", relative(process.cwd(), root))
  try {
    check({ PATH: `${root}:${process.env.PATH}`, SHIM_RECORD: record }, record)
  } finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
}

describe.skipIf(skipsBackupDrill(process.env))("CA22 backup and restore", () => {
  it(
    "dumps migrated synthetic data and restores it into a new isolated database",
    { timeout: TEST_TIMEOUT_MS },
    () => {
      const { stdout, ...outcome } = runDrill()

      expect(outcome).toEqual({ status: 0, signal: null, stderr: "", leftovers: [] })
      expect(stdout).toMatch(/backup-restore: OK/)
      for (const count of [
        "app.organization=1",
        "app.contact_message=3",
        "app.erasure_registry=1",
        "auth.user=1",
        "pgboss.job=1",
        "pgboss.queue=6",
        "pgboss.schedule=1",
      ]) {
        expect(stdout).toContain(count)
      }
      expect(stdout).toContain("rate_limit=unlogged,empty")
      expect(stdout).not.toContain("app.contact_rate_limit=")
      expect(stdout).toMatch(/migrations_hash=[0-9a-f]{32}/)
      expect(stdout).toMatch(/dump_bytes=[1-9][0-9]+/)
      expect(stdout).not.toMatch(/postgres(?:ql)?:\/\//)
      expect(stdout).not.toContain("portfolio-backup-password")

      const leftovers = spawnSync(
        "docker",
        [
          "--context",
          process.env.PORTFOLIO_DOCKER_CONTEXT ?? "",
          "ps",
          "-a",
          "--filter",
          "name=portfolio-backup-test-",
          "--format",
          "{{.Names}}",
        ],
        { encoding: "utf8" }
      )
      expect(leftovers.status).toBe(0)
      expect(leftovers.stdout.trim()).toBe("")
    }
  )

  // Rootless Docker picks the published port without seeing the ones in use on the host.
  it("tries another port when the chosen one is taken", { timeout: TEST_TIMEOUT_MS }, () => {
    withShim(
      "docker",
      `#!/bin/sh
PATH="\${PATH#*:}"
if [ "$3 $4" = "run -d" ] && [ ! -e "$SHIM_RECORD" ]; then
  : >"$SHIM_RECORD"
  echo "listen tcp4 127.0.0.1:33290: bind: address already in use" >&2
  exit 125
fi
exec docker "$@"
`,
      (env, refused) => {
        const result = runDrill(undefined, env)

        expect(existsSync(refused)).toBe(true)
        expect(result).toMatchObject({ status: 0, stderr: "", leftovers: [] })
      }
    )
  })

  // The session creates its files only after it opens its input. Here that input resolves through
  // the threads of the script's own process, so the script opens it and its background session
  // cannot, not even as root. The files are then never there unless the script made them.
  it(
    "does not count on the snapshot session to create the files it polls",
    { timeout: TEST_TIMEOUT_MS },
    () => {
      withShim(
        "mkfifo",
        `#!/bin/sh
set -eu
for path; do :; done
: >"$path.sink"
ln -s "/proc/self/task/$PPID/root$path.sink" "$path"
printf '%s' "$path" >"$SHIM_RECORD"
`,
        (env, intercepted) => {
          const { stderr, ...outcome } = runDrill(undefined, env)
          expect(outcome).toEqual({ status: 1, signal: null, stdout: "", leftovers: [] })
          expect(stderr).toContain("the backup login could not read the source snapshot")

          // Only the session complains, about its input. The script finds every file that it reads.
          const input = readFileSync(intercepted, "utf8")
          const fileErrors = stderr.split("\n").filter((line) => line.includes(dirname(input)))
          expect(fileErrors).toEqual([expect.stringContaining(input)])
        }
      )
    }
  )

  it.each([
    [
      "a queue job is missing",
      "delete from pgboss.job",
      /-pgboss\.job=1\n[^]*\+pgboss\.job=0\n[^]*restored counts differ from the source/,
    ],
    [
      "the purge schedule is missing",
      "delete from pgboss.schedule",
      /-pgboss\.schedule=1\n\+pgboss\.schedule=0\n[^]*restored counts differ from the source/,
    ],
    [
      "the rate limit table is missing",
      "drop table app.contact_rate_limit",
      /the restored rate limit table is missing/,
    ],
    [
      "the rate limit table is not empty",
      "insert into app.contact_rate_limit values (repeat('b', 64), 1, now())",
      /the restored rate limit table must be unlogged and empty/,
    ],
    [
      "the erasure trigger is missing",
      "drop trigger register_erasure on app.operation",
      /the restored database did not register a new erasure after the previous ones/,
    ],
    [
      "the erasure sequence starts over",
      "alter sequence app.erasure_registry_sequence restart",
      /erasure_registry_sequence_unique[^]*could not write an erasure to the restored database/,
    ],
    [
      "the rate limit table is logged",
      "alter table app.contact_rate_limit set logged",
      /the restored rate limit table must be unlogged and empty/,
    ],
  ])("fails when %s", { timeout: TEST_TIMEOUT_MS }, (_case, tamper, message) => {
    const result = runDrill(tamper)
    expect(result).toMatchObject({ status: 1, stdout: "", leftovers: [] })
    expect(result.stderr).toMatch(message)
  })
})

it("refuses to run without an explicit Docker context even when the integration suite is skipped", () => {
  const env = { ...process.env }
  delete env.PORTFOLIO_DOCKER_CONTEXT
  const result = spawnSync("sh", [SCRIPT], { encoding: "utf8", env })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("PORTFOLIO_DOCKER_CONTEXT")
})

import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"

import { captureLogUntilMarker } from "./server-log.ts"

const SCRIPT = fileURLToPath(new URL("../../scripts/test-postgres.sh", import.meta.url))

export type CommandResult = { status: number | null; stdout: string; stderr: string }

export type IsolatedCluster = {
  adminUrl: string
  // Runs a command inside the container, with the given variables only in its environment.
  exec: (command: string[], env?: Record<string, string>) => CommandResult
  // Everything the server has logged up to a marker that was causally emitted after those events.
  serverLogUntil: (marker: string) => Promise<string>
  stop: () => void
}

// Roles, passwords and the server log belong to the whole server, so tests that change or read them
// need one of their own. It has the same limits as the backup drill: an explicit Docker context.
export const startIsolatedCluster = (): IsolatedCluster => {
  const container = `portfolio-cluster-test-${randomBytes(6).toString("hex")}`
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT ?? ""
  const script = (action: "start" | "stop") =>
    spawnSync("sh", [SCRIPT, action], {
      encoding: "utf8",
      env: { ...process.env, PORTFOLIO_TEST_PG_CONTAINER: container },
    })
  const started = script("start")
  if (started.status !== 0) {
    script("stop")
    throw new Error(`The isolated PostgreSQL server did not start: ${started.stderr}`)
  }
  return {
    adminUrl: started.stdout.trim(),
    exec: (command, env = {}) => {
      const variables = Object.keys(env).flatMap((name) => ["-e", name])
      const { status, stdout, stderr } = spawnSync(
        "docker",
        ["--context", context, "exec", ...variables, container, ...command],
        { encoding: "utf8", env: { ...process.env, ...env } }
      )
      return { status, stdout, stderr }
    },
    serverLogUntil: (marker) =>
      captureLogUntilMarker(
        { command: "docker", args: ["--context", context, "logs", "--follow", container] },
        { marker }
      ),
    stop: () => void script("stop"),
  }
}

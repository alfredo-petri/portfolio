// Starts the versioned development Compose stack for real (T04): pinned PostgreSQL 18 on loopback,
// provisioned roles/migrations, API, worker and web with dev hot-reload watches, and a second
// start that preserves the database schema, data and named volume.
import assert from "node:assert/strict"
import { join, resolve } from "node:path"
import { createServer } from "node:net"
import { describe, it } from "node:test"

import { compose, docker, uniqueName } from "../helpers/fixture.mts"

const ROOT = resolve(import.meta.dirname, "../../../..")
const COMPOSE = join(ROOT, "infra/compose/compose.development.yml")

const freePort = (): Promise<number> =>
  new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })

const fetchStatus = async (url: string): Promise<number | undefined> => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) })
    await response.arrayBuffer()
    return response.status
  } catch {
    return undefined
  }
}

const waitStatus = async (url: string, expected: number, timeoutMs = 120_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if ((await fetchStatus(url)) === expected) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${url} -> ${expected}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 500))
  }
}

const waitInit = async (file: string, project: string, env: NodeJS.ProcessEnv): Promise<string> => {
  const deadline = Date.now() + 120_000
  for (;;) {
    const container = compose(file, project, ["ps", "-a", "-q", "init"], { env }).stdout.trim()
    if (container) {
      const state = docker(
        ["inspect", "--format", "{{.State.Status}}:{{.State.ExitCode}}", container],
        { allowFailure: true }
      ).stdout.trim()
      if (state === "exited:0") return container
      if (state.startsWith("exited:")) throw new Error(`init exited with ${state}`)
    }
    if (Date.now() > deadline) throw new Error("timed out waiting for development init")
    await new Promise((resolveWait) => setTimeout(resolveWait, 500))
  }
}

describe(
  "development Compose starts and preserves schema/volume on a second start (T04)",
  {
    timeout: 900_000,
  },
  () => {
    it("brings up PostgreSQL 18, roles/migrations, API, worker and web and keeps data on re-up", async () => {
      const ports = new Set<number>()
      while (ports.size < 3) ports.add(await freePort())
      const [postgresPort, apiPort, webPort] = [...ports]
      const project = uniqueName("dev")
      const env: NodeJS.ProcessEnv = {
        PORTFOLIO_DEV_POSTGRES_PORT: String(postgresPort),
        PORTFOLIO_DEV_API_PORT: String(apiPort),
        PORTFOLIO_DEV_WEB_PORT: String(webPort),
      }
      try {
        const first = compose(COMPOSE, project, ["up", "-d", "--remove-orphans"], {
          env,
          timeout: 800_000,
        })
        assert.equal(first.status, 0, `${first.stderr}\n${first.stdout}`)
        await waitInit(COMPOSE, project, env)
        await Promise.all([
          waitStatus(`http://127.0.0.1:${apiPort}/health/live`, 200),
          waitStatus(`http://127.0.0.1:${apiPort}/health/ready`, 200),
          waitStatus(`http://127.0.0.1:${webPort}/`, 200),
        ])

        const postgresContainer = compose(COMPOSE, project, ["ps", "-q", "postgres"], {
          env,
        }).stdout.trim()
        const apiContainer = compose(COMPOSE, project, ["ps", "-q", "api"], { env }).stdout.trim()
        const workerContainer = compose(COMPOSE, project, ["ps", "-q", "worker"], {
          env,
        }).stdout.trim()
        const webContainer = compose(COMPOSE, project, ["ps", "-q", "web"], { env }).stdout.trim()
        for (const container of [postgresContainer, apiContainer, workerContainer, webContainer]) {
          assert.ok(container, "expected running development service container")
          const published = docker(["port", container], { allowFailure: true })
            .stdout.split("\n")
            .filter((line) => line.trim().length > 0)
          if (
            container === apiContainer ||
            container === webContainer ||
            container === postgresContainer
          ) {
            assert.ok(
              published.every((line) => /-> (?:127\.0\.0\.1|\[::1\]):\d+$/.test(line)),
              `development ports must bind only loopback: ${published.join(", ")}`
            )
          } else {
            assert.deepEqual(published, [], "worker must not publish ports")
          }
        }
        const workerReady = docker(
          [
            "exec",
            workerContainer,
            "node",
            "--input-type=module",
            "-e",
            `const response = await fetch("http://127.0.0.1:9464/health/ready"); process.exit(response.status === 200 ? 0 : 1)`,
          ],
          { allowFailure: true }
        )
        assert.equal(workerReady.status, 0, workerReady.stderr)

        const query = (sql: string): string =>
          docker([
            "exec",
            postgresContainer,
            "psql",
            "-U",
            "postgres",
            "-d",
            "portfolio",
            "-Atc",
            sql,
          ]).stdout.trim()
        const migrations = query("select count(*) from drizzle.__drizzle_migrations")
        const volume = docker([
          "inspect",
          "--format",
          '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}',
          postgresContainer,
        ]).stdout.trim()
        assert.ok(volume, "development postgres must use a named volume")
        query("create table public.dev_probe (id integer); insert into public.dev_probe values (1)")
        const volumeCreated = docker([
          "volume",
          "inspect",
          "--format",
          "{{.CreatedAt}}",
          volume,
        ]).stdout.trim()

        const second = compose(COMPOSE, project, ["up", "-d", "--remove-orphans"], {
          env,
          timeout: 300_000,
        })
        assert.equal(second.status, 0, `${second.stderr}\n${second.stdout}`)
        const secondInit = await waitInit(COMPOSE, project, env)
        assert.ok(secondInit)
        assert.equal(query("select count(*) from drizzle.__drizzle_migrations"), migrations)
        assert.equal(query("select count(*) from public.dev_probe"), "1")
        assert.equal(
          docker(["volume", "inspect", "--format", "{{.CreatedAt}}", volume]).stdout.trim(),
          volumeCreated
        )
        await waitStatus(`http://127.0.0.1:${apiPort}/health/ready`, 200)
        await waitStatus(`http://127.0.0.1:${webPort}/`, 200)
      } finally {
        compose(COMPOSE, project, ["down", "-v", "--remove-orphans", "--rmi", "local"], {
          env,
          allowFailure: true,
          timeout: 120_000,
        })
      }
    })
  }
)

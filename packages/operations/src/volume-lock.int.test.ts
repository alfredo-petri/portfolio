import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { DOCKER_DEADLINE, runGroup } from "./testing/processes.ts"
import { boundLines, releaseOf } from "./testing/runbook-release.ts"
import { readRunbook } from "./testing/runbook.ts"

const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const LOCK = "/usr/local/libexec/portfolio/postgres-lock.sh"
const CONTEXT = process.env.PORTFOLIO_DOCKER_CONTEXT ?? "missing"

// The function of the guide that starts the restored database, against real PostgreSQL 18 servers and
// the versioned lock of the volume.
describe("lock of the restored volume (Spec 004, 8.2, T41)", () => {
  const id = randomUUID().slice(0, 8)
  const restored = `portfolio-p3x-${id}`
  const stack = `portfolio-p3x-${id}-stack`
  let root: string
  let postgres: string

  const bash = (command: string) =>
    runGroup("bash", ["-euc", `. "$SCRIPT"\n${command}`], {
      timeout: 120_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, SCRIPT: join(root, "script.sh") },
    })
  const docker = (...args: string[]) =>
    spawnSync("docker", ["--context", CONTEXT, ...args], {
      encoding: "utf8",
      ...DOCKER_DEADLINE,
    })
  const dockerOk = (...args: string[]): string => {
    const result = docker(...args)
    expect(result.status, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  const startRestored = async (): Promise<void> => {
    const started = await bash("start_restored")
    expect(started.status, started.stderr).toBe(0)
  }
  const isReady = (name: string): boolean =>
    docker("exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres").status === 0
  const until = (what: string, done: () => boolean): void => {
    for (let attempt = 0; !done(); attempt += 1) {
      if (attempt > 120) throw new Error(`timed out: ${what}`)
      spawnSync("sleep", ["0.5"])
    }
  }
  const sql = (name: string, text: string): string =>
    dockerOk("exec", name, "psql", "-U", "postgres", "-d", "portfolio", "-Atc", text)
  const holder = (name: string): string =>
    `already in use by container ${dockerOk("inspect", "--format", "{{.Id}}", name).slice(0, 12)}`
  // The `postgres` service of the stack: the entrypoint, the mount and the volume of the Compose file.
  const stackArguments = (name: string): string[] => [
    ...["--name", name, "--network", "none", "--memory", "512m"],
    ...["--env-file", join(root, "keys/pg.env"), "--entrypoint", "/bin/sh"],
    ...["--mount", `type=bind,src=${ROOT}infra/compose/postgres-lock.sh,dst=${LOCK},readonly`],
    ...["-v", `${restored}:/var/lib/postgresql`, postgres, LOCK, "postgres"],
  ]

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "portfolio-volume-lock-"))
    mkdirSync(join(root, "keys"))
    writeFileSync(
      join(root, "keys/pg.env"),
      `POSTGRES_PASSWORD=${randomUUID()}\nPOSTGRES_DB=portfolio\n`,
      { mode: 0o600 }
    )
    const guide = readFileSync(join(ROOT, "aicontext/infraestrutura.md"), "utf8")
    const block = readRunbook(guide).sh[0]!
    let script = block.slice(block.indexOf("<<'VARS'\n") + 9, block.lastIndexOf("\nVARS"))
    postgres = /^PG_IMAGE='(.+)'$/m.exec(script)![1]!
    for (const [from, to] of [
      [/^CTX=\S+/m, `CTX=${CONTEXT}`],
      [/^WORK=\S+/m, `WORK=${join(root, "work")}`],
      [/^KEYS=\S+/m, `KEYS=${join(root, "keys")}`],
      [/^NEW=\S+/m, `NEW=${restored}`],
      [/^RELEASE_SHA256=.*/m, `RELEASE_SHA256=${releaseOf("chosen").digest}`],
      ["src=/opt/portfolio/", `src=${ROOT}`],
      // Only what this machine lends to a test.
      ["  dk run -d --name", "  dk run -d --memory 512m --name"],
    ] as const) {
      expect(script).toMatch(from)
      script = script.replace(from, to)
    }
    writeFileSync(join(root, "script.sh"), `${script}\n`)
    // A whole reservation, or the script would not go on.
    const endpoint = dockerOk(
      "context",
      "inspect",
      "--format",
      "{{.Endpoints.docker.Host}}",
      CONTEXT
    )
    const lines = [id, "portfolio_postgres-data no created", `${endpoint} - /none`]
    writeFileSync(join(root, "work.id"), `${lines.join("\n")}\n${boundLines(endpoint)}`)
    writeFileSync(join(root, "work.manifest"), releaseOf("chosen").manifest)
    const compose = readFileSync(join(ROOT, "infra/compose/compose.production.yml"), "utf8")
    const service = /^ {2}postgres:\n(?: {4}.*\n|\n)+/m.exec(compose)![0]
    expect(service).toContain(`entrypoint:\n      - /bin/sh\n      - ${LOCK}\n`)
    dockerOk("network", "create", "--internal", restored)
    dockerOk("volume", "create", restored)
  })
  afterAll(() => {
    docker("rm", "-f", "-v", restored, stack)
    docker("volume", "rm", restored)
    docker("network", "rm", restored)
    rmSync(root, { recursive: true, force: true })
  })

  it("keeps the server of the stack out while the restored database runs", async () => {
    await startRestored()
    until("the restored database", () => isReady(restored))
    sql(restored, "create table marker as select 'restored' as name")
    const rival = docker("run", "--rm", ...stackArguments(stack))
    expect(rival.status).toBe(1)
    expect(rival.stderr).toContain(`postgres volume: ${holder(restored)}`)
    expect(sql(restored, "insert into marker values ('after') returning name")).toContain("after")
  }, 180_000)

  it("keeps the restored database out while the stack uses its volume, and back in later", async () => {
    // Step 8 of the guide: the container goes away and the volume becomes the one of the stack.
    dockerOk("stop", restored)
    dockerOk("rm", restored)
    dockerOk("run", "-d", ...stackArguments(stack))
    until("the server of the stack", () => isReady(stack))
    expect(sql(stack, "select count(*) from marker")).toBe("2")

    // Docker starts the container again and again, and each time the lock refuses it.
    await startRestored()
    const refusals = (): number => {
      const { stdout, stderr } = docker("logs", restored)
      return `${stdout}${stderr}`.split(`postgres volume: ${holder(stack)}`).length - 1
    }
    until("two refusals", () => refusals() >= 2)
    const { stdout, stderr } = docker("logs", restored)
    expect(`${stdout}${stderr}`).not.toMatch(/starting PostgreSQL|initdb/)
    expect(isReady(restored)).toBe(false)
    expect(sql(stack, "insert into marker values ('kept') returning name")).toContain("kept")

    // A crash of the holder leaves the file but not the lock.
    dockerOk("kill", stack)
    dockerOk("rm", stack)
    until("the restored database", () => isReady(restored))
    expect(sql(restored, "select count(*) from marker")).toBe("3")
  }, 180_000)
})

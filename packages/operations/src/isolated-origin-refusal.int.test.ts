import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { connect, createServer, type AddressInfo, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, inject, it } from "vitest"

import { ManualClock } from "./clock.ts"
import { acquireOperationLock } from "./lock.ts"
import { registerIsolatedOrigin } from "./origin-isolation.ts"
import { runGroup } from "./testing/processes.ts"

const ORIGIN_ID = "origin-refusal"
const DAY = 24 * 60 * 60 * 1000
type Verb = "discard" | "recover"
const VERBS: readonly Verb[] = ["discard", "recover"]
const ACTION = { discard: "origin.discard", recover: "origin.identity" } as const

// The real CLI, with an origin of its own and the databases that it may meet. What it refuses before
// the API acts is recorded by itself; the container test has the whole path.
describe("refused attempts on an isolated origin (Spec 004, 8.2, T41)", () => {
  let root: string
  let state: string
  let servers: Server[]
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "portfolio-origin-refusal-"))
    state = join(root, "state")
    servers = []
    for (const name of ["origin", "active"]) {
      mkdirSync(join(root, name))
      writeFileSync(join(root, name, "data"), name)
    }
    await registerIsolatedOrigin({
      directory: state,
      originId: ORIGIN_ID,
      targetPath: join(root, "origin"),
      activeTargetPath: join(root, "active"),
      clock: new ManualClock(Date.now() - DAY),
      switchedAt: new Date(Date.now() - 2 * DAY),
    })
  })
  afterEach(async () => {
    for (const server of servers) await new Promise((resolve) => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  })

  const listen = async (server: Server): Promise<number> => {
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    return (server.address() as AddressInfo).port
  }
  // An address where nothing listens any more.
  const nobody = async (): Promise<string> => {
    const server = createServer()
    const port = await listen(server)
    await new Promise((resolve) => servers.pop()!.close(resolve))
    return `postgres://portfolio_backup:SENTINEL-password@127.0.0.1:${port}/SENTINEL`
  }
  // The real PostgreSQL, until somebody asks it for the time.
  const withoutClock = async (): Promise<string> => {
    const url = new URL(inject("adminDatabaseUrl"))
    const server = createServer((client) => {
      const database = connect(Number(url.port), url.hostname)
      const end = (): void => void (client.destroy(), database.destroy())
      for (const socket of [client, database]) socket.on("error", end).on("close", end)
      client.on("data", (bytes) => {
        if (bytes.includes("clock_timestamp")) end()
        else database.write(bytes)
      })
      database.pipe(client)
    })
    url.port = String(await listen(server))
    url.hostname = "127.0.0.1"
    return url.toString()
  }

  const confirmationOf = (verb: Verb, change: object = {}) => ({
    ...{ kind: verb === "discard" ? "origin-discard" : "origin-identity", originId: ORIGIN_ID },
    ...{
      owner: "SENTINEL owner@example.com",
      confirmedAt: new Date(Date.now() - DAY).toISOString(),
    },
    ...change,
  })
  const cli = async (
    verb: Verb | "status",
    args: string[],
    {
      database = inject("adminDatabaseUrl"),
      originId = ORIGIN_ID,
      confirmation = (verb === "status" ? null : confirmationOf(verb)) as object | string | null,
    } = {}
  ) => {
    const path = join(root, "confirmation.json")
    rmSync(path, { force: true })
    if (confirmation !== null) {
      const text = typeof confirmation === "string" ? confirmation : JSON.stringify(confirmation)
      writeFileSync(path, text, { mode: 0o600 })
    }
    const outcome = await runGroup(
      process.execPath,
      [
        "--conditions=development",
        fileURLToPath(new URL("./cli/isolated-origin.ts", import.meta.url)),
        ...[verb, ...args, "--origin-id", originId],
      ],
      {
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          DATABASE_URL: database,
          PORTFOLIO_ORIGIN_STATE_DIRECTORY: state,
          PORTFOLIO_ACTIVE_DATA_PATH: join(root, "active"),
          PORTFOLIO_ORIGIN_CONFIRMATION_FILE: path,
        },
      }
    )
    expect(`${outcome.stdout}${outcome.stderr}`).not.toContain("SENTINEL")
    return outcome
  }
  const EXECUTE = ["--confirm", "0123456789ab"]
  const auditPath = (): string => join(state, "audit.jsonl")
  const entries = (): Array<Record<string, unknown>> => {
    if (!existsSync(auditPath())) return []
    const text = readFileSync(auditPath(), "utf8")
    expect(text).not.toMatch(/SENTINEL|example\.com|0123456789ab/)
    return text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }
  const untouched = () => ({
    state: readFileSync(join(state, "origin.json"), "utf8"),
    origin: readdirSync(join(root, "origin")),
    names: readdirSync(root).filter((name) => name !== "confirmation.json"),
  })
  const undated = (verb: Verb) => ({
    action: ACTION[verb],
    originId: ORIGIN_ID,
    target: join(root, "origin"),
    decision: "denied",
    reason: "clock_unavailable",
    clock: "unavailable",
  })

  it.each(VERBS)("records a %s without an instant when there is no clock", async (verb) => {
    const before = untouched()
    let attempts = 0
    for (const database of [await nobody(), await withoutClock()]) {
      const refused = await cli(verb, EXECUTE, { database })
      expect([refused.status, refused.stdout.includes("discarded")]).toEqual([1, false])
      expect(refused.stderr).toContain("isolated origin failed: clock_unavailable\n")
      attempts += 1
      // One entry for each attempt, and nothing in it that looks like an instant.
      expect(entries()).toEqual(Array.from({ length: attempts }, () => undated(verb)))
      expect(readFileSync(auditPath(), "utf8")).not.toMatch(/\d{4}-\d\d-\d\dT|occurredAt|At"/)
      expect(untouched()).toEqual(before)
    }
  })

  it.each(VERBS)("records nothing for the simulation of a %s", async (verb) => {
    const before = untouched()
    for (const database of [await nobody(), await withoutClock(), inject("adminDatabaseUrl")]) {
      const shown = await cli(verb, ["--dry-run"], { database })
      expect(shown.status).toBe(1)
      expect(existsSync(auditPath())).toBe(false)
      expect(untouched()).toEqual(before)
    }
  })

  // The second one is only for the name of the test: one reason may have more than one cause.
  it.each<readonly [Verb, string, string, string, Parameters<typeof cli>[2]]>([
    [
      "discard",
      "retention_period_not_elapsed",
      "retention_period_not_elapsed",
      "retention_period_not_elapsed",
      {},
    ],
    [
      "recover",
      "identity_already_recorded",
      "identity_already_recorded",
      "identity_already_recorded",
      {},
    ],
    [
      "discard",
      "origin_mismatch",
      "origin_mismatch",
      "origin_mismatch",
      { originId: "SENTINEL-other" },
    ],
    [
      "recover",
      "origin_mismatch",
      "origin_mismatch",
      "origin_mismatch",
      { originId: "SENTINEL-other" },
    ],
    [
      "discard",
      "confirmation_invalid, with invalid fields",
      "confirmation_invalid",
      "has invalid fields",
      { confirmation: { kind: "SENTINEL" } },
    ],
    [
      "recover",
      "confirmation_invalid",
      "confirmation_invalid",
      "is not valid JSON",
      { confirmation: "SENTINEL {" },
    ],
    [
      "discard",
      "confirmation_invalid, in a file that cannot be read",
      "confirmation_invalid",
      "is not readable",
      { confirmation: null },
    ],
  ])(
    "records a refused %s with the instant of the database: %s",
    async (verb, _, reason, said, how) => {
      const before = untouched()
      const from = Date.now()
      const refused = await cli(verb, EXECUTE, how)
      expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining(said)])
      const [entry, ...others] = entries()
      expect(others).toEqual([])
      const { occurredAt, confirmedAt, ...rest } = entry!
      expect(rest).toEqual({
        ...{ action: ACTION[verb], originId: ORIGIN_ID, target: join(root, "origin") },
        ...{ decision: "denied", reason },
      })
      // The container of the database runs on the clock of this host.
      expect(Math.abs(Date.parse(occurredAt as string) - from)).toBeLessThan(60_000)
      if (confirmedAt !== undefined) expect(Date.parse(confirmedAt as string)).toBeLessThan(from)
      expect(untouched()).toEqual(before)
    }
  )

  it.each(VERBS)("does not act on a %s when the refusal cannot be recorded", async (verb) => {
    const before = untouched()
    for (const database of [await nobody(), inject("adminDatabaseUrl")]) {
      for (const block of [
        () => mkdirSync(auditPath()),
        () => (writeFileSync(auditPath(), "kept\n"), chmodSync(auditPath(), 0o644)),
      ]) {
        block()
        const refused = await cli(verb, EXECUTE, { database })
        expect(refused.status).toBe(1)
        expect(refused.stderr).toContain("isolated origin failed: refusal_not_audited\n")
        expect(untouched()).toEqual(before)
        rmSync(auditPath(), { recursive: true })
      }
    }
  })

  it.each(VERBS)("records a %s that could not inspect the origin", async (verb) => {
    const path = join(state, "origin.json")
    const recorded = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    // A file where the path of the origin needs a directory.
    const targetPath = join(root, "origin", "data", "origin")
    const { targetDev: _dev, targetIno: _ino, ...legacy } = recorded
    writeFileSync(
      path,
      JSON.stringify({ ...legacy, targetPath, discardAfter: recorded.switchedAt })
    )
    const before = untouched()
    expect((await cli(verb, ["--dry-run"])).status).toBe(1)
    expect(entries()).toEqual([])
    expect((await cli(verb, EXECUTE)).status).toBe(1)
    expect(entries()).toMatchObject([
      { action: ACTION[verb], target: targetPath, reason: "origin_inspection_failed" },
    ])
    expect(untouched()).toEqual(before)
  })

  // What the guide asks before it removes the volume: the state and the audit, each by itself.
  describe("the proof that the origin was discarded", () => {
    const AT = "2026-12-20T10:00:00.000Z"
    const PROVED = `discard proved: ${ORIGIN_ID}`
    const removed = (change: object = {}) => ({
      ...{ action: "origin.discard", originId: ORIGIN_ID, target: join(root, "origin") },
      ...{ decision: "allowed", confirmedAt: AT, occurredAt: AT, result: "removed", ...change },
    })
    const write = (change: object, lines: object[]): void => {
      const path = join(state, "origin.json")
      const recorded = JSON.parse(readFileSync(path, "utf8")) as object
      writeFileSync(path, JSON.stringify({ ...recorded, ...change }))
      rmSync(auditPath(), { force: true })
      const text = lines.map((line) => `${JSON.stringify(line)}\n`).join("")
      if (lines.length > 0) writeFileSync(auditPath(), text, { mode: 0o600 })
    }
    const prove = async () => {
      const before = [untouched(), existsSync(auditPath()) && readFileSync(auditPath(), "utf8")]
      const { status, stdout, stderr } = await cli("status", ["--discarded"])
      expect([untouched(), existsSync(auditPath()) && readFileSync(auditPath(), "utf8")]).toEqual(
        before
      )
      expect(stdout.split("\n").includes(PROVED)).toBe(status === 0)
      return { status, stderr }
    }

    it("needs the state and its own entry, whatever comes after it", async () => {
      write({ discardedAt: AT }, [removed()])
      expect(await prove()).toEqual({ status: 0, stderr: "" })
      const later = { occurredAt: "2026-12-21T10:00:00.000Z" }
      write({ discardedAt: AT }, [
        removed({ ...later, decision: "denied", reason: "target_in_use", result: undefined }),
        removed(),
        removed({ ...later, decision: "denied", reason: "already_discarded", result: undefined }),
        undated("discard"),
      ])
      expect(await prove()).toEqual({ status: 0, stderr: "" })
      // Following an origin does not change: it is shown, and its audit with it.
      expect(await cli("status", [])).toMatchObject({ status: 0, stderr: "" })
    })

    it("is not there while the origin waits, or when the state was not written", async () => {
      const reason = "origin was not discarded"
      for (const lines of [[], [removed()]]) {
        write({ discardedAt: null }, lines)
        expect(await prove()).toEqual({ status: 1, stderr: expect.stringContaining(reason) })
        expect(await cli("status", [])).toMatchObject({ status: 0, stderr: "" })
      }
      write({ discardedAt: null, discardAfter: AT, switchedAt: AT }, [removed()])
      expect((await prove()).status).toBe(1)
    })

    it.each<readonly [string, () => object[]]>([
      ["there is no audit", () => []],
      ["another origin", () => [removed({ originId: "origin-other" })]],
      ["another target", () => [removed({ target: "/elsewhere" })]],
      ["another instant", () => [removed({ occurredAt: "2026-12-20T10:00:00.001Z" })]],
      ["another action", () => [removed({ action: "origin.identity" })]],
      ["a refusal", () => [removed({ decision: "denied" })]],
      ["a failure", () => [removed({ result: "failed" })]],
      ["an attempt without a clock", () => [undated("discard")]],
      ["the words in another field", () => [removed({ result: "failed", reason: PROVED })]],
    ])("is not there with a state that the audit does not confirm: %s", async (_, lines) => {
      write({ discardedAt: AT }, lines())
      expect(await prove()).toEqual({
        status: 1,
        stderr: expect.stringContaining("origin discard is not proved by its audit"),
      })
      const shown = await cli("status", [])
      expect([shown.status, shown.stdout]).toEqual([
        0,
        expect.stringContaining("discard audited: no\n"),
      ])
    })

    it("does not come from the words of a path", async () => {
      write({ targetPath: join(root, `x\n${PROVED}\n`) }, [])
      expect((await prove()).status).toBe(1)
    })

    it("is only a question of the status", async () => {
      for (const verb of VERBS) {
        const refused = await cli(verb, ["--dry-run", "--discarded"])
        expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining("Usage:")])
      }
    })
  })

  it("records nothing without the lock, or without a state that it can trust", async () => {
    const database = await nobody()
    const lock = await acquireOperationLock(state)
    try {
      expect((await cli("discard", EXECUTE, { database })).stderr).toContain("already running")
    } finally {
      lock.release()
    }
    chmodSync(join(state, "origin.json"), 0o644)
    const untrusted = await cli("discard", EXECUTE, { database })
    expect([untrusted.status, untrusted.stderr]).toEqual([
      1,
      expect.stringContaining("origin state permissions are too broad"),
    ])
    expect(existsSync(auditPath())).toBe(false)
  })
})

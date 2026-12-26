import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, it } from "node:test"

import {
  activeSlotOf,
  assertPromotionAllowed,
  DEPLOYMENT_LOCK_UNAVAILABLE,
  DEPLOYMENT_LOCKED,
  LATE_COMMAND_RUNNING,
  OrchestratorError,
  PROMOTION_BLOCKED_BY_DRAINING,
  parseActiveSlotFromUpstreams,
  renderUpstreams,
  STATE_CORRUPT,
  STATE_MISSING,
  StateStore,
  type ServiceState,
} from "../../state.mts"
import { stressLock } from "../helpers/lock-stress.mts"

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const storeIn = (clock?: { now: () => Date }) => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
  directories.push(directory)
  return new StateStore({ directory, ...(clock ? { clock } : {}) })
}

const stateWith = (overrides: Partial<ServiceState["slots"]["a"]> = {}): ServiceState => ({
  service: "api",
  slots: {
    a: {
      service: "api",
      slot: "a",
      state: "draining",
      digest: "sha256:old",
      generation: 1,
      containerId: "api-a-1",
      updatedAt: "2026-12-24T12:00:00.000Z",
      retireAttempts: 0,
      ...overrides,
    },
    b: {
      service: "api",
      slot: "b",
      state: "active",
      digest: "sha256:new",
      generation: 2,
      containerId: "api-b-2",
      updatedAt: "2026-12-24T12:00:01.000Z",
      retireAttempts: 0,
    },
  },
})

describe("slot state machine (T15/T32/T43)", () => {
  it("fails first: refuses a promotion while another slot is draining", () => {
    assert.throws(
      () => assertPromotionAllowed(stateWith(), { kind: "promotion", targetSlot: "a" }),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === PROMOTION_BLOCKED_BY_DRAINING
    )
  })

  it("permits a rollback that reactivates the previous live slot while draining", () => {
    assert.doesNotThrow(() =>
      assertPromotionAllowed(stateWith(), { kind: "rollback", targetSlot: "a" })
    )
  })

  it("refuses a rollback to a non-draining slot while the other slot is draining", () => {
    assert.throws(
      () => assertPromotionAllowed(stateWith(), { kind: "rollback", targetSlot: "b" }),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === PROMOTION_BLOCKED_BY_DRAINING
    )
  })

  it("persists both slots in one atomic service state file with the injected clock", async () => {
    let now = new Date("2026-12-24T12:00:00.000Z")
    const store = storeIn({ now: () => now })
    await store.ensureService("web", {
      activeSlot: "a",
      activeDigest: "sha256:n-1",
      activeContainerId: "web-a-generation-7",
      generation: 7,
    })
    const raw = JSON.parse(readFileSync(join(store.directory, "web-state.json"), "utf8")) as {
      service: string
      slots: Record<string, Record<string, unknown>>
    }
    assert.equal(raw.service, "web")
    assert.equal(raw.slots["a"]?.["state"], "active")
    assert.equal(raw.slots["a"]?.["generation"], 7)
    assert.equal(raw.slots["a"]?.["digest"], "sha256:n-1")
    assert.equal(raw.slots["a"]?.["updatedAt"], "2026-12-24T12:00:00.000Z")
    assert.deepEqual(raw.slots["b"], {
      service: "web",
      slot: "b",
      state: "retired",
      digest: null,
      generation: 0,
      containerId: null,
      updatedAt: "2026-12-24T12:00:00.000Z",
      retireAttempts: 0,
    })
    const state = await store.readService("web")
    assert.equal(activeSlotOf(state), "a")

    now = new Date("2026-12-24T12:01:00.000Z")
    await store.saveService({
      service: "web",
      slots: {
        ...state.slots,
        a: { ...state.slots.a, state: "draining", updatedAt: now.toISOString() },
        b: { ...state.slots.b, state: "active", generation: 8, updatedAt: now.toISOString() },
      },
    })
    const reloaded = await store.readService("web")
    assert.equal(reloaded.slots.a.state, "draining")
    assert.equal(reloaded.slots.b.generation, 8)
    assert.equal(reloaded.slots.b.updatedAt, "2026-12-24T12:01:00.000Z")
  })

  it("leaves the previous coherent state intact when an atomic write fails", async () => {
    let fail = false
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const store = new StateStore({
      directory,
      beforeWrite: () => {
        if (fail) throw new Error("ENOSPC")
      },
    })
    await store.ensureService("api", {
      activeSlot: "a",
      activeDigest: "sha256:old",
      activeContainerId: "api-a-real",
      generation: 3,
    })
    const before = await store.readService("api")
    fail = true
    await assert.rejects(
      () =>
        store.saveService({
          service: "api",
          slots: {
            a: { ...before.slots.a, state: "draining" },
            b: { ...before.slots.b, state: "active", generation: 4 },
          },
        }),
      /ENOSPC/
    )
    const after = await store.readService("api")
    assert.equal(after.slots.a.state, "active")
    assert.equal(after.slots.b.state, "retired")
    assert.equal(after.slots.a.containerId, "api-a-real")
  })

  it("commits both slot records in one atomic write, never exposing a mixed state if a second write fails", async () => {
    let writes = 0
    let failSecond = false
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const store = new StateStore({
      directory,
      beforeWrite: () => {
        writes++
        if (failSecond && writes === 2) throw new Error("EIO")
      },
    })
    await store.ensureService("api", {
      activeSlot: "a",
      activeDigest: "sha256:old",
      activeContainerId: "api-a-real",
      generation: 3,
    })
    const before = await store.readService("api")
    writes = 0
    failSecond = true
    await store.saveService({
      service: "api",
      slots: {
        a: { ...before.slots.a, state: "draining" },
        b: { ...before.slots.b, state: "active", generation: 4, digest: "sha256:new" },
      },
    })
    assert.equal(writes, 1, "a service state transition must use one atomic file write")
    const after = await store.readService("api")
    assert.equal(after.slots.a.state, "draining")
    assert.equal(after.slots.b.state, "active")
    assert.equal(activeSlotOf(after), "b")
  })

  it("rejects missing or corrupt state instead of guessing a slot", async () => {
    const store = storeIn()
    await store.ensureService("api", { activeSlot: "a" })
    rmSync(join(store.directory, "api-state.json"))
    await assert.rejects(
      () => store.readService("api"),
      (error: unknown) => error instanceof OrchestratorError && error.code === STATE_MISSING
    )
    await store.ensureService("api", { activeSlot: "a" })
    writeFileSync(join(store.directory, "api-state.json"), "{not json")
    await assert.rejects(
      () => store.readService("api"),
      (error: unknown) => error instanceof OrchestratorError && error.code === STATE_CORRUPT
    )
  })

  it("holds one exclusive deployment lock at a time and releases it for the next operation", async () => {
    const store = storeIn()
    const release = await store.acquireLock("promote")
    await assert.rejects(
      () => store.acquireLock("promote"),
      (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
    )
    await release()
    const releaseAgain = await store.acquireLock("promote")
    await releaseAgain()
  })

  it("rejects two active slots and derives the initial active slot from upstreams", async () => {
    const store = storeIn()
    await store.ensureService("rum", { activeSlot: "a" })
    const state = await store.readService("rum")
    assert.throws(
      () =>
        assertPromotionAllowed(
          {
            service: "rum",
            slots: {
              a: { ...state.slots.a, state: "active" },
              b: { ...state.slots.b, state: "active" },
            },
          },
          { kind: "promotion", targetSlot: "a" }
        ),
      /exactly one active slot/
    )
    assert.equal(
      parseActiveSlotFromUpstreams(
        "upstream portfolio_web {\n    server unix:/run/portfolio/web/b.sock;\n}\n",
        "web"
      ),
      "b"
    )
    assert.throws(
      () => parseActiveSlotFromUpstreams("upstream portfolio_web { server 127.0.0.1:80; }", "web"),
      /does not define upstream/
    )
  })

  it("renders upstreams only from the unique active slot of each service", async () => {
    const store = storeIn()
    await store.ensureService("web", { activeSlot: "a" })
    await store.ensureService("api", { activeSlot: "b" })
    await store.ensureService("rum", { activeSlot: "a" })
    const content = renderUpstreams({
      web: await store.readService("web"),
      api: await store.readService("api"),
      rum: await store.readService("rum"),
    })
    assert.match(
      content,
      /upstream portfolio_web \{\n {4}server unix:\/run\/portfolio\/web\/a\.sock;/
    )
    assert.match(
      content,
      /upstream portfolio_api \{\n {4}server unix:\/run\/portfolio\/api\/b\.sock;/
    )
    assert.match(
      content,
      /upstream portfolio_rum \{\n {4}server unix:\/run\/portfolio\/rum\/a\.sock;/
    )
  })
})

describe("atomic state writes and abandoned deployment locks (round 2 items 5-7)", () => {
  it("keeps the previous state bytes intact when a write fails between the temporary file and rename", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const store = new StateStore({ directory })
    await store.ensureService("api", {
      activeSlot: "a",
      activeDigest: "sha256:old",
      activeContainerId: "api-a-real",
      generation: 3,
    })
    const before = await store.readService("api")
    const failing = new StateStore({
      directory,
      beforeRename: () => {
        throw new Error("injected failure before rename")
      },
    })
    await assert.rejects(
      () =>
        failing.saveService({
          service: "api",
          slots: {
            a: { ...before.slots.a, state: "draining" },
            b: { ...before.slots.b, state: "active", generation: 4, digest: "sha256:new" },
          },
        }),
      /injected failure before rename/
    )
    const after = await store.readService("api")
    assert.deepEqual(
      after,
      before,
      "previous state must survive a pre-rename failure byte for byte"
    )
    assert.deepEqual(
      readdirSync(directory).filter((entry) => entry.endsWith(".tmp")),
      [],
      "failed temporary state files must be cleaned"
    )
  })

  it("fails and keeps the previous state and include when the disk takes only part of a write", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const store = new StateStore({ directory: join(directory, "state") })
    for (const service of ["web", "api", "rum"] as const) {
      await store.ensureService(service, {
        activeSlot: "a",
        activeDigest: "sha256:old",
        activeContainerId: `${service}-a-real`,
        generation: 3,
      })
    }
    mkdirSync(join(directory, "portfolio"))
    const include = join(directory, "portfolio", "upstreams.conf")
    writeFileSync(include, "# previous include\n")
    const script = join(directory, "write.mts")
    const url = (path: string) =>
      JSON.stringify(pathToFileURL(join(import.meta.dirname, path)).href)
    writeFileSync(
      script,
      `import { NginxEdgeOrchestrator } from ${url("../../nginx.mts")}
import { StateStore } from ${url("../../state.mts")}
import { fakeEdgeRuntime, fakeNginxController } from ${url("../helpers/fakes.mts")}
const [root, target] = process.argv.slice(2)
const store = new StateStore({ directory: root + "/state" })
if (target === "state") {
  const { slots } = await store.readService("api")
  await store.saveService({ service: "api", slots: { ...slots, b: { ...slots.b, digest: "sha256:new" } } })
} else {
  const paths = {
    portfolioDir: root + "/portfolio",
    portfolioVirtualDir: "/etc/nginx/portfolio",
    activeIncludeName: "upstreams.conf",
    mainConfigPath: root + "/nginx.conf",
    candidateDir: root + "/candidate",
    candidateVirtualDir: "/etc/nginx/candidate",
  }
  const ms = 200
  const timing = { startupTimeoutMs: ms, reloadTimeoutMs: ms, generationTimeoutMs: ms, retireTimeoutMs: ms, alertAfterMs: ms }
  const { runtime } = fakeEdgeRuntime()
  const { controller } = fakeNginxController()
  await new NginxEdgeOrchestrator({ store, paths, runtime, controller, timing }).recover()
}
process.stdout.write("written")
`
    )
    const run = async (target: string, limit: number | "unlimited") => {
      const child = spawn("prlimit", [
        `--fsize=${limit}`,
        process.execPath,
        script,
        directory,
        target,
      ])
      let output = ""
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on("data", (chunk: string) => (output += chunk))
      }
      await once(child, "close")
      return output
    }
    const state = join(directory, "state", "api-state.json")
    for (const [target, path] of [
      ["state", state],
      ["include", include],
    ] as const) {
      const before = readFileSync(path)
      assert.match(await run(target, 200), /EFBIG/, target)
      assert.deepEqual(readFileSync(path), before, target)
      assert.equal(await run(target, "unlimited"), "written")
      assert.notDeepEqual(readFileSync(path), before, target)
    }
  })

  it("preserves coherence when directory fsync fails after the state rename", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const store = new StateStore({ directory })
    await store.ensureService("api", {
      activeSlot: "a",
      activeDigest: "sha256:old",
      activeContainerId: "api-a-real",
      generation: 3,
    })
    const before = await store.readService("api")
    const failing = new StateStore({
      directory,
      afterRename: () => {
        throw new Error("injected directory fsync failure")
      },
    })
    await assert.rejects(
      () =>
        failing.saveService({
          service: "api",
          slots: {
            a: { ...before.slots.a, state: "draining" },
            b: { ...before.slots.b, state: "active", generation: 4, digest: "sha256:new" },
          },
        }),
      /injected directory fsync failure/
    )
    const after = await store.readService("api")
    assert.deepEqual(after, before, "post-rename fsync failure must roll back or stay coherent")
  })

  it("recovers an abandoned deployment lock from a dead process, reboot or corrupt file and leaves no lock after failed creation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const store = new StateStore({ directory })
    const lockPath = join(directory, ".deploy.lock")
    const deadPid = 999999
    writeFileSync(
      lockPath,
      JSON.stringify({
        token: "dead-token",
        pid: deadPid,
        host: hostname(),
        purpose: "promote",
        at: "2026-12-24T12:00:00.000Z",
      }),
      { mode: 0o600 }
    )
    const releaseDead = await store.acquireLock("next")
    assert.equal(
      readdirSync(directory).filter((entry) => entry.startsWith(".deploy.lock")).length,
      1
    )
    await releaseDead()

    writeFileSync(
      lockPath,
      JSON.stringify({
        token: "old-boot",
        pid: process.pid,
        host: hostname(),
        bootId: "boot-from-before-reboot",
        pidStart: "1",
        purpose: "promote",
        at: "2026-12-24T12:00:00.000Z",
      }),
      { mode: 0o600 }
    )
    const releaseReboot = await store.acquireLock("next")
    await releaseReboot()

    writeFileSync(lockPath, "")
    const releaseCorrupt = await store.acquireLock("next")
    await releaseCorrupt()
    assert.equal(readdirSync(directory).includes(".deploy.lock"), false)

    chmodSync(directory, 0o500)
    try {
      await assert.rejects(() => store.acquireLock("cannot-create"))
      assert.equal(readdirSync(directory).includes(".deploy.lock"), false)
    } finally {
      chmodSync(directory, 0o700)
    }
    const release = await store.acquireLock("after-failure")
    await release()
  })

  it("rejects B with DEPLOYMENT_LOCKED when A recovers and acquires after B opened the lock and before B locks it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const lockPath = join(directory, ".deploy.lock")
    writeFileSync(
      lockPath,
      JSON.stringify({
        token: "dead-token",
        pid: 999999,
        host: hostname(),
        purpose: "promote",
        at: "2026-12-24T12:00:00.000Z",
      }),
      { mode: 0o600 }
    )
    const entered = Promise.withResolvers<undefined>()
    const gate = Promise.withResolvers<undefined>()
    const storeA = new StateStore({ directory })
    const storeB = new StateStore({
      directory,
      afterLockOpen: async () => {
        entered.resolve(undefined)
        await gate.promise
      },
    })
    const bAttempt = storeB.acquireLock("b")
    await entered.promise
    const releaseA = await storeA.acquireLock("a")
    gate.resolve(undefined)
    await assert.rejects(
      () => bAttempt,
      (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
    )
    const owner = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string }
    assert.equal(typeof owner.token, "string")
    assert.notEqual(owner.token, "dead-token")
    await assert.rejects(
      () => storeB.acquireLock("c"),
      (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
    )
    await releaseA()
    assert.equal(existsSync(lockPath), false)
  })

  it("lets only C win when A releases and C acquires while B is between opening and locking, and B never removes C's lock", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const lockPath = join(directory, ".deploy.lock")
    const entered = Promise.withResolvers<undefined>()
    const gate = Promise.withResolvers<undefined>()
    const store = new StateStore({ directory })
    const storeB = new StateStore({
      directory,
      afterLockOpen: async () => {
        entered.resolve(undefined)
        await gate.promise
      },
    })
    const releaseA = await store.acquireLock("a")
    const bAttempt = storeB.acquireLock("b")
    await entered.promise
    // A leaves, so there is no owner record (the old ENOENT window); C acquires before B goes on.
    await releaseA()
    assert.equal(existsSync(lockPath), false)
    const releaseC = await store.acquireLock("c")
    const ownerC = readFileSync(lockPath, "utf8")
    gate.resolve(undefined)
    await assert.rejects(
      () => bAttempt,
      (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
    )
    assert.equal(readFileSync(lockPath, "utf8"), ownerC, "B must not touch C's lock")
    await assert.rejects(
      () => store.acquireLock("d"),
      (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
    )
    await releaseC()
    await (
      await store.acquireLock("e")
    )()
  })

  it("stays exclusive while a release is in progress and makes a repeated release harmless", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const lockPath = join(directory, ".deploy.lock")
    const other = new StateStore({ directory })
    let refused: unknown
    const store = new StateStore({
      directory,
      beforeLockClose: async () => {
        assert.equal(existsSync(lockPath), false, "the record leaves before the lock is freed")
        refused = await other.acquireLock("during-release").then(
          () => undefined,
          (error: unknown) => error
        )
      },
    })
    const release = await store.acquireLock("a")
    await release()
    assert.ok(refused instanceof OrchestratorError && refused.code === DEPLOYMENT_LOCKED)
    const releaseNext = await other.acquireLock("next")
    // The first owner's descriptor number is free again and may belong to the next owner now.
    await release()
    await assert.rejects(
      () => other.acquireLock("third"),
      (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
    )
    await releaseNext()
  })

  it("refuses a live owner whose record is missing or corrupt and never fails a release because of the record", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const lockPath = join(directory, ".deploy.lock")
    const store = new StateStore({ directory })
    const release = await store.acquireLock("a")
    for (const tamper of [
      () => rmSync(lockPath),
      () => writeFileSync(lockPath, "{corrupt"),
      () => writeFileSync(lockPath, JSON.stringify({ pid: 999999, host: hostname() })),
    ]) {
      tamper()
      await assert.rejects(
        () => store.acquireLock("b"),
        (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
      )
    }
    chmodSync(directory, 0o500)
    try {
      await release()
    } finally {
      chmodSync(directory, 0o700)
    }
    await (
      await store.acquireLock("c")
    )()
  })

  it("keeps the lock file private, refuses a symlink in its place and fails closed without flock", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const store = new StateStore({ directory })
    const lockFile = join(directory, ".deploy.flock")
    writeFileSync(lockFile, "")
    chmodSync(lockFile, 0o644)
    await (
      await store.acquireLock("a")
    )()
    assert.equal(statSync(lockFile).mode & 0o777, 0o600, "another user must not be able to open it")
    const path = process.env.PATH
    process.env.PATH = directory
    try {
      await assert.rejects(
        () => store.acquireLock("b"),
        (error: unknown) =>
          error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCK_UNAVAILABLE
      )
    } finally {
      process.env.PATH = path
    }
    rmSync(lockFile)
    symlinkSync(join(directory, "elsewhere"), lockFile)
    await assert.rejects(() => store.acquireLock("c"), /ELOOP/)
    assert.equal(existsSync(join(directory, "elsewhere")), false)
  })

  it("frees the lock when the owner dies by SIGKILL, even while a child it started is still alive", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const moduleUrl = pathToFileURL(join(import.meta.dirname, "../../state.mts")).href
    const script = join(directory, "owner.mts")
    writeFileSync(
      script,
      `import { spawn } from "node:child_process"
import { StateStore } from "${moduleUrl}"
await new StateStore({ directory: process.argv[2] }).acquireLock("owner")
const child = spawn("sleep", ["30"], { stdio: "ignore", detached: true })
child.unref()
console.log(child.pid)
setInterval(() => {}, 1000)
`
    )
    const owner = spawn(process.execPath, [script, directory], {
      stdio: ["ignore", "pipe", "inherit"],
    })
    const [chunk] = (await once(owner.stdout, "data")) as [Buffer]
    const orphan = Number(chunk.toString("utf8").trim())
    const store = new StateStore({ directory })
    try {
      await assert.rejects(
        () => store.acquireLock("while-alive"),
        (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
      )
      owner.kill("SIGKILL")
      await once(owner, "close")
      process.kill(orphan, 0)
      assert.equal(existsSync(join(directory, ".deploy.lock")), true)
      await (
        await store.acquireLock("after-death")
      )()
    } finally {
      owner.kill("SIGKILL")
      process.kill(orphan, "SIGKILL")
    }
  })

  it("waits for the commands of a dead owner, and names them when they do not end in time", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const at = (name: string) => pathToFileURL(join(import.meta.dirname, "../..", name)).href
    const script = join(directory, "owner.mts")
    writeFileSync(
      script,
      `import { runProcess } from "${at("process.mts")}"
import { StateStore } from "${at("state.mts")}"
const release = await new StateStore({ directory: process.argv[2] }).acquireLock("owner")
const command = runProcess("sh", ["-c", "echo $$ > \\"$1\\"; sleep 60 & wait", "sh", process.argv[2] + "/pid"],
  { env: process.env, timeoutMs: Number(process.argv[3]), label: "sh" })
await command.catch(() => release())
`
    )
    const start = async (timeoutMs: number) => {
      rmSync(join(directory, "pid"), { force: true })
      const owner = spawn(process.execPath, [script, directory, String(timeoutMs)], {
        stdio: "ignore",
      })
      const closed = once(owner, "close")
      while (!existsSync(join(directory, "pid")) || !readFileSync(join(directory, "pid"), "utf8")) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      return { owner, closed, pid: Number(readFileSync(join(directory, "pid"), "utf8")) }
    }
    const refusal = async (): Promise<number[]> => {
      const store = new StateStore({ directory, lateCommandTimeoutMs: 300 })
      const error: unknown = await store.acquireLock("next").then(
        () => undefined,
        (caught: unknown) => caught
      )
      assert.ok(error instanceof OrchestratorError)
      assert.equal(error.code, LATE_COMMAND_RUNNING)
      const commands = error.details["commands"] as { pid: number; command: string }[]
      assert.ok(commands.some(({ command }) => command === "sleep 60"))
      return commands.map(({ pid }) => pid)
    }
    // Killed, or gave up at its limit and left a grandchild behind.
    for (const ending of ["killed", "gave up"] as const) {
      const { owner, closed, pid } = await start(ending === "killed" ? 60_000 : 300)
      if (ending === "killed") owner.kill("SIGKILL")
      await closed
      if (ending === "gave up") {
        // A command that timed out took its whole session: nothing holds the lock of the commands.
        const immediate = new StateStore({ directory, lateCommandTimeoutMs: 300 }).acquireLock(
          "next"
        )
        setTimeout(() => {
          try {
            process.kill(pid, "SIGKILL")
          } catch {
            // It already ended.
          }
        }, 300)
        await (
          await immediate
        )()
        continue
      }
      const pids = await refusal()
      assert.ok(pids.includes(pid))
      // The refusal frees the deployment lock.
      await refusal()
      const patient = new StateStore({ directory, lateCommandTimeoutMs: 20_000 }).acquireLock(
        "next"
      )
      setTimeout(() => {
        pids.forEach((entry) => {
          try {
            process.kill(entry, "SIGKILL")
          } catch {
            // It already ended.
          }
        })
      }, 300)
      await (
        await patient
      )()
    }
    assert.equal(statSync(join(directory, ".deploy.children.flock")).mode & 0o777, 0o600)
  })

  it("never overlaps owners while processes acquire and release continuously", async () => {
    const result = await stressLock({ processes: 4, acquisitions: 500 })
    assert.equal(result.overlaps, 0, JSON.stringify(result))
    assert.equal(result.acquisitions, 2_000)
  })

  it("keeps at most one owner across separate processes over stale locks and recovers if the recoverer dies", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-slot-state-"))
    directories.push(directory)
    const root = mkdtempSync(join(tmpdir(), "portfolio-slot-lock-procs-"))
    directories.push(root)
    const moduleUrl = pathToFileURL(join(import.meta.dirname, "../../state.mts")).href
    const rounds = 200
    const labels = ["a", "b", "c", "d"]
    const script = join(root, "worker.mts")
    writeFileSync(
      script,
      `import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { StateStore } from "${moduleUrl}"
const [dir, root, label] = process.argv.slice(2)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (path) => {
  while (!existsSync(path)) await delay(1)
}
const writeResult = (round, text) => {
  const path = join(root, "out", "result-" + round + "-" + label)
  writeFileSync(path + ".tmp", text)
  renameSync(path + ".tmp", path)
}
const store = new StateStore({ directory: dir })
mkdirSync(join(root, "out"), { recursive: true })
for (let round = 0; round < ${rounds}; round += 1) {
  writeFileSync(join(root, "out", "ready-" + round + "-" + label), "1")
  await waitFor(join(root, "out", "go-" + round))
  try {
    const release = await store.acquireLock("round-" + round)
    writeResult(round, "won")
    await waitFor(join(root, "out", "release-" + round))
    await release()
  } catch (error) {
    writeResult(round, "refused:" + (error && error.code ? error.code : String(error)))
  }
  writeFileSync(join(root, "out", "done-" + round + "-" + label), "1")
}
`
    )
    const children = labels.map((label) => {
      const child = spawn(process.execPath, [script, directory, root, label], {
        stdio: ["ignore", "ignore", "pipe"],
      })
      let stderr = ""
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const closed = once(child, "close").then(([code]) => {
        assert.equal(code, 0, stderr)
      })
      return { label, child, closed }
    })
    try {
      for (let round = 0; round < rounds; round += 1) {
        for (const { label } of children) {
          while (!existsSync(join(root, "out", `ready-${round}-${label}`))) {
            await new Promise<void>((resolveWait) => setTimeout(resolveWait, 1))
          }
        }
        writeFileSync(
          join(directory, ".deploy.lock"),
          JSON.stringify({
            token: `stale-${round}`,
            pid: 999999,
            host: hostname(),
            purpose: "promote",
            at: "2026-12-24T12:00:00.000Z",
          }),
          { mode: 0o600 }
        )
        writeFileSync(join(root, "out", `go-${round}`), "1")
        for (const { label } of children) {
          while (!existsSync(join(root, "out", `result-${round}-${label}`))) {
            await new Promise<void>((resolveWait) => setTimeout(resolveWait, 1))
          }
        }
        const results = labels.map((label) =>
          readFileSync(join(root, "out", `result-${round}-${label}`), "utf8")
        )
        assert.equal(
          results.filter((result) => result === "won").length,
          1,
          `round ${round} must have exactly one owner: ${results.join(",")}`
        )
        for (const result of results) {
          if (result !== "won")
            assert.match(result, /refused:DEPLOYMENT_LOCKED|refused:deployment_locked/)
        }
        writeFileSync(join(root, "out", `release-${round}`), "1")
        for (const { label } of children) {
          while (!existsSync(join(root, "out", `done-${round}-${label}`))) {
            await new Promise<void>((resolveWait) => setTimeout(resolveWait, 1))
          }
        }
      }
      for (const { closed } of children) await closed
    } finally {
      for (const { child } of children) {
        if (child.exitCode === null) child.kill("SIGKILL")
      }
      await Promise.allSettled(children.map(({ closed }) => closed))
    }

    const recoveryDir = mkdtempSync(join(tmpdir(), "portfolio-slot-lock-recoverer-"))
    directories.push(recoveryDir)
    writeFileSync(
      join(recoveryDir, ".deploy.lock"),
      JSON.stringify({
        token: "dead-recoverer-test",
        pid: 999999,
        host: hostname(),
        purpose: "promote",
        at: "2026-12-24T12:00:00.000Z",
      }),
      { mode: 0o600 }
    )
    const entered = join(recoveryDir, "reclaimer-entered")
    const recovererScript = join(recoveryDir, "recoverer.mts")
    writeFileSync(
      recovererScript,
      `import { writeFileSync } from "node:fs"
import { StateStore } from "${moduleUrl}"
const [dir, marker] = process.argv.slice(2)
const store = new StateStore({
  directory: dir,
  whileLockHeld: () => {
    writeFileSync(marker, "1")
    setInterval(() => {}, 1000)
    return new Promise(() => {})
  },
})
await store.acquireLock("recover")
`
    )
    const recoverer = spawn(process.execPath, [recovererScript, recoveryDir, entered], {
      stdio: ["ignore", "ignore", "inherit"],
    })
    while (!existsSync(entered)) {
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 1))
    }
    recoverer.kill("SIGKILL")
    const [, recovererSignal] = (await once(recoverer, "close")) as [number | null, string | null]
    assert.equal(recovererSignal, "SIGKILL")
    const store = new StateStore({ directory: recoveryDir })
    const release = await store.acquireLock("after-recoverer-death")
    await release()
    assert.equal(existsSync(join(recoveryDir, ".deploy.lock")), false)
  })
})

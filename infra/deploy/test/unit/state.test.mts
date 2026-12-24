import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import {
  activeSlotOf,
  assertPromotionAllowed,
  OrchestratorError,
  PROMOTION_BLOCKED_BY_DRAINING,
  parseActiveSlotFromUpstreams,
  renderUpstreams,
  STATE_CORRUPT,
  StateStore,
  type ServiceState,
} from "../../state.mts"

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

  it("persists each slot in its own atomic state file with the injected clock", async () => {
    let now = new Date("2026-12-24T12:00:00.000Z")
    const store = storeIn({ now: () => now })
    await store.ensureService("web", {
      activeSlot: "a",
      activeDigest: "sha256:n-1",
      activeContainerId: "web-a-generation-7",
      generation: 7,
    })
    const files = readFileSync(join(store.directory, "web-a.json"), "utf8")
    assert.match(files, /"state": "active"/)
    assert.match(files, /"generation": 7/)
    assert.match(files, /"digest": "sha256:n-1"/)
    assert.match(files, /"updatedAt": "2026-12-24T12:00:00.000Z"/)
    assert.deepEqual(
      JSON.parse(readFileSync(join(store.directory, "web-b.json"), "utf8")),
      JSON.parse(
        JSON.stringify({
          service: "web",
          slot: "b",
          state: "retired",
          digest: null,
          generation: 0,
          containerId: null,
          updatedAt: "2026-12-24T12:00:00.000Z",
          retireAttempts: 0,
        })
      )
    )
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

  it("rejects partial or corrupt state instead of guessing a slot", async () => {
    const store = storeIn()
    await store.ensureService("api", { activeSlot: "a" })
    rmSync(join(store.directory, "api-b.json"))
    await assert.rejects(
      () => store.readService("api"),
      (error: unknown) =>
        error instanceof OrchestratorError && error.message.includes("missing persistent state")
    )
    writeFileSync(join(store.directory, "api-b.json"), "{not json")
    await assert.rejects(
      () => store.readService("api"),
      (error: unknown) => error instanceof OrchestratorError && error.code === STATE_CORRUPT
    )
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

// Which running container may get the traffic (CA-40), on the model of Nginx. A promotion that dies
// between the reload and the state leaves the include on slot b and the state on slot a: from then on
// no slot is known to have the traffic, not even the recorded one.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it, type TestContext } from "node:test"

import type { EdgeSlotInstance } from "../../nginx.mts"
import {
  IMAGE_REFUSED,
  OrchestratorError,
  RECOVERY_REQUIRED,
  RECOVERY_SLOT_NOT_READY,
  STATE_CORRUPT,
  parseActiveSlotFromUpstreams,
} from "../../state.mts"
import { dockerCommands, wayOut } from "../helpers/guide.mts"
import { crash, createModelFixture, type ModelFixture } from "../helpers/model-fixture.mts"
import type { NginxModel } from "../helpers/nginx-model.mts"

const A = "api-a-g3"
const B = "api-b-g4"

const fixture = (t: TestContext) => createModelFixture((cleanup) => t.after(cleanup))

// The state says slot a, and the include and Nginx, slot b.
const divergent = async (t: TestContext) => {
  const f = await fixture(t)
  await crash(f, { operation: "promote", stage: "after-generation" })
  const model = f.reopen()
  assert.equal((await f.api()).a.state, "active")
  assert.equal(includeOf(f), "b")
  return { f, model }
}

const includeOf = (f: ModelFixture) =>
  parseActiveSlotFromUpstreams(readFileSync(f.includePath, "utf8"), "api")

const withAdmission = (f: ModelFixture, model: NginxModel, refused: readonly string[]) => {
  const asked: string[] = []
  const admit = async ({ containerId }: EdgeSlotInstance) => {
    asked.push(containerId)
    if (refused.includes(containerId)) throw new Error("the image has test content")
  }
  return { orchestrator: f.build(undefined, model, admit), asked }
}

const refusesUntouched = async (
  f: ModelFixture,
  model: NginxModel,
  run: () => Promise<unknown>,
  code: string,
  containerId?: string
) => {
  const read = async () => [
    readFileSync(f.includePath, "utf8"),
    JSON.stringify(await f.api()),
    model.signals.join(),
    model.reloadCalls,
    model.routedTo("api"),
  ]
  const before = await read()
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof OrchestratorError, String(error))
    assert.equal(error.code, code, error.message)
    if (containerId) assert.equal(error.details["containerId"], containerId)
    return true
  })
  assert.deepEqual(await read(), before, "nothing was written, reloaded or signalled")
}

describe("the recorded slot when Nginx had already left it (CA-40)", () => {
  it("does not get the traffic back with an image that is refused", async (t) => {
    const { f, model } = await divergent(t)
    model.setHealth(B, "stopped")
    const { orchestrator } = withAdmission(f, model, [A])
    await refusesUntouched(f, model, () => orchestrator.recover(), IMAGE_REFUSED, A)
    assert.equal(model.routedTo("api"), undefined, "the outage goes on, and nothing hides it")
  })

  it("gets it back with a release", async (t) => {
    const { f, model } = await divergent(t)
    model.setHealth(B, "stopped")
    const { orchestrator, asked } = withAdmission(f, model, [])
    const { unavailable, adopted } = await orchestrator.recover()
    assert.deepEqual([unavailable, adopted], [[], []])
    assert.ok(asked.includes(A))
    assert.deepEqual([includeOf(f), model.routedTo("api")], ["a", "a"])
  })

  it("does not get it through the reload of another service either", async (t) => {
    const { f, model } = await divergent(t)
    model.setHealth(B, "stopped")
    // A recover() without this check wrote slot a in the include and died before its reload.
    await crash(f, { operation: "recover", stage: "include-written" })
    const again = f.reopen()
    assert.equal(includeOf(f), "a")
    const { orchestrator } = withAdmission(f, again, [A])
    const promote = () => orchestrator.promote("web", "sha256:next")
    await refusesUntouched(f, again, promote, RECOVERY_REQUIRED)
    await refusesUntouched(f, again, () => orchestrator.recover(), IMAGE_REFUSED, A)
  })

  it("is refused while it is alive, even if it is not ready, and not once it has stopped", async (t) => {
    const { f, model } = await divergent(t)
    model.setHealth(B, "stopped")
    model.setHealth(A, "restarting")
    const { orchestrator, asked } = withAdmission(f, model, [A])
    await refusesUntouched(f, model, () => orchestrator.recover(), IMAGE_REFUSED, A)
    model.setHealth(A, "stopped")
    asked.length = 0
    const { unavailable } = await orchestrator.recover()
    assert.deepEqual(asked, [], "a stopped container gets nothing")
    assert.deepEqual(
      unavailable.map(({ service }) => service),
      ["api"]
    )
    await orchestrator.promote("api", "sha256:approved")
    assert.notEqual(model.routedTo("api"), undefined)
  })

  it("is not asked about while it is proven to be the one in service", async (t) => {
    const f = await fixture(t)
    const { orchestrator, asked } = withAdmission(f, f.model, [A])
    assert.deepEqual((await orchestrator.recover()).unavailable, [])
    await orchestrator.promote("web", "sha256:next")
    assert.deepEqual(asked, [])
    assert.equal(f.model.routedTo("api"), "a")
    assert.deepEqual(f.model.violations, [])
  })
})

describe("the way out of image_refused in the guide (CA-40)", () => {
  // Runs the commands of the guide on the model, whose operator can only stop and look.
  const follow = (model: NginxModel, cell: string, containerId: string) => {
    const commands = dockerCommands(cell, containerId)
    assert.deepEqual(
      commands.map(([name]) => name),
      ["stop", "inspect"],
      cell
    )
    model.setHealth(containerId, "stopped")
    assert.equal(model.healthOf(containerId), "stopped")
  }

  it("resumes on the recorded release when the include names the refused one", async (t) => {
    const { f, model } = await divergent(t)
    const { orchestrator } = withAdmission(f, model, [B])
    await refusesUntouched(f, model, () => orchestrator.recover(), IMAGE_REFUSED, B)
    // Neither of the usual ways out works while the include and the state disagree.
    await refusesUntouched(f, model, () => orchestrator.retire("api"), STATE_CORRUPT)
    await refusesUntouched(f, model, () => orchestrator.promote("api", "sha256:x"), STATE_CORRUPT)
    assert.equal(model.routedTo("api"), "b", "nobody stopped it for the operator")

    follow(model, wayOut("image_refused", "`recover()`"), B)
    assert.deepEqual((await orchestrator.recover()).unavailable, [])
    assert.deepEqual([includeOf(f), model.routedTo("api")], ["a", "a"])
    await orchestrator.promote("api", "sha256:approved")
    assert.equal(model.routedTo("api"), "b")
    assert.deepEqual(model.violations, [])
  })

  it("goes through the refusal of the other slot when it is alive and not ready", async (t) => {
    const { f, model } = await divergent(t)
    model.setHealth(B, "unready")
    const { orchestrator } = withAdmission(f, model, [A])
    const recover = () => orchestrator.recover()
    await refusesUntouched(f, model, recover, IMAGE_REFUSED, A)
    const cell = wayOut("image_refused", "`recover()`")
    follow(model, cell, A)
    // Nothing proves the route, so slot b, alive, may be the one that Nginx uses.
    await refusesUntouched(f, model, recover, RECOVERY_SLOT_NOT_READY, B)
    await refusesUntouched(f, model, () => orchestrator.promote("api", "sha256:x"), STATE_CORRUPT)
    assert.match(cell, /`recovery_slot_not_ready`/)
    // promote() refuses until recover() ends, so the guide says how to know that it did.
    assert.match(cell, /`include_diverges_from_state`.*`loaded_include_unproven`/)

    const next = wayOut("recovery_slot_not_ready")
    // The usual advice is to start the recorded container, which here is the refused one.
    assert.match(next, /`image_refused`[^.]*não use `docker start`/)
    model.setHealth(B, "stopped")
    const { unavailable } = await recover()
    assert.deepEqual(
      unavailable.map(({ service }) => service),
      ["api"]
    )
    const active = (await f.api()).a.state === "active" ? "a" : "b"
    assert.equal(includeOf(f), active, "the include and the state agree again")
    await orchestrator.promote("api", "sha256:approved")
    assert.notEqual(model.routedTo("api"), undefined)
    assert.deepEqual(model.violations, [])
  })

  it("is retire() for a rollback refused while the active slot serves", async (t) => {
    const f = await fixture(t)
    f.model.keepStreams = true
    await f.build().promote("api", "sha256:next")
    const { orchestrator } = withAdmission(f, f.model, [A])
    await refusesUntouched(f, f.model, () => orchestrator.rollback("api"), IMAGE_REFUSED, A)
    const cell = wayOut("image_refused", "`rollback`")
    assert.match(cell, /`retire\(\)`/)
    f.model.finishStreams()
    assert.equal((await orchestrator.retire("api")).retired, true)
    assert.equal(f.model.routedTo("api"), "b")
    assert.deepEqual(f.model.violations, [])
  })
})

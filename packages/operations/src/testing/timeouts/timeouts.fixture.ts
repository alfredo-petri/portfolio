import { beforeAll, beforeEach, describe, it } from "vitest"

import { traceStage } from "../../trace.ts"

// Every place where a test can stop. diagnostics.int.test.ts runs this file on purpose.
const forever = (): Promise<never> => new Promise(() => undefined)

it("inside a stage", () => traceStage("stuck stage", forever), 300)
it("after a stage", async () => {
  await traceStage("finished stage", async () => undefined)
  await forever()
}, 300)
it("without any stage", forever, 300)
describe("in a hook of each test", () => {
  beforeEach(forever, 300)
  it("never starts", () => undefined)
})
describe("in a hook of the group", () => {
  beforeAll(forever, 300)
  it("never starts either", () => undefined)
})
it("fails without a timeout", () => {
  throw new Error("an ordinary failure")
})

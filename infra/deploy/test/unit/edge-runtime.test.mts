import assert from "node:assert/strict"
import { describe } from "node:test"

import { edgeRuntimeContract } from "../helpers/edge-runtime-contract.mts"
import { createModelFixture } from "../helpers/model-fixture.mts"

describe("the Nginx model honours the edge runtime contract", () => {
  edgeRuntimeContract(
    async (t) => {
      const f = await createModelFixture((cleanup) => t.after(cleanup))
      // The contract starts from an empty service.
      f.model.forgetContainer("web-a-g3")
      f.model.detachWorkers()
      assert.deepEqual(f.model.containersOf("web"), [])
      return {
        another: () => f.model.runtime,
        crash: ({ containerId }) => f.model.stopContainer(containerId),
        exists: ({ containerId }) =>
          f.model.containersOf("web").some((entry) => entry.containerId === containerId),
        setUnready: ({ containerId }) => f.model.setProbe(containerId, "unready"),
        breakObservation: ({ containerId }) => {
          f.model.setProbe(containerId, "unavailable")
          f.model.unobservable.add(containerId)
        },
      }
    },
    { readiness: true }
  )
})

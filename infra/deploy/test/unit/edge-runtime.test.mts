import { describe } from "node:test"

import { dockerIdOf } from "../helpers/container-reference.mts"
import { edgeRuntimeContract, workerRuntimeContract } from "../helpers/edge-runtime-contract.mts"
import { fakeEdgeRuntime, fakeWorkerRuntime } from "../helpers/fakes.mts"
import { createModelFixture } from "../helpers/model-fixture.mts"

describe("the Nginx model honours the edge runtime contract", () => {
  edgeRuntimeContract(async (t) => {
    const { model } = await createModelFixture((cleanup) => t.after(cleanup))
    // The contract starts from an empty service.
    model.forgetContainer("web-a-g3")
    model.detachWorkers()
    return {
      another: () => model.runtime,
      crash: ({ containerId }) => model.setHealth(containerId, "stopped"),
      exists: ({ containerId }) =>
        model.containersOf("web").some((entry) => entry.containerId === containerId),
      setUnready: ({ containerId }) => model.setHealth(containerId, "unready"),
      breakObservation: ({ containerId }) => void model.unobservable.add(containerId),
    }
  })
})

describe("the fake edge runtime honours the edge runtime contract", () => {
  edgeRuntimeContract(async () => {
    const fake = fakeEdgeRuntime()
    return {
      another: () => fake.runtime,
      crash: ({ containerId }) => fake.crash(containerId),
      exists: ({ containerId }) =>
        fake.started.some((entry) => entry.containerId === containerId) &&
        !fake.removed.includes(containerId),
      setUnready: () => {
        fake.flags.ready = false
      },
      breakObservation: () => {
        fake.flags.observable = false
      },
    }
  })
})

describe("the fake worker runtime honours the worker runtime contract", () => {
  workerRuntimeContract(async () => {
    const fake = fakeWorkerRuntime()
    return {
      another: () => fake.runtime,
      fullId: ({ containerId }) => dockerIdOf(containerId),
      exists: ({ containerId }) => !fake.removed.includes(containerId),
      breakObservation: () => {
        fake.flags.observable = false
      },
    }
  })
})

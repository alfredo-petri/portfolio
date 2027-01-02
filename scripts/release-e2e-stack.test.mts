import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { fatalProbeError, waitFor } from "../infra/docker/test/helpers/containers.mts"
import {
  assertContactAccepted,
  collectorHasSubstitutionMetric,
  collectorSubstitutionMetricCount,
  waitForQuietState,
  waitForSubstitutionMetric,
  type CollectorRequest,
} from "./release-e2e-stack.mts"

const metricRequest = (
  environment: string,
  value: { asInt?: string; asDouble?: number }
): CollectorRequest => ({
  method: "POST",
  url: "/v1/metrics",
  headers: {},
  body: JSON.stringify({
    resourceMetrics: [
      {
        resource: {
          attributes: [{ key: "deployment.environment", value: { stringValue: environment } }],
        },
        scopeMetrics: [
          {
            metrics: [
              {
                name: "portfolio.rum.deployment_environment_replaced",
                sum: { dataPoints: [value] },
              },
            ],
          },
        ],
      },
    ],
  }),
})

describe("release E2E stack helpers", () => {
  it("propagates fatal probe failures with container logs and retries transient errors", async () => {
    await assert.rejects(
      waitFor(
        () => {
          throw fatalProbeError("API exited early:\ncontainer-log-line")
        },
        100,
        "API readiness"
      ),
      /API exited early:\ncontainer-log-line/
    )
    let attempts = 0
    const value = await waitFor(
      () => {
        attempts++
        if (attempts < 3) throw new Error("transient docker exec failure")
        return "ready"
      },
      1_000,
      "transient probe"
    )
    assert.equal(value, "ready")
    assert.equal(attempts, 3)
  })

  it("tells the refusal of a contact by its status, and never by its body (CA-48)", () => {
    const body = Buffer.from("SENTINEL-51d0ce")
    assertContactAccepted({ status: 202, body })
    assert.throws(
      () => assertContactAccepted({ status: 400, body }),
      (error: unknown) => {
        assert.ok(error instanceof assert.AssertionError)
        assert.equal(error.message, "contact: status 400 instead of 202")
        assert.equal(JSON.stringify(error).includes("SENTINEL"), false)
        return true
      }
    )
  })

  it("fails when the RUM substitution metric is missing", async () => {
    const matching = metricRequest("production", { asInt: "1" })
    assert.equal(collectorHasSubstitutionMetric([], "production"), false)
    assert.equal(collectorHasSubstitutionMetric([matching], "production"), true)
    assert.equal(
      collectorHasSubstitutionMetric([metricRequest("preview", { asDouble: 2 })], "preview"),
      true
    )
    assert.equal(collectorHasSubstitutionMetric([matching], "preview"), false)
    assert.equal(
      collectorHasSubstitutionMetric([metricRequest("production", { asInt: "0" })], "production"),
      false
    )
    await assert.rejects(
      waitForSubstitutionMetric(() => [], "production", 50),
      /timed out waiting for RUM deployment.environment substitution metric/
    )
    assert.equal(await waitForSubstitutionMetric(() => [matching], "production", 1_000), true)
    assert.equal(collectorSubstitutionMetricCount([matching], "production"), 1)
    assert.equal(
      collectorSubstitutionMetricCount(
        [metricRequest("production", { asInt: "1" }), metricRequest("production", { asInt: "2" })],
        "production"
      ),
      2
    )
  })

  it("waits for the host network state to stay quiet after container swaps", async () => {
    let now = 0
    const snapshots = ["a", "a", "b", "b", "b", "b"]
    let calls = 0
    const sleeps: number[] = []
    await waitForQuietState({
      snapshot: () => snapshots[Math.min(calls++, snapshots.length - 1)] ?? "b",
      quietMs: 200,
      timeoutMs: 2_000,
      pollMs: 100,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms)
        now += ms
      },
    })
    assert.deepEqual(sleeps, [100, 100, 100, 100])
    assert.equal(now, 400)

    let changing = 0
    let timeoutNow = 0
    await assert.rejects(
      waitForQuietState({
        snapshot: () => `state-${changing++}`,
        quietMs: 200,
        timeoutMs: 350,
        pollMs: 100,
        now: () => timeoutNow,
        sleep: async (ms) => {
          timeoutNow += ms
        },
      }),
      /timed out waiting for stable host network/
    )
  })
})

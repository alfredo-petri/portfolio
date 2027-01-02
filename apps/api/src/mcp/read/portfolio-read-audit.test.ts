import { describe, expect, it } from "vitest"

import {
  AUTHORIZATION,
  GRANT,
  HOLDER_IDENTITY,
  LATER,
  OPERATION,
  ORGANIZATION,
  OTHER_GRANT,
  OTHER_ORGANIZATION,
  REFERENCE,
  TOOL,
  grantOf,
  operationOf,
  setupMcpRead as setup,
  type Step,
} from "../../../test/mcp-read.ts"
import { systemTimer } from "./deadlines.ts"
import {
  CommitUncertainError,
  createAlertQueue,
  type McpAttemptState,
  type McpReadAlert,
  type McpRelease,
} from "./ports.ts"
import type { McpToolResult } from "./portfolio-read.ts"

const UNAVAILABLE: McpToolResult = { kind: "failed", code: "unavailable" }
const NOT_FOUND: McpToolResult = { kind: "failed", code: "not_found" }
const UNAUTHENTICATED: McpToolResult = { kind: "unauthenticated" }
const FORBIDDEN: McpToolResult = { kind: "failed", code: "forbidden" }
const TOOL_UNAVAILABLE: McpToolResult = { kind: "tool-unavailable" }
const INVALID_ARGUMENTS: McpToolResult = { kind: "invalid-arguments" }
const PROXY_LIMIT_MS = 2_000

type Harness = ReturnType<typeof setup>
type Fault = (harness: Harness) => void
type Target = "own" | "another holder's" | "missing"

const at = (step: `${Step}:${number}`, act: (harness: Harness) => void | Promise<void>): Fault => {
  return (harness) => {
    harness.state.on[step] = () => act(harness)
  }
}
const fails = (step: `${Step}:${number}`): Fault =>
  at(step, () => {
    throw new Error("sentinel of the database")
  })
const delays = (step: `${Step}:${number}`): Fault => at(step, ({ sleep }) => sleep(2_500))
const overruns = (step: `${Step}:${number}`, ms: number): Fault =>
  at(step, ({ advance }) => advance(ms))
const loses = (step: `${Step}:${number}`): Fault =>
  at(step, () => {
    throw new CommitUncertainError()
  })
const none: Fault = () => {}
const advanceOnSample = (harness: Harness, elapsed: number, sample: number): void => {
  const { now } = harness.timer
  let readings = 0
  harness.timer.now = () => {
    readings += 1
    if (readings === sample) harness.advance(elapsed)
    return now()
  }
}
// The commit is confirmed at one instant, and a busy process only goes on at another one: the first
// reading of the timer after it still gets the instant of the commit.
const resumes = (
  step: `${Step}:${number}`,
  committedAt: number,
  resumedAt: number,
  reading = 2
): Fault =>
  at(step, (harness) => {
    harness.advance(committedAt)
    advanceOnSample(harness, resumedAt - committedAt, reading)
  })

const setupTarget = (
  target: Target,
  fault: Fault,
  options?: Parameters<typeof setup>[0]
): Harness => {
  const harness = setup(options)
  const operations = {
    own: [operationOf("holder")],
    "another holder's": [operationOf("someone-else")],
    missing: [],
  }
  harness.state.operations.set(ORGANIZATION, operations[target])
  fault(harness)
  return harness
}

const answer = async (target: Target, fault: Fault) => {
  const harness = setupTarget(target, fault)
  const result = await harness.call()
  return { harness, seen: { result, at: harness.timer.now() } }
}

const attemptStates = ({ state }: Harness): McpAttemptState[] =>
  [...state.attempts.values()].map((row) => row.state)
// The grant of the read and the one of its release.
const attemptGrants = ({ state }: Harness) =>
  [...state.attempts.values()].map(({ grantId, release }) => [
    grantId,
    release?.decision === "released" ? release.grantId : null,
  ])
const attemptReleases = ({ state }: Harness) =>
  [...state.attempts.values()].map((row) => row.release)

describe("attempt of portfolio_read_contact_operation (Spec 007, C11a)", () => {
  it("is durable before the lookup and ends with the read", async () => {
    const harness = setup()
    let whenLookingUp: McpAttemptState[] = []
    harness.state.on["lookup:2"] = () => {
      whenLookingUp = attemptStates(harness)
    }

    expect((await harness.call({ traceId: "trace-1" })).kind).toBe("succeeded")

    // The holder does not wait for the common answer time.
    expect(harness.timer.now()).toBe(0)
    expect(whenLookingUp).toEqual(["pending"])
    expect(attemptStates(harness)).toEqual(["completed"])
    const [row] = harness.state.attempts.values()
    expect({ ...row?.attempt, id: "" }).toEqual({
      id: "",
      organizationId: ORGANIZATION,
      actorKey: "user:holder",
      clientId: "client-1",
      authorizationId: AUTHORIZATION,
      tool: "portfolio_read_contact_operation",
      contract: 1,
      requestedOperationId: OPERATION,
      traceId: "trace-1",
      startedAt: harness.state.now,
    })
    expect(harness.state.alerts).toEqual([])
  })

  it.each<[string, Fault, number, McpAttemptState[]]>([
    ["fails", fails("open:1"), 0, []],
    ["fails to commit", fails("commit:1"), 0, []],
    // Out of time by then, so it does not even write the attempt.
    ["waits for a connection", delays("connect:1"), 500, []],
    ["waits to be written", delays("open:1"), 500, ["failed"]],
    ["waits for its commit", delays("commit:1"), 500, ["failed"]],
  ])("looks for nothing when it %s", async (_label, fault, instant, states) => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, fault)

      expect(seen).toEqual({ result: UNAVAILABLE, at: instant })
      expect(harness.state.alerts.map(({ code }) => code)).toEqual(["attempt-not-opened"])

      // Not even when it is written after the answer.
      await harness.drain()
      expect(harness.state.lookups).toBe(0)
      expect(attemptStates(harness)).toEqual(states)
    }
  })

  it("keeps the ID of an attempt whose opening has no answer, written or not", async () => {
    const harness = setupTarget("own", loses("confirmation:1"))
    expect(await harness.call({ traceId: "trace-1" })).toEqual(UNAVAILABLE)
    harness.state.on = {}
    loses("commit:1")(harness)
    expect(await harness.call({ traceId: "trace-1" })).toEqual(UNAVAILABLE)
    await harness.drain()

    const { alerts, attempts, lookups, audit } = harness.state
    expect(alerts.map(({ code }) => code)).toEqual(["attempt-not-opened", "attempt-not-opened"])
    const [written, lost] = alerts.map(({ attemptId }) => attemptId)
    expect(written).not.toBe(lost)
    expect(lost).toEqual(expect.any(String))
    // Only one was written, and it does not stay pending.
    expect([...attempts].map(([id, { state, read }]) => [id, state, read])).toEqual([
      [written, "failed", false],
    ])
    expect(lookups).toBe(0)
    expect(audit).toEqual([])
  })

  it.each<[string, Fault, McpAttemptState]>([
    ["fails", fails("finish:2"), "pending"],
    ["loses confirmation", loses("confirmation:2"), "failed"],
    ["outlasts its budget", at("finish:2", ({ sleep }) => sleep(250)), "failed"],
  ])("keeps only the opening alert when its clean-up %s", async (_label, fault, end) => {
    const harness = setupTarget("own", (harness) => {
      loses("confirmation:1")(harness)
      fault(harness)
    })
    expect(await harness.call()).toEqual(UNAVAILABLE)
    await harness.drain()
    const { state } = harness
    const [attemptId] = state.attempts.keys()

    expect(state.alerts).toEqual([{ code: "attempt-not-opened", attemptId }])
    expect(attemptStates(harness)).toEqual([end])
    expect(state.budgets).toHaveLength(2)
    expect(state.budgets[1]).toEqual({ at: 0, budgetMs: 200 })
    expect(state.trail.filter((step) => step === "connect:2")).toHaveLength(1)
    expect(state.lookups).toBe(0)
    expect(state.audit).toEqual([])
  })

  it("starts nothing for a call that already spent its time in the transport", async () => {
    const { state, call } = setup()

    expect(await call({ startedAt: -500 })).toEqual(UNAVAILABLE)
    expect(state.budgets).toEqual([])
  })
})

describe.each(["call", "list"] as const)("first authority refusal of %s", (method) => {
  const failure =
    method === "list"
      ? { code: "discovery-failed", attemptId: null }
      : { code: "attempt-not-opened", attemptId: expect.any(String) }

  it.each([499, 500, 501])("checks the deadline at public return at %i", async (replyAt) => {
    for (const rollbackFails of [false, true]) {
      let rollbackAt: number | undefined
      const harness = setupTarget("own", (harness) => {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 498)
        at("authorization:1", ({ sleep }) => sleep(498))(harness)
        at("rollback:1", async (harness) => {
          await harness.sleep(1)
          rollbackAt = harness.timer.now()
          // The transaction ended in time; only the public continuation sees the later time.
          advanceOnSample(harness, replyAt - 499, 3)
          if (rollbackFails) throw new Error("sentinel of the rollback")
        })(harness)
      })
      const result = await harness[method]()
      expect({ result, at: harness.timer.now() }).toEqual({
        result: replyAt === 499 ? UNAUTHENTICATED : UNAVAILABLE,
        at: replyAt,
      })
      await harness.drain()
      expect(rollbackAt).toBe(499)
      expect(harness.state.trail).toEqual([
        "connect:1",
        "authorization:1",
        ...(rollbackFails ? [] : ["rollback:1"]),
      ])
      expect(harness.state.budgets.length).toBe(1)
      expect(harness.state.attempts.size).toBe(0)
      expect(harness.state.lookups).toBe(0)
      expect(harness.state.audit).toEqual([])
      expect(harness.state.alerts).toEqual(replyAt >= 500 || rollbackFails ? [failure] : [])
    }
  })

  it("does not infer loss when the authority lookup itself fails", async () => {
    const harness = setupTarget("own", (harness) => {
      harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 499)
      at("authorization:1", async ({ sleep }) => {
        await sleep(499)
        throw new Error("sentinel of the authority lookup")
      })(harness)
    })

    expect(await harness[method]()).toEqual(UNAVAILABLE)
    expect(harness.timer.now()).toBe(499)
    expect(harness.state.alerts).toEqual([failure])
    expect(harness.state.trail).toEqual(["connect:1", "rollback:1"])
    expect(harness.state.budgets.length).toBe(1)
    expect(harness.state.attempts.size).toBe(0)
    expect(harness.state.lookups).toBe(0)
    expect(harness.state.audit).toEqual([])
  })
})

describe.each(["call", "list"] as const)("first transaction dispatch for %s", (method) => {
  it.each(["authorization:1", "grants:1"] as const)("does no new work after %s", async (step) => {
    for (const ms of [499, 500, 501]) {
      const harness = setupTarget("own", at(step, ({ sleep }) => sleep(ms)))
      const result = await harness[method]()
      await harness.drain()
      const { state } = harness
      if (ms === 499) {
        expect(result.kind).toBe(method === "call" ? "succeeded" : "listed")
        expect(state.lookups).toBe(method === "call" ? 1 : 0)
        expect(state.audit.length).toBe(method === "call" ? 1 : 0)
        expect(state.alerts).toEqual([])
      } else {
        expect(result).toEqual(UNAVAILABLE)
        expect(state.trail.includes("grants:1")).toBe(step === "grants:1")
        expect(state.trail).toContain("rollback:1")
        expect(state.trail).not.toContain("open:1")
        expect(state.budgets.length).toBe(1)
        expect(state.attempts.size).toBe(0)
        expect(state.lookups).toBe(0)
        expect(state.audit).toEqual([])
        const failure =
          method === "list"
            ? { code: "discovery-failed", attemptId: null }
            : { code: "attempt-not-opened", attemptId: expect.any(String) }
        expect(state.alerts).toEqual([failure])
      }
    }
  })

  it.each(["authorization:1", "grants:1"] as const)("honors shutdown at %s", async (step) => {
    const harness = setupTarget("own", overruns(step, 110))
    const result =
      method === "call"
        ? harness.start()
        : harness.mcp.listTools({ reference: REFERENCE, identity: HOLDER_IDENTITY, startedAt: 0 })

    expect(await harness.settle(harness.mcp.close(110))).toBe(false)
    expect(await result).toEqual(UNAVAILABLE)
    await harness.drain()
    const { state } = harness
    expect(state.trail.includes("grants:1")).toBe(step === "grants:1")
    expect(state.trail).toContain("rollback:1")
    expect(state.trail).not.toContain("open:1")
    expect(state.budgets.length).toBe(1)
    expect(state.attempts.size).toBe(0)
    expect(state.lookups).toBe(0)
    expect(state.audit).toEqual([])
    expect(state.alerts.map(({ code }) => code).toSorted()).toEqual(
      [method === "list" ? "discovery-failed" : "attempt-not-opened", "closed-with-work"].toSorted()
    )
  })
})

describe("admission replies without a read attempt", () => {
  it("checks time again at open after parsing the arguments", async () => {
    const harness = setupTarget("own", at("grants:1", ({ sleep }) => sleep(499)))
    const args = {
      get operationId() {
        harness.advance(1)
        return OPERATION
      },
    }
    expect(await harness.call({ arguments: args })).toEqual(UNAVAILABLE)
    await harness.drain()
    expect(harness.state.trail).toEqual(["connect:1", "authorization:1", "grants:1", "rollback:1"])
    expect(harness.state.budgets.length).toBe(1)
    expect(harness.state.attempts.size).toBe(0)
    expect(harness.state.lookups).toBe(0)
    expect(harness.state.audit).toEqual([])
    expect(harness.state.alerts).toEqual([
      { code: "attempt-not-opened", attemptId: expect.any(String) },
    ])
  })

  it("reconciles once when an open starts in time but is not confirmed", async () => {
    const harness = setupTarget("own", (harness) => {
      at("grants:1", ({ sleep }) => sleep(499))(harness)
      at("open:1", ({ sleep }) => sleep(101))(harness)
      loses("confirmation:1")(harness)
    })
    expect(await harness.call()).toEqual(UNAVAILABLE)
    expect(harness.timer.now()).toBe(500)
    await harness.drain()
    const { state } = harness
    const [attemptId] = state.attempts.keys()
    expect(state.alerts).toEqual([{ code: "attempt-not-opened", attemptId }])
    expect(attemptStates(harness)).toEqual(["failed"])
    expect(state.budgets.slice(1)).toEqual([{ at: 600, budgetMs: 200 }])
    expect(state.trail.filter((step) => step === "finish:2")).toHaveLength(1)
    expect(state.lookups).toBe(0)
    expect(state.audit).toEqual([])
  })

  it.each([
    ["confirmation", 499],
    ["public return", 499],
    ["confirmation", 500],
    ["public return", 500],
  ] as const)("projects the snapshot at %s at %i ms", async (phase, replyAt) => {
    for (const name of [TOOL, "unknown-tool"]) {
      for (const change of ["none", "last grant", "alternate grant", "link"] as const) {
        const harness = setupTarget("own", (harness) => {
          const { state } = harness
          const expiresAt = new Date(state.now.getTime() + 499)
          if (change === "link") state.authorization.expiresAt = expiresAt
          if (change === "last grant" || change === "alternate grant") {
            state.grants = [grantOf("holder", { role: "owner", expiresAt })]
            if (change === "alternate grant") {
              state.grants.push(grantOf("holder", { id: OTHER_GRANT }))
            }
          }
          if (phase === "confirmation") {
            at("confirmation:1", ({ sleep }) => sleep(replyAt))(harness)
          } else {
            // Only the public continuation sees the later clock sample.
            resumes("confirmation:1", 498, replyAt, 3)(harness)
          }
        })

        const result = await harness.call({ name, arguments: { operationId: "invalid" } })
        const expected =
          replyAt === 500
            ? UNAVAILABLE
            : change === "link"
              ? UNAUTHENTICATED
              : name !== TOOL || change === "last grant"
                ? TOOL_UNAVAILABLE
                : INVALID_ARGUMENTS
        expect({ result, at: harness.timer.now() }).toEqual({ result: expected, at: replyAt })
        await harness.drain()
        expect(harness.state.budgets.length).toBe(1)
        expect(harness.state.attempts.size).toBe(0)
        expect(harness.state.lookups).toBe(0)
        expect(harness.state.audit).toEqual([])
      }
    }
  })

  it.each([TOOL, "unknown-tool"])("keeps %s hidden without reading its arguments", async (name) => {
    const harness = setupTarget("own", (harness) => {
      harness.state.grants = []
      at("confirmation:1", ({ state }) => {
        state.grants.push(grantOf("holder"))
      })(harness)
    })
    let accesses = 0
    const args = {
      get operationId() {
        accesses += 1
        return OPERATION
      },
    }

    expect(await harness.call({ name, arguments: args })).toEqual(TOOL_UNAVAILABLE)
    expect(accesses).toBe(0)
    expect(harness.state.attempts.size).toBe(0)
    expect(harness.state.lookups).toBe(0)
    expect(harness.state.audit).toEqual([])
  })

  it("uses the release decision for a call that was admitted in time", async () => {
    const { harness, seen } = await answer(
      "own",
      at("connect:4", async ({ sleep, state }) => {
        await sleep(600)
        state.authorization.scopes = []
      })
    )

    expect(seen).toEqual({ result: TOOL_UNAVAILABLE, at: 600 })
    expect(attemptReleases(harness)).toEqual([{ decision: "refused", reason: "tool-unavailable" }])
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.length).toBe(1)
  })
})

describe("answers under a failure of the records (Spec 007, C11a)", () => {
  it("answers both at 1500 while only the other holder's audit is still pending", async () => {
    for (const target of ["another holder's", "missing"] as const) {
      const harness = setupTarget(target, (x) => {
        at("lookup:2", ({ sleep }) => sleep(1_199))(x)
        at("audit:2", ({ sleep }) => sleep(401))(x)
      })

      expect(await harness.call()).toEqual(NOT_FOUND)
      expect(harness.timer.now()).toBe(1_500)
      expect(harness.state.audit).toEqual([])
      await harness.drain()
      expect(harness.state.audit.length).toBe(target === "missing" ? 0 : 1)
    }
  })

  it("cannot run its alarm while a synchronous audit occupies the event loop", async () => {
    for (const target of ["another holder's", "missing"] as const) {
      const { seen } = await answer(target, (x) => {
        at("lookup:2", ({ sleep }) => sleep(1_199))(x)
        overruns("audit:2", 401)(x)
      })

      // This adapter would violate the port contract: the answer cannot go out at 1500.
      expect(seen).toEqual({ result: NOT_FOUND, at: target === "missing" ? 1_500 : 1_600 })
    }
  })

  it.each<[`${Step}:${number}`, number, number, McpReadAlert["code"][]]>([
    ["mark:2", 0, 0, ["read-failed", "attempt-not-finished"]],
    ["allow:2", 1, 0, ["read-failed", "attempt-not-finished"]],
    ["commit:2", 1, 0, ["read-failed", "attempt-not-finished"]],
    ["finish:3", 1, 1, ["attempt-not-finished"]],
    ["release:4", 1, 1, ["authority-not-confirmed"]],
    ["commit:4", 1, 1, ["authority-not-confirmed"]],
  ])("fails a write without a matching attempt at %s", async (step, reads, audit, codes) => {
    for (const absent of [true, false]) {
      const { harness, seen } = await answer(
        "own",
        at(step, ({ state }) => {
          const row = state.attempts.values().next().value
          if (!row) throw new Error("The fixture needs an attempt")
          if (absent) state.attempts.delete(row.attempt.id)
          else row.attempt = { ...row.attempt, organizationId: OTHER_ORGANIZATION }
        })
      )

      expect(seen.result).toEqual(UNAVAILABLE)
      expect(harness.state.alerts.map(({ code }) => code)).toEqual(codes)
      expect(harness.state.lookups).toBe(reads)
      expect(harness.state.audit.length).toBe(audit)
      expect(attemptReleases(harness)).toEqual(absent ? [] : [null])
      if (!absent && audit === 0) {
        const attempts = [...harness.state.attempts.values()]
        const marks = attempts.map(({ read, grantId }) => [read, grantId])
        expect(marks).toEqual([[false, null]])
      }
    }
  })

  it.each<[string, Fault, McpAttemptState]>([
    ["the audit entry fails", fails("audit:2"), "failed"],
    ["only the audit entry takes more than 2 s", delays("audit:2"), "completed"],
    ["the commit fails", fails("commit:2"), "failed"],
    ["the commit takes more than 2 s", delays("commit:2"), "completed"],
    ["the commit has no answer", loses("commit:2"), "uncertain"],
    ["the attempt fails to end", fails("finish:3"), "pending"],
    ["the attempt fails to commit its end", fails("commit:3"), "pending"],
    ["the end of the attempt waits for a connection", delays("connect:3"), "pending"],
    ["the end of the attempt takes more than 2 s", delays("finish:3"), "completed"],
  ])("tells nothing about the operation when %s", async (_label, fault, finalState) => {
    const own = await answer("own", fault)
    expect(own.seen.result).toEqual(UNAVAILABLE)
    expect(own.seen.at < PROXY_LIMIT_MS).toBe(true)
    expect(own.harness.state.alerts.length > 0).toBe(true)

    const normal = await answer("missing", none)
    expect(normal.seen).toEqual({ result: NOT_FOUND, at: 1_500 })
    const missing = await answer("missing", fault)
    const another = await answer("another holder's", fault)
    expect(missing.seen).toEqual(normal.seen)
    expect(another.seen).toEqual(normal.seen)

    for (const { harness } of [own, another]) {
      await harness.drain()
      expect(attemptStates(harness)).toEqual([finalState])
      // Rolled back only when the transaction itself failed; never read again to repair a record.
      const kept = finalState === "failed" || finalState === "uncertain" ? 0 : 1
      expect(harness.state.audit.length).toBe(kept)
      expect(harness.state.lookups).toBe(1)
      expect(harness.state.trail.filter((step) => step.startsWith("connect")).length).toBe(3)
    }
  })

  it.each([
    ["commit:2", "failed", "read-failed", false],
    ["confirmation:2", "uncertain", "commit-uncertain", true],
  ] as const)("classifies the same read error at %s", async (step, outcome, code, kept) => {
    const { harness, seen } = await answer("own", fails(step))
    const { state } = harness

    expect(seen.result).toEqual(UNAVAILABLE)
    expect(state.lookups).toBe(1)
    expect(state.audit.map(({ decision }) => decision)).toEqual(kept ? ["allowed"] : [])
    const rows = [...state.attempts.values()]
    const recorded = rows.map(({ state, read, grantId, release }) => [state, read, grantId, release])
    expect(recorded).toEqual([[outcome, kept, kept ? GRANT : null, null]])
    expect(state.alerts).toEqual(rows.map(({ attempt }) => ({ code, attemptId: attempt.id })))
    expect(state.trail.includes("rollback:2")).toBe(!kept)
    expect(state.budgets.length).toBe(3)
  })

  it("tells which of two uncertain reads of the same trace was committed", async () => {
    const harness = setupTarget("own", loses("confirmation:2"))
    expect(await harness.call({ traceId: "trace-1" })).toEqual(UNAVAILABLE)
    harness.state.on = {}
    loses("commit:2")(harness)
    expect(await harness.call({ traceId: "trace-1" })).toEqual(UNAVAILABLE)
    await harness.drain()

    // The entry of P2 alone could belong to either.
    expect(harness.state.audit.map(({ traceId, operationId }) => [traceId, operationId])).toEqual([
      ["trace-1", null],
    ])
    const rows = [...harness.state.attempts.values()]
    expect(rows.map(({ state, read }) => [state, read])).toEqual([
      ["uncertain", true],
      ["uncertain", false],
    ])
    expect(harness.state.alerts).toEqual(
      rows.map(({ attempt }) => ({ code: "commit-uncertain", attemptId: attempt.id }))
    )
  })

  it("marks the read of a missing operation like any other", async () => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness } = await answer(target, none)
      expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([true])
    }
  })

  it.each<[string, Fault, number]>([
    ["fails", fails("grants:4"), 0],
    ["waits for a connection", delays("connect:4"), 1_500],
    ["ends after its time", overruns("commit:4", 1_600), 1_600],
  ])("does not deliver the state when its last check %s", async (_label, fault, instant) => {
    const { harness, seen } = await answer("own", fault)

    expect(seen).toEqual({ result: UNAVAILABLE, at: instant })
    expect(harness.state.alerts.map(({ code }) => code)).toEqual(["authority-not-confirmed"])
    await harness.drain()
    expect(attemptStates(harness)).toEqual(["completed"])
    expect(harness.state.audit.length).toBe(1)
  })

  it.each<[string, Fault, number]>([
    ["the mark of the read fails", fails("mark:2"), 0],
    ["the mark of the read takes more than 2 s", delays("mark:2"), 1_200],
    ["the lookup fails", fails("lookup:2"), 0],
    ["the lookup takes more than 2 s", delays("lookup:2"), 1_200],
    ["the read waits for a connection", delays("connect:2"), 1_200],
    ["the authorization is locked", delays("authorization:2"), 1_200],
  ])("is unavailable, never missing, when %s", async (_label, fault, instant) => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, fault)
      expect(seen).toEqual({ result: UNAVAILABLE, at: instant })
      await harness.drain()
    }
  })

  it.each<`${Step}:${number}`>(["connect:2", "authorization:2", "mark:2"])(
    "does not start the lookup at its limit or later after the wait of %s",
    async (step) => {
      for (const [wait, missesFinish] of [
        [delays(step), true],
        [at(step, ({ sleep }) => sleep(1_200)), false],
        [overruns(step, 1_200), false],
      ] as const) {
        for (const target of ["own", "another holder's", "missing"] as const) {
          const { harness, seen } = await answer(target, wait)
          expect(seen).toEqual({ result: UNAVAILABLE, at: 1_200 })

          // Nor after the answer, and nothing says that there was a read.
          await harness.drain()
          expect(harness.state.lookups).toBe(0)
          expect(harness.state.audit).toEqual([])
          expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([false])
          expect(attemptStates(harness)).toEqual(["failed"])
          expect(harness.state.alerts.map(({ code }) => code)).toEqual(
            missesFinish ? ["read-late", "attempt-not-finished"] : ["read-late"]
          )
        }
      }

      const inTime = await answer(
        "own",
        at(step, ({ sleep }) => sleep(1_199))
      )
      expect(inTime.seen.result.kind).toBe("succeeded")
      expect(inTime.harness.state.lookups).toBe(1)
    }
  )

  // Whether the alarm of the stage rings first or a busy process delays it.
  const endsAt = (instant: number): [string, Fault][] => [
    ["the alarm on time", at("lookup:2", ({ sleep }) => sleep(instant))],
    ["a busy process", overruns("lookup:2", instant)],
  ]

  it.each(endsAt(1_199))(
    "is missing when the lookup ends just before its limit, with %s",
    async (_label, lookup) => {
      for (const target of ["another holder's", "missing"] as const) {
        expect((await answer(target, lookup)).seen).toEqual({ result: NOT_FOUND, at: 1_500 })
      }
      expect((await answer("own", lookup)).seen.result.kind).toBe("succeeded")
    }
  )

  it.each([...endsAt(1_200), ...endsAt(1_300)])(
    "is unavailable when the lookup ends at its limit or later, with %s",
    async (_label, lookup) => {
      for (const target of ["own", "another holder's", "missing"] as const) {
        const { harness, seen } = await answer(target, lookup)
        expect(seen.result).toEqual(UNAVAILABLE)

        // The read was real, and is recorded as it ended.
        await harness.drain()
        expect(harness.state.lookups).toBe(1)
        expect(harness.state.audit.length).toBe(target === "missing" ? 0 : 1)
        expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([true])
        expect(attemptStates(harness)).toEqual(["completed"])
        expect(attemptReleases(harness)).toEqual([null])
        expect(harness.state.alerts.map(({ code }) => code)).toEqual(["read-late"])
      }
    }
  )

  it.each<[string, Fault]>([
    ["the audit entry waits", delays("audit:2")],
    ["the audit entry keeps the process busy", overruns("audit:2", 300)],
    ["the commit waits", delays("commit:2")],
    ["the commit keeps the process busy", overruns("commit:2", 300)],
    ["the end of the attempt waits", delays("finish:3")],
    ["the end of the attempt keeps the process busy", overruns("finish:3", 300)],
  ])("stays missing once it is known in time, although %s", async (_label, fault) => {
    for (const target of ["another holder's", "missing"] as const) {
      const { seen } = await answer(target, (harness) => {
        at("lookup:2", ({ sleep }) => sleep(1_199))(harness)
        fault(harness)
      })
      expect(seen).toEqual({ result: NOT_FOUND, at: 1_500 })
    }
  })

  it("records how a lookup that started in time ended after the answer", async () => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, delays("lookup:2"))
      expect(seen).toEqual({ result: UNAVAILABLE, at: 1_200 })

      await harness.drain()
      expect(harness.state.lookups).toBe(1)
      expect(harness.state.audit.length).toBe(target === "missing" ? 0 : 1)
      expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([true])
      expect(attemptStates(harness)).toEqual(["completed"])
      expect(attemptReleases(harness)).toEqual([null])
    }
  })

  it.each<[string, Fault]>([
    ["its audit entry", fails("audit:2")],
    ["the end of its attempt", fails("finish:3")],
  ])("does not even confirm a denial to the holder without %s", async (_label, fault) => {
    const harness = setupTarget("own", (target) => {
      fault(target)
      target.state.on["connect:2"] = () => {
        target.state.grants = [grantOf("holder", { revokedAt: target.state.now })]
      }
    })

    expect(await harness.call()).toEqual(UNAVAILABLE)
  })

  it("closes an operation of the holder that is not an erasure before its audit fails", async () => {
    const harness = setupTarget("own", fails("audit:2"))
    harness.state.operations.set(ORGANIZATION, [
      operationOf("holder", { action: "project.publish" }),
    ])

    expect(await harness.call()).toEqual(NOT_FOUND)
    expect(harness.timer.now()).toBe(1_500)
  })

  it("waits for the common time without a transaction and inside every budget", async () => {
    const { harness } = await answer("another holder's", none)

    expect(harness.state.budgets).toEqual([
      { at: 0, budgetMs: 500 },
      { at: 0, budgetMs: 1_200 },
      { at: 0, budgetMs: 1_400 },
    ])
    const waiting = setupTarget("another holder's", none)
    const result = waiting.start()
    let openWhileWaiting = -1
    waiting.sleep(1_000).then(
      () => {
        openWhileWaiting = waiting.state.open
      },
      () => {}
    )
    await waiting.settle(result)
    expect(openWhileWaiting).toBe(0)
  })

  // Only the audit entry of another holder's operation makes the withdrawal wait for its lock. An
  // answer that depended on when it was confirmed would tell one from the other.
  it.each<[string, (harness: Harness) => Promise<void>, number, number, McpReadAlert["code"][]]>([
    ["waits", ({ sleep }) => sleep(1_000), 1_000, 1, []],
    [
      "fails after a wait",
      async ({ sleep }) => {
        await sleep(1_000)
        throw new Error("sentinel of the database")
      },
      1_000,
      0,
      ["read-failed"],
    ],
    [
      "outlasts the answer",
      ({ sleep }) => sleep(2_500),
      2_500,
      1,
      ["read-late", "attempt-not-finished"],
    ],
  ])("is missing although a withdrawal waits while the audit entry %s", async (_label, ...row) => {
    const [insert, confirmedAt, audited, codes] = row
    for (const target of ["another holder's", "missing"] as const) {
      const harness = setupTarget(target, at("audit:2", insert))
      const withdrawal = harness.sleep(100).then(harness.withdraw)

      expect(await harness.call()).toEqual(NOT_FOUND)
      expect(harness.timer.now()).toBe(1_500)
      await harness.drain()
      const exists = target === "another holder's"
      expect(await withdrawal).toBe(exists ? confirmedAt : 100)
      expect(harness.state.audit.length).toBe(exists ? audited : 0)
      expect(harness.state.alerts.map(({ code }) => code)).toEqual(exists ? codes : [])
      expect(attemptReleases(harness)).toEqual([null])

      // The next request authenticates again, whatever the last one was told.
      expect(await harness.call()).toEqual(UNAUTHENTICATED)
      expect(harness.state.lookups).toBe(1)
    }
  })

  it("refuses new calls and discovery alike once withdrawal is admitted", async () => {
    const run = async (target: "another holder's" | "missing") => {
      const harness = setupTarget(
        target,
        at("audit:2", ({ sleep }) => sleep(1_000))
      )
      const observe = async <T>(work: Promise<T>) => {
        const result = await work
        return { result, at: harness.timer.now() }
      }
      const call = observe(harness.start({ traceId: "first" }))
      const withdrawal = harness.sleep(100).then(harness.withdraw)
      const discovery = harness.sleep(150).then(() =>
        observe(
          harness.mcp.listTools({
            reference: REFERENCE,
            identity: HOLDER_IDENTITY,
            startedAt: harness.timer.now(),
          })
        )
      )
      const second = harness.sleep(150).then(() => observe(harness.start({ traceId: "second" })))
      const [firstResult, discoveryResult, secondResult] = await harness.settle(
        Promise.all([call, discovery, second, withdrawal])
      )
      expect(harness.state.lookups).toBe(1)
      expect(harness.state.audit.map(({ reason }) => reason)).toEqual(
        target === "missing" ? [] : ["not_owner"]
      )
      expect([...harness.state.attempts.values()].map(({ attempt }) => attempt.traceId)).toEqual([
        "first",
      ])
      expect(attemptStates(harness)).toEqual(["completed"])
      expect(attemptReleases(harness)).toEqual([null])
      expect(await harness.list()).toEqual(UNAUTHENTICATED)
      return { firstResult, discoveryResult, secondResult }
    }
    const absent = await run("missing")
    const another = await run("another holder's")
    const refusedAtAdmission = { result: UNAUTHENTICATED, at: 150 }
    expect(another).toEqual(absent)
    expect(absent).toEqual({
      firstResult: { result: NOT_FOUND, at: 1_500 },
      discoveryResult: refusedAtAdmission,
      secondResult: refusedAtAdmission,
    })
  })

  it.each<[string, Fault]>([
    [
      "expires in the wait of an audit entry",
      (harness) => {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 1_000)
        harness.state.on["audit:2"] = () => harness.sleep(1_100)
      },
    ],
    [
      "expires in the commit of the read",
      at("commit:2", ({ state }) => {
        state.now = LATER
      }),
    ],
    [
      "expires while the attempt ends",
      at("commit:3", ({ state }) => {
        state.now = LATER
      }),
    ],
    [
      "leads to another holder",
      at("commit:3", ({ state }) => {
        state.grants.push(grantOf("someone-else", { id: OTHER_GRANT }))
        state.authorization.userId = "someone-else"
      }),
    ],
  ])("is missing although the authorization then %s", async (_label, lose) => {
    for (const target of ["another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, lose)

      expect(seen).toEqual({ result: NOT_FOUND, at: 1_500 })
      expect(harness.state.audit.length).toBe(target === "missing" ? 0 : 1)
      expect(attemptStates(harness)).toEqual(["completed"])
      // Nothing asks for the authority again.
      expect(harness.state.budgets.length).toBe(3)
    }
  })

  it.each<[string, Fault]>([
    [
      "was withdrawn before the lock",
      at("authorization:2", async ({ withdraw }) => {
        await withdraw()
      }),
    ],
    [
      "expires in the wait for the lock",
      at("authorization:2", ({ state }) => {
        state.now = LATER
      }),
    ],
    [
      "expires in the last wait before the lookup",
      at("mark:2", ({ state }) => {
        state.now = LATER
      }),
    ],
  ])("looks for nothing when the authorization %s", async (_label, lose) => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, lose)

      expect(seen).toEqual({ result: UNAUTHENTICATED, at: 0 })
      expect(harness.state.lookups).toBe(0)
      expect(harness.state.audit).toEqual([])
      expect(attemptStates(harness)).toEqual(["refused"])
    }
  })

  it.each([1_198, 1_199])("refuses every target if the link expires at %i", async (ms) => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, (harness) => {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + ms)
        at("lookup:2", ({ sleep }) => sleep(1_199))(harness)
      })

      expect(seen).toEqual({ result: UNAUTHENTICATED, at: 1_199 })
      expect(harness.state.lookups).toBe(1)
      expect(harness.state.trail).not.toContain("grants:2")
      expect(harness.state.audit).toEqual([])
      expect(attemptStates(harness)).toEqual(["refused"])
      expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([false])
      expect(attemptReleases(harness)).toEqual([null])
    }
  })

  it.each<[string, Fault, McpAttemptState, string[]]>([
    ["is confirmed", none, "refused", []],
    ["fails", fails("rollback:2"), "failed", ["read-failed"]],
  ])("does not dispatch a lookup for an expired link when rollback %s", async (
    _label,
    rollback,
    end,
    alerts
  ) => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, (harness) => {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 1_199)
        // The first clock reading is the check after markRead. The next one is at dispatch.
        resumes("mark:2", 1_198, 1_199)(harness)
        rollback(harness)
      })

      expect(seen).toEqual({ result: UNAUTHENTICATED, at: 1_199 })
      expect(harness.state.lookups).toBe(0)
      expect(harness.state.audit).toEqual([])
      expect(attemptStates(harness)).toEqual([end])
      expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([false])
      expect(attemptReleases(harness)).toEqual([null])
      expect(harness.state.alerts.map(({ code }) => code)).toEqual(alerts)
    }
  })

  const lossWaits = [
    [1_199, UNAUTHENTICATED],
    [1_200, UNAVAILABLE],
    [1_300, UNAVAILABLE],
  ] as const
  const lossSteps = ["authorization:2", "mark:2", "lookup:2", "grants:2"] as const
  const rollbacks: [string, boolean, Fault, McpAttemptState][] = [
    ["is delayed", true, at("rollback:2", ({ sleep }) => sleep(250)), "refused"],
    ["fails quickly", false, fails("rollback:2"), "failed"],
    [
      "fails after a wait",
      true,
      at("rollback:2", async ({ sleep }) => {
        await sleep(250)
        throw new Error("sentinel of the rollback")
      }),
      "failed",
    ],
  ]
  describe.each(lossSteps)("loss of the authorization at %s", (step) => {
    it.each(rollbacks)("keeps the refusal if rollback %s", async (_label, slow, rollback, end) => {
      // P2 only checks grants when the operation belongs to the holder.
      const targets: Target[] =
        step === "grants:2" ? ["own"] : ["own", "another holder's", "missing"]
      for (const [ms, expected] of lossWaits) {
        for (const target of targets) {
          const { harness, seen } = await answer(target, (harness) => {
            harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 1_199)
            at(step, ({ sleep }) => sleep(ms))(harness)
            rollback(harness)
          })

          expect(seen.at).toBeLessThanOrEqual(1_200)
          if (slow || ms >= 1_200) expect(attemptStates(harness)).toEqual(["pending"])
          if (slow) expect(harness.state.open).toBe(1)

          await harness.drain()
          expect(harness.state.open).toBe(0)
          expect(harness.state.lookups).toBe(step === "lookup:2" || step === "grants:2" ? 1 : 0)
          expect(harness.state.trail.includes("grants:2")).toBe(step === "grants:2")
          expect(harness.state.audit).toEqual([])
          expect(attemptStates(harness)).toEqual([end])
          expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([false])
          expect(attemptGrants(harness)).toEqual([[null, null]])
          expect(attemptReleases(harness)).toEqual([null])
          const alerts = harness.state.alerts.map(({ code }) => code)
          expect(alerts).toEqual([
            ...(slow || ms >= 1_200 ? ["read-late"] : []),
            ...(slow ? ["attempt-not-finished"] : []),
            ...(end === "failed" ? ["read-failed"] : []),
          ])
          expect(seen.result).toEqual(expected)
        }
      }
    })
  })

  describe.each(["mark:2", "lookup:2", "grants:2"] as const)("port rejection at %s", (step) => {
    it.each([1_199, 1_200, 1_300])("checks the link even when the wait fails at %i", async (ms) => {
      const targets: Target[] =
        step === "grants:2" ? ["own"] : ["own", "another holder's", "missing"]
      for (const target of targets) {
        for (const expired of [true, false]) {
          const { harness, seen } = await answer(target, (harness) => {
            const { state } = harness
            if (expired) state.authorization.expiresAt = new Date(state.now.getTime() + 1_199)
            at(step, async ({ sleep }) => {
              await sleep(ms)
              throw new Error("sentinel of the read port")
            })(harness)
          })

          const inTime = ms < 1_200
          await harness.drain()
          expect(seen).toEqual({
            result: inTime && expired ? UNAUTHENTICATED : UNAVAILABLE,
            at: Math.min(ms, 1_200),
          })
          expect(harness.state.lookups).toBe(step === "mark:2" ? 0 : 1)
          expect(harness.state.audit).toEqual([])
          expect(attemptStates(harness)).toEqual(["failed"])
          expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([false])
          expect(attemptGrants(harness)).toEqual([[null, null]])
          expect(harness.state.alerts.map(({ code }) => code)).toEqual([
            ...(inTime ? [] : ["read-late"]),
            ...(inTime || expired ? ["read-failed"] : []),
          ])
        }
      }
    })
  })

  it.each(["connect:2", "authorization:2"] as const)(
    "does not infer authentication when %s fails before acquiring the link",
    async (step) => {
      const { harness, seen } = await answer("own", (harness) => {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 1_199)
        at(step, async ({ sleep }) => {
          await sleep(1_199)
          throw new Error("sentinel of acquisition")
        })(harness)
      })

      expect(seen).toEqual({ result: UNAVAILABLE, at: 1_199 })
      expect(harness.state.lookups).toBe(0)
      expect(harness.state.audit).toEqual([])
      expect(attemptStates(harness)).toEqual(["failed"])
      expect(harness.state.alerts.map(({ code }) => code)).toEqual(["read-failed"])
    }
  )

  it("keeps the unauthenticated reply and reconciles a rejected lookup after rollback", async () => {
    const { harness, seen } = await answer("another holder's", (harness) => {
      harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 1_199)
      at("lookup:2", async ({ sleep }) => {
        await sleep(1_199)
        throw new Error("sentinel of the lookup")
      })(harness)
      at("rollback:2", ({ sleep }) => sleep(250))(harness)
    })

    expect(seen).toEqual({ result: UNAUTHENTICATED, at: 1_200 })
    expect(attemptStates(harness)).toEqual(["pending"])
    await harness.drain()
    expect(attemptStates(harness)).toEqual(["failed"])
    expect(harness.state.audit).toEqual([])
    expect(harness.state.alerts.map(({ code }) => code)).toEqual([
      "read-late",
      "attempt-not-finished",
      "read-failed",
    ])
  })

  it.each([
    ["is confirmed", none, "refused", []],
    ["fails", fails("rollback:2"), "failed", ["read-failed"]],
  ] as const)("does not wait for a slow finish when rollback %s", async (
    _label,
    rollback,
    outcome,
    codes
  ) => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, (harness) => {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 1_199)
        at("mark:2", ({ sleep }) => sleep(1_199))(harness)
        rollback(harness)
        at("finish:3", ({ sleep }) => sleep(251))(harness)
      })
      const { state } = harness
      expect(seen.result).toEqual(UNAUTHENTICATED)
      expect(seen.at).toBeLessThanOrEqual(1_200)
      expect(attemptStates(harness)).toEqual(["pending"])
      expect(state.alerts.map(({ code }) => code)).toEqual(codes)
      expect(await harness.settle(harness.mcp.close(400))).toBe(true)
      expect(harness.timer.now()).toBe(1_450)
      await harness.drain()

      const [attemptId] = state.attempts.keys()
      expect(state.alerts).toEqual(
        [...codes, "attempt-not-finished"].map((code) => ({ code, attemptId }))
      )
      expect(attemptStates(harness)).toEqual([outcome])
      expect(attemptGrants(harness)).toEqual([[null, null]])
      expect([...state.attempts.values()].map(({ read }) => read)).toEqual([false])
      expect(state.lookups).toBe(0)
      expect(state.audit).toEqual([])
      expect(state.trail.filter((step) => step === "finish:3")).toHaveLength(1)
    }
  })

  it("keeps both hidden answers when the link expires only after the decision", async () => {
    for (const target of ["another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, (harness) => {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 1_200)
        at("lookup:2", ({ sleep }) => sleep(1_199))(harness)
        at("audit:2", ({ sleep }) => sleep(401))(harness)
      })

      expect(seen).toEqual({ result: NOT_FOUND, at: 1_500 })
      expect(harness.state.audit).toEqual([])
      await harness.drain()
      expect(harness.state.audit.length).toBe(target === "missing" ? 0 : 1)
      expect(attemptStates(harness)).toEqual(["completed"])
      expect(attemptReleases(harness)).toEqual([null])
    }
  })

  it("closes an operation that is not an erasure although the authorization then expires", async () => {
    const harness = setupTarget(
      "own",
      at("grants:2", ({ state }) => {
        state.now = LATER
      })
    )
    harness.state.operations.set(ORGANIZATION, [
      operationOf("holder", { action: "project.publish" }),
    ])

    expect(await harness.call()).toEqual(NOT_FOUND)
    expect(harness.timer.now()).toBe(1_500)
  })

  it("reports a fixed code and the attempt, and survives a queue that fails", async () => {
    const { harness } = await answer("another holder's", fails("audit:2"))
    const [id] = [...harness.state.attempts.keys()]
    expect(harness.state.alerts).toEqual([{ code: "read-failed", attemptId: id }])

    const broken = setupTarget("another holder's", fails("audit:2"))
    broken.state.alerts.push = () => {
      throw new Error("the log is closed")
    }
    expect(await broken.call()).toEqual(NOT_FOUND)
  })

  it("answers both hidden results alike while a slow destination takes the alert of one", async () => {
    for (const target of ["another holder's", "missing"] as const) {
      const harness = setupTarget(target, fails("audit:2"))
      const delivered: McpReadAlert[] = []
      const deliver = async () => {
        await harness.sleep(100)
        for (const alert of harness.alerts.take().alerts) {
          await harness.sleep(10_000)
          delivered.push(alert)
        }
      }
      const delivering = deliver()

      expect(await harness.call()).toEqual(NOT_FOUND)
      expect(harness.timer.now()).toBe(1_500)
      expect(delivered).toEqual([])
      // Neither does the shutdown wait for the destination.
      expect(await harness.settle(harness.mcp.close(1_900))).toBe(true)
      expect(harness.timer.now()).toBe(1_500)

      await harness.settle(delivering)
      const [attemptId] = harness.state.attempts.keys()
      expect(delivered).toEqual(target === "missing" ? [] : [{ code: "read-failed", attemptId }])
    }
  })

  it("answers both hidden results alike when the queue is full, and still leads to the attempts", async () => {
    for (const target of ["another holder's", "missing"] as const) {
      const harness = setupTarget(target, fails("audit:2"), { alertCapacity: 1 })
      for (const instant of [1_500, 3_000, 4_500]) {
        expect(await harness.call()).toEqual(NOT_FOUND)
        expect(harness.timer.now()).toBe(instant)
      }

      const [first, second, third] = harness.state.attempts.keys()
      expect(harness.alerts.take()).toEqual(
        target === "missing"
          ? { alerts: [], overflow: null }
          : {
              alerts: [{ code: "read-failed", attemptId: first }],
              overflow: { dropped: 2, from: second, to: third },
            }
      )
    }
  })
})

describe("alert queue", () => {
  it("keeps the first alerts and the interval of the others, in any order", () => {
    const queue = createAlertQueue(1)
    queue.offer({ code: "read-late", attemptId: "b" })
    queue.offer({ code: "closed-with-work", attemptId: null })
    queue.offer({ code: "read-failed", attemptId: "d" })
    queue.offer({ code: "read-failed", attemptId: "a" })
    queue.offer({ code: "read-failed", attemptId: "c" })

    expect(queue.take()).toEqual({
      alerts: [{ code: "read-late", attemptId: "b" }],
      overflow: { dropped: 4, from: "a", to: "d" },
    })
    // There is room again.
    queue.offer({ code: "discovery-failed", attemptId: null })
    expect(queue.take()).toEqual({
      alerts: [{ code: "discovery-failed", attemptId: null }],
      overflow: null,
    })
  })
})

describe("grants of the read and of its release (Spec 007, sections 4 and 8)", () => {
  it("keeps the grant that P2 chose in any order of the rows, with a single audit entry", async () => {
    const admin = grantOf("holder")
    const otherAdmin = grantOf("holder", { id: OTHER_GRANT })
    const owner = grantOf("holder", { id: OTHER_GRANT, role: "owner" })
    for (const [grants, chosen] of [
      [[admin, owner], OTHER_GRANT],
      [[owner, admin], OTHER_GRANT],
      [[admin, otherAdmin], GRANT],
      [[otherAdmin, admin], GRANT],
    ] as const) {
      const harness = setup()
      harness.state.grants = [...grants]

      expect((await harness.call()).kind).toBe("succeeded")
      expect(attemptGrants(harness)).toEqual([[chosen, chosen]])
      expect(harness.state.audit.length).toBe(1)
    }
  })

  it.each<[string, Fault, string | null]>([
    ["its audit entry fails", fails("audit:2"), null],
    ["its own write fails", fails("allow:2"), null],
    ["the commit fails", fails("commit:2"), null],
    ["the commit is lost", loses("commit:2"), null],
    ["only the answer of the commit is lost", loses("confirmation:2"), GRANT],
  ])("keeps the grant exactly when the read is kept: %s", async (_label, fault, grantId) => {
    const { harness, seen } = await answer("own", fault)

    expect(seen.result).toEqual(UNAVAILABLE)
    expect(attemptGrants(harness)).toEqual([[grantId, null]])
    const kept = grantId !== null
    expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([kept])
    expect(harness.state.audit.length).toBe(kept ? 1 : 0)
  })

  it("releases nothing for a hidden result or a denial", async () => {
    for (const target of ["another holder's", "missing"] as const) {
      const { harness } = await answer(target, none)
      expect(attemptGrants(harness)).toEqual([[null, null]])
    }
    const revoke = at("connect:2", ({ state }) => {
      state.grants = [grantOf("holder", { revokedAt: state.now })]
    })
    const denied = await answer("own", revoke)
    expect(denied.seen.result).toEqual(FORBIDDEN)
    expect(attemptGrants(denied.harness)).toEqual([[null, null]])
  })

  it("records the grant behind the release when the one of the read was revoked", async () => {
    const { harness, seen } = await answer(
      "own",
      at("commit:3", ({ state }) => {
        state.grants = [
          grantOf("holder", { revokedAt: state.now }),
          grantOf("holder", { id: OTHER_GRANT }),
        ]
      })
    )

    expect(seen.result.kind).toBe("succeeded")
    expect(attemptGrants(harness)).toEqual([[GRANT, OTHER_GRANT]])
  })

  const withdraw = ({ state }: Harness) => {
    state.authorization.revokedAt = state.now
  }
  const expire = ({ state }: Harness) => {
    state.now = LATER
  }
  const expireGrant =
    (step: `${Step}:${number}`): Fault =>
    (harness) => {
      harness.state.authorization.expiresAt = new Date(LATER.getTime() + 60_000)
      harness.state.grants = [grantOf("holder", { expiresAt: LATER })]
      at(step, expire)(harness)
    }

  it.each<[string, Fault, McpToolResult]>([
    ["withdrawal before the lock", at("authorization:4", withdraw), UNAUTHENTICATED],
    [
      "revocation before the lock of the grants",
      at("grants:4", ({ state }) => {
        state.grants = [grantOf("holder", { revokedAt: state.now })]
      }),
      FORBIDDEN,
    ],
    ["expiration in the wait for a connection", at("connect:4", expire), UNAUTHENTICATED],
    ["expiration in the wait for the grants", at("grants:4", expire), UNAUTHENTICATED],
    ["expiration in the write of the release", at("release:4", expire), UNAUTHENTICATED],
    ["expiration of the grant in its wait", expireGrant("grants:4"), FORBIDDEN],
    ["expiration of the grant in the write", expireGrant("release:4"), FORBIDDEN],
    [
      "loss of the scope",
      at("authorization:4", ({ state }) => {
        state.authorization.scopes = []
      }),
      { kind: "tool-unavailable" },
    ],
  ])("records the refusal, and not a release, after a %s", async (_label, fault, refusal) => {
    const { harness, seen } = await answer("own", fault)

    expect(seen.result).toEqual(refusal)
    const reason = refusal.kind === "failed" ? "forbidden" : refusal.kind
    expect(attemptReleases(harness)).toEqual([{ decision: "refused", reason }])
    // The read keeps its own decision.
    expect(attemptGrants(harness)).toEqual([[GRANT, null]])
    expect(attemptStates(harness)).toEqual(["completed"])
    expect(harness.state.alerts).toEqual([])
    expect(harness.state.budgets.length).toBe(4)
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.length).toBe(1)
  })

  const REFUSED: McpRelease = { decision: "refused", reason: "unauthenticated" }
  it.each<[string, Fault, McpRelease | null]>([
    ["its write fails", fails("release:4"), null],
    ["its write takes too long", delays("release:4"), null],
    ["its commit fails", fails("commit:4"), null],
    ["its commit is lost", loses("commit:4"), null],
    ["only the answer of its commit is lost", loses("confirmation:4"), REFUSED],
  ])("leaves a refusal that is not confirmed to an alert: %s", async (_label, fault, release) => {
    const { harness, seen } = await answer("own", (target) => {
      fault(target)
      at("authorization:4", withdraw)(target)
    })

    expect(seen.result).toEqual(UNAVAILABLE)
    await harness.drain()
    expect(harness.state.alerts.map(({ code }) => code)).toEqual(["authority-not-confirmed"])
    expect(attemptReleases(harness)).toEqual([release])
    expect(attemptGrants(harness)).toEqual([[GRANT, null]])
    expect(attemptStates(harness)).toEqual(["completed"])
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.length).toBe(1)
    expect(harness.state.budgets.length).toBe(4)
  })

  // From the audit entry on, P2 has decided the read.
  const LOST_AFTER_DECISION = (["audit:2", "allow:2", "commit:2"] as const).flatMap(
    (step): [string, Fault, McpToolResult, McpRelease][] => [
      [`the authorization in ${step}`, at(step, expire), UNAUTHENTICATED, REFUSED],
      [
        `the last grant in ${step}`,
        expireGrant(step),
        FORBIDDEN,
        { decision: "refused", reason: "forbidden" },
      ],
    ]
  )
  it.each(LOST_AFTER_DECISION)(
    "keeps the read and records the refusal after the loss of %s, even if it comes back",
    async (_label, lose, refusal, release) => {
      const restore = at("connect:4", ({ state }) => {
        state.authorization.expiresAt = new Date(LATER.getTime() + 3_600_000)
        state.grants = [grantOf("holder", { id: OTHER_GRANT })]
      })
      for (const then of [none, restore]) {
        const { harness, seen } = await answer("own", (target) => {
          lose(target)
          then(target)
        })

        expect(seen.result).toEqual(refusal)
        expect(attemptReleases(harness)).toEqual([release])
        // The read was committed, and keeps its own decision and its audit entry.
        expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([true])
        expect(attemptGrants(harness)).toEqual([[GRANT, null]])
        expect(attemptStates(harness)).toEqual(["refused"])
        expect(harness.state.alerts).toEqual([])
        expect(harness.state.lookups).toBe(1)
        expect(harness.state.audit.length).toBe(1)
        expect(harness.state.budgets.length).toBe(4)
      }
    }
  )

  it.each<[string, Fault, McpReadAlert["code"], McpAttemptState, boolean]>([
    ["the attempt fails to end", fails("finish:3"), "attempt-not-finished", "pending", false],
    ["its write fails", fails("release:4"), "authority-not-confirmed", "refused", false],
    ["its write takes too long", delays("release:4"), "authority-not-confirmed", "refused", false],
    ["its commit fails", fails("commit:4"), "authority-not-confirmed", "refused", false],
    ["its commit is lost", loses("commit:4"), "authority-not-confirmed", "refused", false],
    [
      "only the answer of its commit is lost",
      loses("confirmation:4"),
      "authority-not-confirmed",
      "refused",
      true,
    ],
  ])("is unavailable after such a loss when %s", async (_label, fault, ...expected) => {
    const [code, state, recorded] = expected
    for (const [, lose, , release] of LOST_AFTER_DECISION) {
      const { harness, seen } = await answer("own", (target) => {
        lose(target)
        fault(target)
      })

      expect(seen.result).toEqual(UNAVAILABLE)
      await harness.drain()
      expect(harness.state.alerts.map((alert) => alert.code)).toEqual([code])
      expect(attemptReleases(harness)).toEqual([recorded ? release : null])
      expect(attemptStates(harness)).toEqual([state])
      expect(harness.state.lookups).toBe(1)
      expect(harness.state.audit.length).toBe(1)
    }
  })

  it.each<[string, Fault, McpAttemptState, boolean]>([
    ["its mark fails", fails("allow:2"), "failed", false],
    ["its commit fails", fails("commit:2"), "failed", false],
    ["its commit is lost", loses("commit:2"), "uncertain", false],
    ["only the answer of its commit is lost", loses("confirmation:2"), "uncertain", true],
  ])("claims no read after a loss in its audit when %s", async (_label, fault, state, kept) => {
    for (const lose of [at("audit:2", expire), expireGrant("audit:2")]) {
      const { harness, seen } = await answer("own", (target) => {
        lose(target)
        fault(target)
      })

      expect(seen.result).toEqual(UNAVAILABLE)
      expect(harness.state.alerts.map(({ code }) => code)).toEqual([
        state === "failed" ? "read-failed" : "commit-uncertain",
      ])
      expect(attemptStates(harness)).toEqual([state])
      expect([...harness.state.attempts.values()].map(({ read }) => read)).toEqual([kept])
      expect(attemptGrants(harness)).toEqual([[kept ? GRANT : null, null]])
      expect(attemptReleases(harness)).toEqual([null])
      expect(harness.state.audit.length).toBe(kept ? 1 : 0)
      expect(harness.state.budgets.length).toBe(3)
    }
  })

  const AFTER_AUTHORIZATION = new Date(LATER.getTime() + 60_000)
  const REVOKED = [grantOf("holder", { revokedAt: LATER })]
  // Each one after another loss, which the read observed in its audit.
  it.each<[string, Fault, Fault, McpToolResult]>([
    [
      "the withdrawal after the last grant",
      expireGrant("audit:2"),
      at("commit:3", withdraw),
      UNAUTHENTICATED,
    ],
    [
      "the scope after the last grant",
      expireGrant("audit:2"),
      at("commit:3", ({ state }) => {
        state.authorization.scopes = []
      }),
      { kind: "tool-unavailable" },
    ],
    [
      "the authorization that expires in the write after the last grant",
      expireGrant("audit:2"),
      at("release:4", ({ state }) => {
        state.now = AFTER_AUTHORIZATION
      }),
      UNAUTHENTICATED,
    ],
    [
      "the authorization that came back before the last grant",
      at("audit:2", expire),
      at("connect:4", ({ state }) => {
        state.authorization.expiresAt = AFTER_AUTHORIZATION
        state.grants = REVOKED
      }),
      UNAUTHENTICATED,
    ],
    [
      "the last grant after a withdrawal that did not last",
      expireGrant("audit:2"),
      (harness) => {
        at("commit:3", withdraw)(harness)
        at("connect:4", ({ state }) => {
          state.authorization.revokedAt = null
        })(harness)
      },
      FORBIDDEN,
    ],
  ])("refuses for the gravest loss: %s", async (_label, lose, loseAgain, refusal) => {
    const { harness, seen } = await answer("own", (target) => {
      lose(target)
      loseAgain(target)
    })

    expect(seen.result).toEqual(refusal)
    const reason = refusal.kind === "failed" ? "forbidden" : refusal.kind
    expect(attemptReleases(harness)).toEqual([{ decision: "refused", reason }])
    expect(attemptGrants(harness)).toEqual([[GRANT, null]])
    expect(attemptStates(harness)).toEqual(["refused"])
    expect(harness.state.alerts).toEqual([])
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.length).toBe(1)
    expect(harness.state.budgets.length).toBe(4)
  })

  it("refuses for an authorization that expires while the loss of its scope is recorded", async () => {
    const { harness, seen } = await answer("own", (target) => {
      at("commit:3", ({ state }) => {
        state.authorization.scopes = []
      })(target)
      at("release:4", expire)(target)
    })

    expect(seen.result).toEqual(UNAUTHENTICATED)
    expect(attemptReleases(harness)).toEqual([REFUSED])
    expect(harness.state.trail.filter((step) => step === "release:4").length).toBe(2)
  })

  describe.each([
    ["forbidden", FORBIDDEN],
    ["tool-unavailable", { kind: "tool-unavailable" }],
  ] as const)("final refusal for %s", (reason, refusal) => {
    it.each<[string, Fault, McpToolResult, string[]]>([
      ["commit", at("commit:4", expire), UNAUTHENTICATED, []],
      ["confirmation", at("confirmation:4", expire), UNAUTHENTICATED, []],
      ["withdrawal after commit", at("confirmation:4", withdraw), refusal, []],
      [
        "confirmation that is lost after expiry",
        at("confirmation:4", (harness) => {
          expire(harness)
          throw new CommitUncertainError()
        }),
        UNAVAILABLE,
        ["authority-not-confirmed"],
      ],
    ])("keeps the recorded reason at %s", async (_label, fault, result, codes) => {
      const { harness, seen } = await answer("own", (harness) => {
        harness.state.on["commit:3"] = () => {
          if (reason === "forbidden") {
            harness.state.grants = [grantOf("holder", { revokedAt: harness.state.now })]
          } else {
            harness.state.authorization.scopes = []
          }
        }
        fault(harness)
      })

      expect(seen.result).toEqual(result)
      expect(attemptReleases(harness)).toEqual([{ decision: "refused", reason }])
      expect(attemptStates(harness)).toEqual(["completed"])
      expect(harness.state.lookups).toBe(1)
      expect(harness.state.audit.length).toBe(1)
      expect(harness.state.budgets.length).toBe(4)
      expect(harness.state.alerts.map(({ code }) => code)).toEqual(codes)
    })
  })

  it("keeps both hidden results alike after both losses", async () => {
    for (const target of ["another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, (harness) => {
        expireGrant("audit:2")(harness)
        at("commit:3", withdraw)(harness)
      })

      expect(seen).toEqual({ result: NOT_FOUND, at: 1_500 })
      expect(attemptReleases(harness)).toEqual([null])
      expect(harness.state.budgets.length).toBe(3)
    }
  })

  it("refuses a second call while withdrawal still waits for the first", async () => {
    const harness = setupTarget("own", at("audit:2", ({ sleep }) => sleep(300)))
    const first = harness.start({ traceId: "first" })
    const withdrawal = harness.sleep(100).then(harness.withdraw)
    const second = harness.sleep(150).then(async () => {
      const result = await harness.start({ traceId: "second" })
      return { result, at: harness.timer.now() }
    })

    expect(await harness.settle(Promise.all([first, withdrawal, second]))).toEqual([
      UNAUTHENTICATED,
      300,
      { result: UNAUTHENTICATED, at: 150 },
    ])
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.map(({ traceId }) => traceId)).toEqual(["first"])
    expect([...harness.state.attempts.values()].map(({ attempt }) => attempt.traceId)).toEqual([
      "first",
    ])
    expect(attemptReleases(harness)).toEqual([REFUSED])
    expect(harness.state.trail.filter((step) => step.startsWith("connect:"))).toEqual([
      "connect:1",
      "connect:2",
      "connect:3",
      "connect:4",
      "connect:5",
    ])
  })

  it("delivers a release that a concurrent withdrawal waited for and follows", async () => {
    const trail: string[] = []
    let withdrawal: Promise<unknown> | undefined
    const harness = setupTarget("own", (target) => {
      at("release:4", ({ withdraw }) => {
        withdrawal = withdraw().then(() => trail.push("withdrawn"))
      })(target)
      at("commit:4", async () => {
        // Time for a withdrawal that did not wait for the lock.
        await target.sleep(10)
        trail.push("released")
      })(target)
      at("confirmation:4", async () => {
        await withdrawal
        trail.push("confirmed")
      })(target)
    })

    const result = await harness.call()
    expect(result.kind).toBe("succeeded")
    expect(trail).toEqual(["released", "withdrawn", "confirmed"])
    expect(harness.timer.now()).toBe(10)
    expect(attemptReleases(harness)).toEqual([{ decision: "released", grantId: GRANT }])
    expect(harness.state.trail.filter((step) => step === "release:4").length).toBe(1)
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.budgets.length).toBe(4)
    expect(await harness.call()).toEqual(UNAUTHENTICATED)
  })

  const THIRD_GRANT = "0190d5a0-0000-7000-8000-000000000023"
  const EVEN_LATER = new Date(LATER.getTime() + 60_000)
  const LAST = new Date(LATER.getTime() + 90_000)
  // P2 chooses the owner first, and the admin once the owner expired.
  const setupExpiringOwner = (): Harness => {
    const harness = setup()
    harness.state.authorization.expiresAt = new Date(LATER.getTime() + 120_000)
    harness.state.grants = [
      grantOf("holder"),
      grantOf("holder", { id: OTHER_GRANT, role: "owner", expiresAt: LATER }),
    ]
    return harness
  }
  const releaseWrites = ({ state }: Harness) =>
    state.trail.filter((step) => step === "release:4").length

  it.each<[`${Step}:${number}`, string, string, number]>([
    ["grants:2", GRANT, GRANT, 1],
    // The read keeps the grant of the decision that P2 audited.
    ["audit:2", OTHER_GRANT, GRANT, 1],
    ["allow:2", OTHER_GRANT, GRANT, 1],
    ["commit:2", OTHER_GRANT, GRANT, 1],
    ["confirmation:2", OTHER_GRANT, GRANT, 1],
    ["grants:4", OTHER_GRANT, GRANT, 1],
    ["release:4", OTHER_GRANT, GRANT, 2],
    // Already decided, under the locks, by a grant that was active.
    ["commit:4", OTHER_GRANT, OTHER_GRANT, 1],
  ])("names the grant of each decision: %s", async (step, read, released, writes) => {
    const harness = setupExpiringOwner()
    at(step, expire)(harness)

    expect((await harness.call()).kind).toBe("succeeded")
    expect(attemptGrants(harness)).toEqual([[read, released]])
    expect(releaseWrites(harness)).toBe(writes)
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.length).toBe(1)
    expect(harness.state.budgets.length).toBe(4)
  })

  describe.each(["replace", "append"] as const)("grants list: %s", (update) => {
    it.each([
      ["before", 49],
      ["after", 51],
    ] as const)("refuses when an owner is added %s expiry but after the read commits", async (
      _label,
      addedAt
    ) => {
      let committedDecisions: string[] = []
      const { harness, seen } = await answer("own", (harness) => {
        const { state } = harness
        const admin = grantOf("holder", { expiresAt: new Date(state.now.getTime() + 50) })
        state.grants = [admin]
        state.on["confirmation:2"] = async () => {
          // The audit is committed, but the read has not received confirmation yet.
          committedDecisions = state.audit.map(({ decision }) => decision)
          await harness.sleep(addedAt)
          const owner = grantOf("holder", { id: OTHER_GRANT, role: "owner" })
          if (update === "append") state.grants.push(owner)
          else state.grants = [admin, owner]
          await harness.sleep(100 - addedAt)
        }
      })

      expect(committedDecisions).toEqual(["allowed"])
      expect(seen).toEqual({ result: FORBIDDEN, at: 100 })
      expect(attemptStates(harness)).toEqual(["refused"])
      expect(attemptGrants(harness)).toEqual([[GRANT, null]])
      expect(attemptReleases(harness)).toEqual([{ decision: "refused", reason: "forbidden" }])
      expect(harness.state.lookups).toBe(1)
      expect(harness.state.audit.map(({ action, decision }) => [action, decision])).toEqual([
        ["operation.read", "allowed"],
      ])
      expect(harness.state.budgets.length).toBe(4)
      expect(releaseWrites(harness)).toBe(1)
    })
  })

  it("sees an in-place grant revocation only in the fresh release transaction", async () => {
    const { harness, seen } = await answer(
      "own",
      at("confirmation:2", ({ state }) => {
        state.grants[0]!.revokedAt = state.now
      })
    )

    expect(seen).toEqual({ result: FORBIDDEN, at: 0 })
    expect(attemptStates(harness)).toEqual(["completed"])
    expect(attemptGrants(harness)).toEqual([[GRANT, null]])
    expect(attemptReleases(harness)).toEqual([{ decision: "refused", reason: "forbidden" }])
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.map(({ decision }) => decision)).toEqual(["allowed"])
    expect(releaseWrites(harness)).toBe(1)
  })

  it.each([
    ["grant", "forbidden", FORBIDDEN],
    ["link", "unauthenticated", UNAUTHENTICATED],
  ] as const)("does not restore the read when the adapter extends the %s Date", async (
    subject,
    reason,
    result
  ) => {
    const { harness, seen } = await answer("own", (harness) => {
      const { state } = harness
      const expiresAt = new Date(state.now.getTime() + 50)
      if (subject === "grant") state.grants[0]!.expiresAt = expiresAt
      else state.authorization.expiresAt = expiresAt
      at("confirmation:2", async () => {
        await harness.sleep(100)
        expiresAt.setTime(state.now.getTime() + 200)
      })(harness)
    })

    expect(seen).toEqual({ result, at: 100 })
    expect(attemptStates(harness)).toEqual(["refused"])
    expect(attemptGrants(harness)).toEqual([[GRANT, null]])
    expect(attemptReleases(harness)).toEqual([{ decision: "refused", reason }])
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.map(({ decision }) => decision)).toEqual(["allowed"])
    expect(releaseWrites(harness)).toBe(1)
  })

  it.each<[string, (harness: Harness) => void | Promise<void>, McpToolResult]>([
    [
      "the grant changes again",
      ({ state }) => {
        state.now = EVEN_LATER
      },
      UNAVAILABLE,
    ],
    [
      "the correction fails",
      () => {
        throw new Error("sentinel of the database")
      },
      UNAVAILABLE,
    ],
    ["the correction takes too long", ({ sleep }) => sleep(2_500), UNAVAILABLE],
    [
      "no grant is left",
      ({ state }) => {
        state.now = LAST
      },
      FORBIDDEN,
    ],
  ])("releases nothing when a grant expires and then %s", async (_label, correct, result) => {
    const harness = setupExpiringOwner()
    harness.state.grants = [
      grantOf("holder", { id: OTHER_GRANT, role: "owner", expiresAt: LATER }),
      grantOf("holder", { expiresAt: EVEN_LATER }),
      grantOf("holder", { id: THIRD_GRANT, expiresAt: LAST }),
    ]
    let writes = 0
    harness.state.on["release:4"] = () => {
      writes += 1
      return writes === 1 ? expire(harness) : correct(harness)
    }

    expect(await harness.call()).toEqual(result)
    // Still allowed by another grant is not a lost authority: only its record is missing.
    expect(harness.state.alerts.map(({ code }) => code)).toEqual(
      result === UNAVAILABLE ? ["authority-not-confirmed"] : []
    )
    await harness.drain()
    // At most one correction, and then the refusal.
    const refused = result === FORBIDDEN
    expect(writes).toBe(refused ? 3 : 2)
    expect(attemptReleases(harness)).toEqual([
      refused ? { decision: "refused", reason: "forbidden" } : null,
    ])
    expect(attemptGrants(harness)).toEqual([[OTHER_GRANT, null]])
    expect(attemptStates(harness)).toEqual(["completed"])
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.length).toBe(1)
  })

  it.each<[string, Fault, string | null]>([
    ["its write fails", fails("release:4"), null],
    ["its commit fails", fails("commit:4"), null],
    ["its commit is lost", loses("commit:4"), null],
    ["it waits too long for a connection", delays("connect:4"), null],
    ["its write takes too long", delays("release:4"), null],
    // The record only says that the release was decided, never that the client got the state.
    ["only the answer of its commit is lost", loses("confirmation:4"), GRANT],
    ["its commit takes too long", delays("commit:4"), GRANT],
  ])("does not deliver the state without a confirmed release: %s", async (_label, fault, by) => {
    const { harness, seen } = await answer("own", fault)

    expect(seen.result).toEqual(UNAVAILABLE)
    expect(harness.state.alerts.map(({ code }) => code)).toEqual(["authority-not-confirmed"])
    await harness.drain()
    expect(attemptGrants(harness)).toEqual([[GRANT, by]])
    expect(attemptStates(harness)).toEqual(["completed"])
  })

  it("delivers the state after the commit of the release without another transaction", async () => {
    const { harness, seen } = await answer("own", at("confirmation:4", withdraw))

    expect(seen.result.kind).toBe("succeeded")
    expect(attemptGrants(harness)).toEqual([[GRANT, GRANT]])
    expect(harness.state.budgets.length).toBe(4)
  })

  it("does not deliver the state when the authorization expires during that commit", async () => {
    const { harness, seen } = await answer("own", at("commit:4", expire))

    expect(seen.result).toEqual(UNAUTHENTICATED)
    expect(attemptGrants(harness)).toEqual([[GRANT, GRANT]])
  })
})

describe("read commits that settle after the alarm", () => {
  it.each([
    ["confirmation:2", 1_300, "uncertain"],
    ["confirmation:2", 1_600, "uncertain"],
    ["commit:2", 1_600, "completed"],
  ] as const)("records a late %s ending at %i", async (step, endsAt, outcome) => {
    const uncertain = outcome === "uncertain"
    for (const target of ["own", "another holder's", "missing"] as const) {
      const harness = setupTarget(target, (harness) => {
        at("lookup:2", ({ sleep }) => sleep(1_198))(harness)
        at(step, async ({ sleep }) => {
          await sleep(endsAt - 1_198)
          if (uncertain) throw new Error("sentinel of the confirmation")
        })(harness)
      })
      const { state } = harness
      const response = harness.start().then((result) => ({ result, at: harness.timer.now() }))
      const decisions = target === "missing" ? [] : [target === "own" ? "allowed" : "denied"]

      await harness.settle(harness.sleep(1_199))
      expect(state.alerts).toEqual([])
      await harness.settle(harness.sleep(1))
      const [attemptId] = state.attempts.keys()
      const late = { code: "read-late", attemptId }
      expect(state.alerts).toEqual([late])
      expect(attemptStates(harness)).toEqual(["pending"])
      expect([...state.attempts.values()].map(({ read }) => read)).toEqual([uncertain])
      expect(state.audit.map(({ decision }) => decision)).toEqual(uncertain ? decisions : [])

      const notFinished = { code: "attempt-not-finished", attemptId }
      if (endsAt > 1_400) {
        await harness.settle(harness.sleep(200))
        expect(state.alerts).toEqual([late, notFinished])
        expect(attemptStates(harness)).toEqual(["pending"])
      }
      await harness.drain()
      expect(await response).toEqual(
        target === "own"
          ? { result: UNAVAILABLE, at: 1_200 }
          : { result: NOT_FOUND, at: 1_500 }
      )
      expect(state.alerts).toEqual([
        late,
        ...(endsAt > 1_400 ? [notFinished] : []),
        ...(uncertain ? [{ code: "commit-uncertain", attemptId }] : []),
      ])
      expect(attemptStates(harness)).toEqual([outcome])
      expect([...state.attempts.values()].map(({ read }) => read)).toEqual([true])
      expect(attemptGrants(harness)).toEqual([[target === "own" ? GRANT : null, null]])
      expect(state.audit.map(({ decision }) => decision)).toEqual(decisions)
      expect(state.lookups).toBe(1)
      expect(state.budgets.length).toBe(3)
    }
  })
})

describe("absolute deadline for confirming the end of an admitted attempt", () => {
  it.each([
    [1_399, false],
    [1_400, false],
    [1_450, false],
    [1_551, false],
    [1_399, true],
    [1_400, true],
    [1_450, true],
  ] as const)("checks confirmation at %i (delayed alarm: %s)", async (confirmedAt, busy) => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const harness = setupTarget(target, (harness) => {
        at("confirmation:2", async ({ sleep }) => {
          await sleep(1_300)
          throw new Error("sentinel of the confirmation")
        })(harness)
        at("confirmation:3", async ({ sleep, advance }) => {
          if (busy) advance(confirmedAt - 1_300)
          else await sleep(confirmedAt - 1_300)
        })(harness)
      })
      const { state } = harness
      const response = harness.start().then((result) => ({ result, at: harness.timer.now() }))
      await harness.settle(harness.sleep(1_199))
      await harness.settle(harness.sleep(1))
      const [attemptId] = state.attempts.keys()
      expect(state.alerts).toEqual([{ code: "read-late", attemptId }])
      if (!busy && confirmedAt === 1_450) {
        await harness.settle(harness.sleep(200))
        expect(state.open).toBe(1)
        expect(state.alerts.map(({ code }) => code)).toEqual([
          "read-late",
          "commit-uncertain",
          "attempt-not-finished",
        ])
      }
      await harness.drain()
      expect(await response).toEqual(
        target === "own"
          ? { result: UNAVAILABLE, at: 1_200 }
          : { result: NOT_FOUND, at: 1_500 }
      )
      expect(state.alerts).toEqual(
        [
          "read-late",
          "commit-uncertain",
          ...(confirmedAt >= 1_400 ? ["attempt-not-finished"] : []),
        ].map((code) => ({ code, attemptId }))
      )
      expect(attemptStates(harness)).toEqual(["uncertain"])
      expect(attemptGrants(harness)).toEqual([[target === "own" ? GRANT : null, null]])
      expect(state.audit.map(({ decision }) => decision)).toEqual(
        target === "missing" ? [] : [target === "own" ? "allowed" : "denied"]
      )
      expect(state.lookups).toBe(1)
      expect(state.budgets).toHaveLength(3)
      expect(state.budgets[2]).toEqual({ at: 1_300, budgetMs: 200 })
      expect(state.trail.filter((step) => step === "finish:3")).toHaveLength(1)
    }
  })
})

// The time passes inside a step and the alarm of the stage only rings afterwards.
describe("stages that end after their time before the alarm rings", () => {
  it("does not look for anything after a late admission", async () => {
    const { harness, seen } = await answer("own", overruns("commit:1", 600))

    expect(seen).toEqual({ result: UNAVAILABLE, at: 600 })
    await harness.drain()
    expect(harness.state.lookups).toBe(0)
    expect(attemptStates(harness)).toEqual(["failed"])
  })

  it.each<[string, Fault, McpAttemptState]>([
    ["was committed", overruns("commit:2", 1_300), "completed"],
    [
      "failed",
      at("commit:2", ({ advance }) => {
        advance(1_300)
        throw new Error("sentinel of the database")
      }),
      "failed",
    ],
    [
      "has no answer",
      at("commit:2", ({ advance }) => {
        advance(1_300)
        throw new CommitUncertainError()
      }),
      "uncertain",
    ],
  ])("records how a late read really ended when it %s", async (_label, fault, outcome) => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const { harness, seen } = await answer(target, fault)
      const { state } = harness
      expect(seen).toEqual(
        target === "own"
          ? { result: UNAVAILABLE, at: 1_300 }
          : { result: NOT_FOUND, at: 1_500 }
      )
      await harness.drain()
      const [attemptId] = state.attempts.keys()
      expect(state.alerts).toEqual([
        { code: "read-late", attemptId },
        ...(outcome === "uncertain" ? [{ code: "commit-uncertain", attemptId }] : []),
      ])
      expect(attemptStates(harness)).toEqual([outcome])
      const committed = outcome === "completed"
      expect([...state.attempts.values()].map(({ read }) => read)).toEqual([committed])
      expect(attemptGrants(harness)).toEqual([[committed && target === "own" ? GRANT : null, null]])
      expect(state.audit.length).toBe(committed && target !== "missing" ? 1 : 0)
      expect(state.lookups).toBe(1)
      expect(state.budgets.length).toBe(3)
    }
  })

  it("delivers nothing when the attempt ended late, and keeps its outcome", async () => {
    const { harness, seen } = await answer("own", overruns("commit:3", 1_450))

    expect(seen).toEqual({ result: UNAVAILABLE, at: 1_450 })
    expect(attemptStates(harness)).toEqual(["completed"])
  })

  it.each<[string, number, boolean]>([
    ["just before", 1_499, true],
    ["at", 1_500, false],
    ["after", 1_700, false],
  ])("goes on %s the limit after a release in time", async (_label, resumedAt, delivered) => {
    const harness = setupTarget("own", resumes("confirmation:4", 1_499, resumedAt))
    const result = await harness.call()

    expect(harness.timer.now()).toBe(resumedAt)
    const [attemptId] = harness.state.attempts.keys()
    if (delivered) expect(result.kind).toBe("succeeded")
    else expect(result).toEqual(UNAVAILABLE)
    expect(harness.state.alerts).toEqual(delivered ? [] : [{ code: "answer-late", attemptId }])
    // What was decided stays, without another transaction.
    expect(attemptReleases(harness)).toEqual([{ decision: "released", grantId: GRANT }])
    expect(attemptStates(harness)).toEqual(["completed"])
    expect(harness.state.budgets.length).toBe(4)
  })

  it.each<[string, number, boolean]>([
    ["just before", 499, true],
    ["at", 500, false],
    ["after", 700, false],
  ])("goes on %s the limit after a discovery in time", async (_label, resumedAt, listed) => {
    const harness = setupTarget("own", resumes("confirmation:1", 499, resumedAt))
    const result = await harness.list()

    expect(harness.timer.now()).toBe(resumedAt)
    if (listed) expect(result.kind).toBe("listed")
    else expect(result).toEqual(UNAVAILABLE)
    expect(harness.state.alerts).toEqual(
      listed ? [] : [{ code: "discovery-failed", attemptId: null }]
    )
    expect(harness.state.budgets.length).toBe(1)
  })

  it("does not list after a late discovery", async () => {
    const harness = setupTarget("own", overruns("commit:1", 600))

    expect(await harness.list()).toEqual(UNAVAILABLE)
    expect(harness.state.alerts).toEqual([{ code: "discovery-failed", attemptId: null }])
  })

  const expiringGrant = (harness: Harness, ms: number, withAnother: boolean) => {
    const { state } = harness
    state.grants = [
      grantOf("holder", { role: "owner", expiresAt: new Date(state.now.getTime() + ms) }),
    ]
    if (withAnother) state.grants.push(grantOf("holder", { id: OTHER_GRANT }))
  }

  it.each<[string, McpToolResult["kind"], string]>([
    ["link", "unauthenticated", "unauthenticated"],
    ["last grant", "failed", "listed-0"],
    ["grant with another left", "succeeded", "listed-1"],
  ])("uses the time at the public return when the %s expires", async (what, callKind, listed) => {
    const expires = (harness: Harness, ms: number) => {
      if (what === "link") {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + ms)
      } else {
        expiringGrant(harness, ms, what === "grant with another left")
      }
    }
    const { harness, seen } = await answer("own", (harness) => {
      expires(harness, 1_499)
      // Only advance after the old checks in the confirmation path had the earlier time.
      resumes("confirmation:4", 1_498, 1_499, 5)(harness)
    })
    expect(seen.result.kind).toBe(callKind)
    if (callKind === "failed") expect(seen.result).toEqual(FORBIDDEN)
    expect(attemptReleases(harness)).toEqual([{ decision: "released", grantId: GRANT }])
    expect(harness.state.lookups).toBe(1)
    expect(harness.state.audit.length).toBe(1)
    expect(harness.state.budgets.length).toBe(4)

    const discovery = setupTarget("own", (harness) => {
      expires(harness, 499)
      resumes("confirmation:1", 498, 499, 5)(harness)
    })
    const result = await discovery.list()
    expect(result.kind === "listed" ? `listed-${result.tools.length}` : result.kind).toBe(listed)
    expect(discovery.state.budgets.length).toBe(1)
    expect(discovery.state.lookups).toBe(0)
    expect(discovery.state.audit).toEqual([])
  })

  it.each(["forbidden", "tool-unavailable"] as const)(
    "can aggravate a confirmed %s at the public return without changing the record",
    async (reason) => {
      const { harness, seen } = await answer("own", (harness) => {
        harness.state.authorization.expiresAt = new Date(harness.state.now.getTime() + 1_499)
        harness.state.on["connect:4"] = () => {
          if (reason === "forbidden") harness.state.grants = []
          else harness.state.authorization.scopes = []
        }
        resumes("confirmation:4", 1_498, 1_499, 4)(harness)
      })

      expect(seen).toEqual({ result: UNAUTHENTICATED, at: 1_499 })
      expect(attemptReleases(harness)).toEqual([{ decision: "refused", reason }])
      expect(harness.state.budgets.length).toBe(4)
      expect(harness.state.lookups).toBe(1)
      expect(harness.state.audit.length).toBe(1)
    }
  )

  it("projects the confirmed grant snapshot even if the row changes after commit", async () => {
    const mutate = ({ state }: Harness) => {
      const [grant] = state.grants
      if (!grant) throw new Error("The fixture needs a grant")
      grant.revokedAt = state.now
    }
    const { harness, seen } = await answer("own", at("confirmation:4", mutate))
    expect(seen.result.kind).toBe("succeeded")
    expect(attemptReleases(harness)).toEqual([{ decision: "released", grantId: GRANT }])
    expect(harness.state.audit.length).toBe(1)

    const discovery = setupTarget("own", at("confirmation:1", mutate))
    const result = await discovery.list()
    expect(result.kind === "listed" && result.tools.length).toBe(1)
  })
})

describe("system timer", () => {
  it("never rings early, and not at all once cancelled", async () => {
    const at = systemTimer.now() + 5
    let rang = false
    const cancelled = systemTimer.alarm(at)
    cancelled.reached.then(
      () => {
        rang = true
      },
      () => {}
    )
    cancelled.cancel()

    await systemTimer.alarm(at + 5).reached
    expect(systemTimer.now() >= at + 5).toBe(true)
    expect(rang).toBe(false)
  })
})

describe("shutdown of the MCP read (Spec 004, 4 s)", () => {
  it("refuses new calls and waits for an answered one that is still recording", async () => {
    const harness = setupTarget("another holder's", delays("audit:2"))
    await harness.call()
    expect(attemptStates(harness)).toEqual(["pending"])

    expect(await harness.settle(harness.mcp.close(1_900))).toBe(true)
    expect(harness.timer.now()).toBe(2_500)
    expect(attemptStates(harness)).toEqual(["completed"])

    const before = harness.state.budgets.length
    expect(await harness.call()).toEqual(UNAVAILABLE)
    expect(await harness.list()).toEqual(UNAVAILABLE)
    expect(harness.state.budgets.length).toBe(before)
  })

  it("answers a call in progress before it ends", async () => {
    const harness = setupTarget("missing", none)
    const result = harness.start()
    const closed = harness.mcp.close(1_900)

    expect(await harness.settle(closed)).toBe(true)
    expect(harness.timer.now()).toBe(1_500)
    expect(await result).toEqual(NOT_FOUND)
  })

  it("gives up at its limit and leaves the attempt pending with an alert", async () => {
    const harness = setupTarget(
      "own",
      at("commit:2", () => new Promise<void>(() => {}))
    )
    expect(await harness.call()).toEqual(UNAVAILABLE)
    const answeredAt = harness.timer.now()

    expect(await harness.settle(harness.mcp.close(1_900))).toBe(false)
    expect(harness.timer.now()).toBe(answeredAt + 1_900)
    expect(attemptStates(harness)).toEqual(["pending"])
    expect(harness.state.alerts.map(({ code }) => code)).toEqual([
      "read-late",
      "attempt-not-finished",
      "closed-with-work",
    ])
  })

  it.each<[string, number, number]>([
    ["the admission", 1, 0],
    ["the read", 2, 1],
  ])("starts nothing when the commit of %s returns too late", async (_label, last, audited) => {
    const harness = setupTarget(
      "own",
      at(`commit:${last}`, ({ sleep }) => sleep(5_000))
    )
    expect(await harness.call()).toEqual(UNAVAILABLE)
    expect(await harness.settle(harness.mcp.close(1_900))).toBe(false)

    await harness.drain()
    expect(harness.timer.now()).toBe(5_000)
    expect(harness.state.budgets.length).toBe(last)
    // What was committed stays, and the attempt is left for the reconciliation.
    expect(harness.state.audit.length).toBe(audited)
    expect(attemptStates(harness)).toEqual(["pending"])
    const [attemptId] = harness.state.attempts.keys()
    const abandoned = { code: "closed-with-work", attemptId: null }
    const notFinished = { code: "attempt-not-finished", attemptId }
    expect(harness.state.alerts.slice(1)).toEqual(
      last === 1 ? [abandoned] : [notFinished, abandoned]
    )
  })

  it("starts nothing after the limit even before its alarm rings", async () => {
    const harness = setupTarget(
      "own",
      at("commit:2", async ({ sleep, advance }) => {
        await sleep(2_500)
        advance(2_000)
      })
    )
    expect(await harness.call()).toEqual(UNAVAILABLE)

    expect(await harness.settle(harness.mcp.close(1_900))).toBe(false)
    expect(harness.state.budgets.length).toBe(2)
    expect(attemptStates(harness)).toEqual(["pending"])
  })

  // Which transaction gets its connection too late, and what is left of the attempt.
  const LATE_CONNECTIONS: [number, [McpAttemptState, boolean][], McpReadAlert["code"][]][] = [
    [1, [], ["attempt-not-opened"]],
    [2, [["pending", false]], ["read-failed", "attempt-not-finished"]],
    [3, [["pending", true]], ["attempt-not-finished"]],
    [4, [["completed", true]], ["authority-not-confirmed"]],
  ]
  it.each(LATE_CONNECTIONS)(
    "does nothing with the connection %s that arrives at the limit or later",
    async (transaction, rows, codes) => {
      for (const arrival of [110, 300]) {
        const harness = setupTarget(
          "own",
          at(`connect:${transaction}`, ({ sleep }) => sleep(arrival))
        )
        const result = harness.start()
        expect(await harness.settle(harness.mcp.close(110))).toBe(false)
        expect(await harness.settle(result)).toEqual(UNAVAILABLE)

        await harness.drain()
        const attempts = [...harness.state.attempts.values()]
        expect(attempts.map(({ state, read }) => [state, read])).toEqual(rows)
        expect(attemptReleases(harness)).toEqual(rows.map(() => null))
        expect(harness.state.lookups).toBe(transaction > 2 ? 1 : 0)
        expect(harness.state.audit.length).toBe(transaction > 2 ? 1 : 0)
        expect(harness.state.budgets.length).toBe(transaction)
        // At the limit itself, either of them may come first.
        const alerts = harness.state.alerts.map(({ code }) => code)
        expect(alerts.toSorted()).toEqual(["closed-with-work", ...codes].toSorted())
      }
    }
  )

  it("reads nothing for any operation with a connection that arrives after the limit", async () => {
    for (const target of ["own", "another holder's", "missing"] as const) {
      const harness = setupTarget(
        target,
        at("connect:2", ({ sleep }) => sleep(300))
      )
      const result = harness.start()
      expect(await harness.settle(harness.mcp.close(110))).toBe(false)
      expect(await harness.settle(result)).toEqual(UNAVAILABLE)
      expect(harness.timer.now()).toBe(300)
      await harness.drain()
      expect(harness.state.trail).not.toContain("mark:2")
      expect(harness.state.lookups).toBe(0)
      expect(harness.state.audit).toEqual([])
    }
  })

  it("does not list with a connection that arrives after the limit", async () => {
    const harness = setupTarget(
      "own",
      at("connect:1", ({ sleep }) => sleep(300))
    )
    const result = harness.mcp.listTools({
      reference: REFERENCE,
      identity: HOLDER_IDENTITY,
      startedAt: 0,
    })
    expect(await harness.settle(harness.mcp.close(110))).toBe(false)
    expect(await harness.settle(result)).toEqual(UNAVAILABLE)
    expect(harness.state.trail).toEqual(["connect:1", "rollback:1"])
  })

  it("ends the transactions that started before the limit", async () => {
    const inTime = setupTarget(
      "own",
      at("connect:2", ({ sleep }) => sleep(109))
    )
    const delivered = inTime.start()
    expect(await inTime.settle(inTime.mcp.close(110))).toBe(true)
    expect((await delivered).kind).toBe("succeeded")

    const started = setupTarget(
      "own",
      at("lookup:2", ({ sleep }) => sleep(300))
    )
    const result = started.start()
    expect(await started.settle(started.mcp.close(110))).toBe(false)
    expect(await started.settle(result)).toEqual(UNAVAILABLE)
    expect(started.state.audit.length).toBe(1)
    expect([...started.state.attempts.values()].map(({ state, read }) => [state, read])).toEqual([
      ["pending", true],
    ])
    expect(started.state.alerts.map(({ code }) => code)).toEqual([
      "closed-with-work",
      "attempt-not-finished",
    ])
  })

  // The process is busy in the last commit, so the alarm of the limit has not rung yet.
  it.each<[string, number, boolean]>([
    ["before", 99, true],
    ["at", 100, false],
    ["after", 150, false],
  ])("knows that the last work ended %s the limit", async (_label, instant, drained) => {
    const harness = setupTarget(
      "own",
      at("commit:1", async ({ sleep, advance }) => {
        await sleep(50)
        advance(instant - 50)
      })
    )
    const listed = harness.mcp.listTools({
      reference: REFERENCE,
      identity: HOLDER_IDENTITY,
      startedAt: 0,
    })

    expect(await harness.settle(harness.mcp.close(100))).toBe(drained)
    expect(harness.timer.now()).toBe(instant)
    expect((await listed).kind).toBe("listed")
    await harness.drain()
    expect(harness.timer.now()).toBe(instant)
    expect(harness.state.alerts).toEqual(
      drained ? [] : [{ code: "closed-with-work", attemptId: null }]
    )
    expect(harness.state.budgets).toEqual([{ at: 0, budgetMs: 500 }])
    expect(harness.state.open).toBe(0)
  })

  it("keeps an authorization that expires during a late record from any delivery", async () => {
    const harness = setupTarget("own", (target) => {
      target.state.on["audit:2"] = async () => {
        await target.sleep(2_500)
        target.state.now = LATER
      }
    })
    expect(await harness.call()).toEqual(UNAVAILABLE)
    await harness.drain()
    // P2 had decided the read, which stays. Its release was never decided.
    expect(attemptStates(harness)).toEqual(["completed"])
    expect(harness.state.audit.length).toBe(1)
    expect(attemptReleases(harness)).toEqual([null])
  })
})

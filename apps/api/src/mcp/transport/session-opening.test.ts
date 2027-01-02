import { getEventListeners } from "node:events"

import { describe, expect, it, vi } from "vitest"

import { createSessions } from "../../../test/session-store.fixture.ts"
import type { SessionBinding, Timer } from "./ports.ts"
import { createSessionOpening } from "./session-opening.ts"

const BINDING: SessionBinding = {
  resource: "https://portfolio.invalid/mcp/portfolio",
  organizationId: "synthetic-org",
  subjectId: "synthetic-subject",
  clientId: "synthetic-client",
  reference: "synthetic-reference",
  authorizationId: "synthetic-authorization",
}
const WALL_START = Date.UTC(2027, 0, 1)
const DEADLINE = 2_750
// Experimental values, for the tests only.
const LIMITS = { maxPendingOpenings: 2, sessionTtlMs: 300_000 }

// Leave time for promise reactions, without advancing a clock or waiting on a timer.
const checkpoint = async () => {
  for (let turn = 0; turn < 16; turn += 1) await Promise.resolve()
}

const fail = () => {
  throw new Error("synthetic-private")
}

const setup = (limits = LIMITS) => {
  const { store, control, opened } = createSessions(8)
  control.now = new Date(WALL_START)
  const calls = { open: vi.fn(store.open), close: vi.fn(store.close) }
  const alarms = new Map<() => void, number>()
  // What happens while the alarm is being armed or disarmed, which runs no alarm by itself.
  // `reading` runs on each read of the wall clock.
  const meanwhile = { arming: () => {}, disarming: vi.fn(), reading: () => {} }
  let monotonic = 1_000
  const timer: Timer = {
    now: () => monotonic,
    alarm: (at, expire) => {
      alarms.set(expire, at)
      meanwhile.arming()
      return () => {
        alarms.delete(expire)
        meanwhile.disarming()
      }
    },
  }
  const advance = (to: number, fire = false) => {
    monotonic = to
    if (!fire) return
    for (const [expire, at] of alarms) if (at <= to) expire()
  }
  const wall = (delta: number) => {
    control.now = new Date(WALL_START + delta)
  }
  const start = createSessionOpening({
    sessions: calls,
    timer,
    clock: {
      now: () => {
        meanwhile.reading()
        return control.now
      },
    },
    limits,
  })
  const request = () => {
    const controller = new AbortController()
    const write = vi.fn((): boolean => true)
    const prepareEmission = vi.fn((_id: string, _end: number): (() => boolean) | null => write)
    return {
      controller,
      write,
      input: {
        binding: { ...BINDING },
        authorizationExpiresAt: new Date(WALL_START + 600_000),
        deadline: DEADLINE,
        signal: controller.signal,
        prepareEmission,
      },
    }
  }
  const lose = (kind: string, controller: AbortController) => {
    if (kind === "deadline") advance(DEADLINE)
    else if (kind === "alarm") advance(DEADLINE, true)
    else if (kind === "session") wall(300_000)
    else controller.abort()
  }
  // Another request, which arrived later: it shows whether the place is free.
  const next = () => start({ ...request().input, deadline: DEADLINE + 100 })
  return { store, opened, calls, alarms, meanwhile, advance, wall, lose, start, request, next }
}

const LOSSES: [string, string][] = [
  ["deadline", "unavailable"],
  ["session", "validity-lost"],
  ["connection", "cancelled"],
]

describe("Isolated MCP session opening (C04)", () => {
  it.each([
    [600_000, 300_000],
    [25_000, 25_000],
  ])("commits one ID with authorization valid for %s ms", async (authorizationMs, expectedMs) => {
    const t = setup()
    const { input, write } = t.request()
    input.authorizationExpiresAt.setTime(WALL_START + authorizationMs)
    t.advance(DEADLINE - 1)

    expect(await t.start(input)).toBe("opened")
    expect(input.prepareEmission.mock.calls).toEqual([["session-1", WALL_START + expectedMs]])
    expect(write).toHaveBeenCalledTimes(1)
    expect(t.opened()).toEqual([
      { binding: BINDING, expiresAt: new Date(WALL_START + expectedMs), ready: false },
    ])
    expect(t.calls.close).not.toHaveBeenCalled()
    expect(t.alarms.size).toBe(0)
    expect(getEventListeners(input.signal, "abort")).toEqual([])
  })

  it.each([
    ["missing", null],
    ["invalid", new Date(Number.NaN)],
    ["just expired", new Date(WALL_START)],
  ])("refuses a validity that is %s before open", async (_case, authorizationExpiresAt) => {
    const t = setup()
    const { input } = t.request()

    expect(await t.start({ ...input, authorizationExpiresAt })).toBe("validity-lost")
    expect(t.calls.open).not.toHaveBeenCalled()
    expect(input.prepareEmission).not.toHaveBeenCalled()
    expect(t.alarms.size).toBe(0)
  })

  it("does not open on an unknown or reached deadline, or when already disconnected", async () => {
    const t = setup()
    const { input, controller } = t.request()
    expect(await t.start({ ...input, deadline: null })).toBe("unavailable")
    t.advance(DEADLINE)
    expect(await t.start(input)).toBe("unavailable")
    controller.abort()
    expect(await t.start(input)).toBe("cancelled")
    expect(t.calls.open).not.toHaveBeenCalled()
    expect(t.alarms.size).toBe(0)
  })

  it("keeps its own binding and expiry while open is pending and for the compensation", async () => {
    const t = setup()
    const { input, controller } = t.request()
    const gate = Promise.withResolvers<void>()
    t.calls.open.mockImplementationOnce(async (binding, expiresAt) => {
      await gate.promise
      return t.store.open(binding, expiresAt)
    })
    const result = t.start(input)
    try {
      controller.abort()
      input.binding.authorizationId = "synthetic-changed"
      input.authorizationExpiresAt.setTime(WALL_START - 1)
      expect(await result).toBe("cancelled")
      expect(t.calls.open.mock.calls).toEqual([[BINDING, new Date(WALL_START + 300_000)]])
      expect(getEventListeners(input.signal, "abort")).toEqual([])
      expect(t.alarms.size).toBe(0)
    } finally {
      gate.resolve()
      await checkpoint()
    }
    expect(input.prepareEmission).not.toHaveBeenCalled()
    expect(t.calls.close.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.opened()).toEqual([])
  })

  it.each([
    ["deadline", "unavailable"],
    ["authority", "validity-lost"],
    ["session", "validity-lost"],
  ])("checks the %s after open at the exact instant, with no alarm run", async (kind, expected) => {
    const t = setup()
    const { input } = t.request()
    if (kind === "authority") input.authorizationExpiresAt.setTime(WALL_START + 20)
    const gate = Promise.withResolvers<void>()
    t.calls.open.mockImplementationOnce(async (binding, expiresAt) => {
      const id = await t.store.open(binding, expiresAt)
      await gate.promise
      return id
    })
    const result = t.start(input)
    if (kind === "deadline") t.advance(DEADLINE)
    else t.wall(kind === "authority" ? 20 : 300_000)
    gate.resolve()

    expect(await result).toBe(expected)
    expect(input.prepareEmission).not.toHaveBeenCalled()
    expect(t.calls.close.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.alarms.size).toBe(0)
    expect(getEventListeners(input.signal, "abort")).toEqual([])
  })

  it.each(LOSSES)("does not open when the %s is lost while arming", async (kind, expected) => {
    const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
    const { input, controller } = t.request()
    t.meanwhile.arming = () => t.lose(kind, controller)

    expect(await t.start(input)).toBe(expected)

    expect(t.calls.open).not.toHaveBeenCalled()
    expect(t.calls.close).not.toHaveBeenCalled()
    expect(t.alarms.size).toBe(0)
    expect(getEventListeners(input.signal, "abort")).toEqual([])
    t.meanwhile.arming = () => {}
    expect(await t.next()).toBe("opened")
  })

  it.each(LOSSES)("does not write when the %s is lost while preparing", async (kind, expected) => {
    const t = setup()
    const { input, write, controller } = t.request()
    input.prepareEmission.mockImplementationOnce(() => {
      t.lose(kind, controller)
      return write
    })

    expect(await t.start(input)).toBe(expected)
    expect(write).not.toHaveBeenCalled()
    expect(t.calls.close.mock.calls).toEqual([["session-1", BINDING]])
  })

  it.each(LOSSES)("does not write when the %s is lost while disarming", async (kind, expected) => {
    const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
    const { input, write, controller } = t.request()
    t.meanwhile.disarming.mockImplementationOnce(() => t.lose(kind, controller))

    expect(await t.start(input)).toBe(expected)

    expect(write).not.toHaveBeenCalled()
    expect(t.calls.close.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.opened()).toEqual([])
    expect(t.alarms.size).toBe(0)
    expect(getEventListeners(input.signal, "abort")).toEqual([])
    expect(await t.next()).toBe("opened")
  })

  it.each(["arming", "disarming"])("still opens with one instant left after %s", async (phase) => {
    const t = setup()
    const { input, write } = t.request()
    const pass = () => {
      t.advance(DEADLINE - 1)
      t.wall(299_999)
    }
    if (phase === "arming") t.meanwhile.arming = pass
    else t.meanwhile.disarming.mockImplementationOnce(pass)

    expect(await t.start(input)).toBe("opened")
    expect(write).toHaveBeenCalledTimes(1)
    expect(t.calls.close).not.toHaveBeenCalled()
  })

  // Runs `effect` once, on the first read of the wall clock after the given phase.
  const onReadAfter = (t: ReturnType<typeof setup>, phase: string, effect: () => void) => {
    const arrange = () => {
      t.meanwhile.reading = () => {
        t.meanwhile.reading = () => {}
        effect()
      }
    }
    if (phase === "arming") {
      t.meanwhile.arming = () => {
        t.meanwhile.arming = () => {}
        arrange()
      }
    } else if (phase === "opening") {
      t.calls.open.mockImplementationOnce((binding, expiresAt) => {
        arrange()
        return t.store.open(binding, expiresAt)
      })
    } else t.meanwhile.disarming.mockImplementationOnce(arrange)
  }
  const PHASES = ["arming", "opening", "disarming"]

  it.each(
    PHASES.flatMap((phase) =>
      [...LOSSES, ["alarm", "unavailable"] as const].map(
        ([kind, expected]): [string, string, string] => [phase, kind, expected]
      )
    )
  )("after %s, stops when reading the wall clock loses the %s", async (phase, kind, expected) => {
    const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
    const { input, write, controller } = t.request()
    const closed = Promise.withResolvers<boolean>()
    t.calls.close.mockReturnValueOnce(closed.promise)
    onReadAfter(t, phase, () => t.lose(kind, controller))
    const created = phase !== "arming"
    try {
      expect(await t.start(input)).toBe(expected)

      expect(t.calls.open).toHaveBeenCalledTimes(created ? 1 : 0)
      expect(input.prepareEmission).toHaveBeenCalledTimes(phase === "disarming" ? 1 : 0)
      expect(write).not.toHaveBeenCalled()
      expect(t.calls.close.mock.calls).toEqual(created ? [["session-1", BINDING]] : [])
      expect(t.meanwhile.disarming).toHaveBeenCalledTimes(1)
      expect(t.alarms.size).toBe(0)
      expect(getEventListeners(input.signal, "abort")).toEqual([])
      expect(await t.next()).toBe(created ? "unavailable" : "opened")
    } finally {
      closed.resolve(true)
      await checkpoint()
    }
    expect(await t.next()).toBe("opened")
  })

  it.each(PHASES)("opens when that read after %s leaves one instant", async (phase) => {
    const t = setup()
    const { input, write } = t.request()
    onReadAfter(t, phase, () => {
      t.advance(DEADLINE - 1)
      t.wall(299_999)
    })

    expect(await t.start(input)).toBe("opened")
    expect(write).toHaveBeenCalledTimes(1)
    expect(t.calls.close).not.toHaveBeenCalled()
  })

  it.each([
    ["deadline", "unavailable"],
    ["connection", "cancelled"],
  ])("puts the %s lost in that read before the validity", async (kind, expected) => {
    const t = setup()
    const { input, controller } = t.request()
    // The store answers that it did not open.
    t.calls.open.mockImplementationOnce(async () => {
      t.meanwhile.reading = () => {
        t.meanwhile.reading = () => {}
        t.wall(300_000)
        t.lose(kind, controller)
      }
      return null
    })

    expect(await t.start(input)).toBe(expected)
    expect(input.prepareEmission).not.toHaveBeenCalled()
    expect(t.calls.close).not.toHaveBeenCalled()
  })

  it("disarms only once, whether it opens or the deadline passes", async () => {
    const t = setup()
    expect(await t.start(t.request().input)).toBe("opened")
    expect(t.meanwhile.disarming).toHaveBeenCalledTimes(1)

    const late = Promise.withResolvers<string | null>()
    t.calls.open.mockReturnValueOnce(late.promise)
    const result = t.start(t.request().input)
    t.advance(DEADLINE, true)
    late.resolve(null)

    expect(await result).toBe("unavailable")
    await checkpoint()
    expect(t.meanwhile.disarming).toHaveBeenCalledTimes(2)
  })

  // The store takes its time before it creates the session, and refuses it at the exact instant.
  it.each([
    ["the authorization ended", 20, 20, 1_000, "validity-lost"],
    ["the session ended", 600_000, 300_000, 1_000, "validity-lost"],
    ["the deadline passed too", 20, 20, DEADLINE, "unavailable"],
    ["one instant is left", 20, 19, DEADLINE - 1, "opened"],
  ])("tells why the store did not open when %s", async (_case, authorized, wall, at, expected) => {
    const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
    const { input } = t.request()
    input.authorizationExpiresAt.setTime(WALL_START + authorized)
    const gate = Promise.withResolvers<void>()
    t.calls.open.mockImplementationOnce(async (binding, expiresAt) => {
      await gate.promise
      return t.store.open(binding, expiresAt)
    })
    const result = t.start(input)
    t.wall(wall)
    t.advance(at)
    gate.resolve()

    expect(await result).toBe(expected)

    expect(input.prepareEmission).toHaveBeenCalledTimes(expected === "opened" ? 1 : 0)
    expect(t.calls.close).not.toHaveBeenCalled()
    expect(t.alarms.size).toBe(0)
    expect(getEventListeners(input.signal, "abort")).toEqual([])
    expect(await t.next()).toBe("opened")
  })

  it.each([
    ["a refused preparation", 0],
    ["a failed preparation", 0],
    ["a replaced emission", 1],
    ["a failed emission", 1],
  ])("closes exactly once after %s, with no detail for the caller", async (kind, writes) => {
    const t = setup()
    const { input, write } = t.request()
    if (kind === "a refused preparation") input.prepareEmission.mockReturnValueOnce(null)
    if (kind === "a failed preparation") input.prepareEmission.mockImplementationOnce(fail)
    if (kind === "a replaced emission") write.mockReturnValueOnce(false)
    if (kind === "a failed emission") write.mockImplementationOnce(fail)

    expect(await t.start(input)).toBe("unavailable")
    expect(input.prepareEmission).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(writes)
    expect(t.calls.close.mock.calls).toEqual([["session-1", BINDING]])
    expect(t.opened()).toEqual([])
    expect(t.alarms.size).toBe(0)
    expect(getEventListeners(input.signal, "abort")).toEqual([])
  })

  it("keeps both places taken through a timeout, a late open and its compensation", async () => {
    const t = setup()
    const a = t.request()
    const b = t.request()
    const lateA = Promise.withResolvers<string | null>()
    const lateB = Promise.withResolvers<string | null>()
    const closed = Promise.withResolvers<boolean>()
    t.calls.open.mockReturnValueOnce(lateA.promise).mockReturnValueOnce(lateB.promise)
    t.calls.close.mockReturnValueOnce(closed.promise)
    // Other requests, which arrived later.
    const next = () => t.start({ ...t.request().input, deadline: DEADLINE + 100 })
    const results = Promise.all([t.start(a.input), t.start(b.input)])
    try {
      expect(await next()).toBe("unavailable")
      expect([...t.alarms.values()]).toEqual([DEADLINE, DEADLINE])
      t.advance(DEADLINE, true)
      expect(await results).toEqual(["unavailable", "unavailable"])
      expect(t.alarms.size).toBe(0)
      expect(getEventListeners(a.input.signal, "abort")).toEqual([])
      expect(getEventListeners(b.input.signal, "abort")).toEqual([])
      expect(await next()).toBe("unavailable")

      lateA.resolve("synthetic-late-session")
      await checkpoint()
      expect(t.calls.close.mock.calls).toEqual([["synthetic-late-session", BINDING]])
      expect(await next()).toBe("unavailable")
      expect(t.calls.open).toHaveBeenCalledTimes(2)

      lateB.reject(new Error("synthetic-late-open"))
      await checkpoint()
      expect(await next()).toBe("opened")
      closed.reject(new Error("synthetic-late-close"))
      await checkpoint()
      expect(await Promise.all([next(), next()])).toEqual(["opened", "opened"])
      expect(a.input.prepareEmission).not.toHaveBeenCalled()
      expect(b.input.prepareEmission).not.toHaveBeenCalled()
      expect(t.calls.close).toHaveBeenCalledTimes(1)
    } finally {
      lateA.resolve(null)
      lateB.resolve(null)
      closed.resolve(false)
      await checkpoint()
    }
  })

  it.each(["arming", "the last clock read"])(
    "never takes a third place when another request enters during %s",
    async (when) => {
      const t = setup()
      const first = t.request()
      const a = t.request()
      const b = t.request()
      const lateFirst = Promise.withResolvers<string | null>()
      const lateB = Promise.withResolvers<string | null>()
      const closed = Promise.withResolvers<boolean>()
      t.calls.open.mockReturnValueOnce(lateFirst.promise).mockReturnValueOnce(lateB.promise)
      t.calls.close.mockReturnValueOnce(closed.promise)
      const firstResult = t.start(first.input)
      let bResult: Promise<string> | undefined
      const enter = () => {
        bResult = t.start(b.input)
      }
      // Each hook is cleared before entering, so that B goes through none.
      t.meanwhile.arming = () => {
        t.meanwhile.arming = () => {}
        if (when === "arming") return enter()
        t.meanwhile.reading = () => {
          t.meanwhile.reading = () => {}
          enter()
        }
      }
      const aResult = t.start(a.input)
      try {
        expect(t.calls.open).toHaveBeenCalledTimes(2)
        expect(await aResult).toBe("unavailable")
        expect(a.input.prepareEmission).not.toHaveBeenCalled()
        expect(a.write).not.toHaveBeenCalled()
        expect(t.calls.close).not.toHaveBeenCalled()
        expect(getEventListeners(a.input.signal, "abort")).toEqual([])
        // The other two still wait, each with its own alarm and listener.
        expect([...t.alarms.values()]).toEqual([DEADLINE, DEADLINE])
        expect(getEventListeners(first.input.signal, "abort")).toHaveLength(1)
        expect(getEventListeners(b.input.signal, "abort")).toHaveLength(1)

        t.advance(DEADLINE, true)
        expect(await Promise.all([firstResult, bResult])).toEqual(["unavailable", "unavailable"])
        expect(t.alarms.size).toBe(0)
        lateFirst.resolve("synthetic-late-session")
        await checkpoint()
        expect(t.calls.close.mock.calls).toEqual([["synthetic-late-session", BINDING]])
        expect(await t.next()).toBe("unavailable")
        expect(t.calls.open).toHaveBeenCalledTimes(2)

        lateB.resolve(null)
        await checkpoint()
        expect(await Promise.all([t.next(), t.next()])).toEqual(["opened", "unavailable"])
        closed.resolve(true)
        await checkpoint()
        expect(await Promise.all([t.next(), t.next(), t.next()])).toEqual([
          "opened",
          "opened",
          "unavailable",
        ])
        expect(t.calls.close).toHaveBeenCalledTimes(1)
      } finally {
        lateFirst.resolve(null)
        lateB.resolve(null)
        closed.resolve(false)
        await checkpoint()
      }
    }
  )

  it("lets both requests open when one enters while the other arms and there is room", async () => {
    const t = setup()
    let inner: Promise<string> | undefined
    t.meanwhile.arming = () => {
      t.meanwhile.arming = () => {}
      inner = t.start(t.request().input)
    }

    const outer = t.start(t.request().input)

    expect(await Promise.all([outer, inner])).toEqual(["opened", "opened"])
    expect(t.opened()).toHaveLength(2)
  })

  it("answers without waiting for a compensation, which keeps the place", async () => {
    const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
    const { input, write } = t.request()
    const closed = Promise.withResolvers<boolean>()
    write.mockReturnValueOnce(false)
    t.calls.close.mockReturnValueOnce(closed.promise)
    let result: string | undefined
    const done = t.start(input).then((value) => {
      result = value
    })
    try {
      await checkpoint()
      expect(result).toBe("unavailable")
      expect(await t.start(t.request().input)).toBe("unavailable")
      expect(t.calls.open).toHaveBeenCalledTimes(1)
    } finally {
      closed.resolve(true)
      await done
      await checkpoint()
    }
    expect(await t.start(t.request().input)).toBe("opened")
  })

  it.each(["null", "a rejection", "an exception"])(
    "emits nothing and frees the place when open ends with %s",
    async (kind) => {
      const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
      const { input } = t.request()
      if (kind === "null") t.calls.open.mockResolvedValueOnce(null)
      if (kind === "a rejection") t.calls.open.mockRejectedValueOnce(new Error("synthetic-private"))
      if (kind === "an exception") t.calls.open.mockImplementationOnce(fail)

      expect(await t.start(input)).toBe("unavailable")
      expect(input.prepareEmission).not.toHaveBeenCalled()
      expect(t.calls.close).not.toHaveBeenCalled()
      expect(t.alarms.size).toBe(0)
      expect(await t.start(t.request().input)).toBe("opened")
    }
  )

  it("does not count the sessions that are already open as pending", async () => {
    const t = setup()

    for (let count = 0; count < 4; count += 1) {
      expect(await t.start(t.request().input)).toBe("opened")
    }
    expect(t.opened()).toHaveLength(4)
  })

  it("compensates with its own binding, which leaves the session of another holder alone", async () => {
    const t = setup()
    const other = { ...BINDING, subjectId: "synthetic-other" }
    const { input, write } = t.request()
    const id = (await t.store.open(other, input.authorizationExpiresAt))!
    t.calls.open.mockResolvedValueOnce(id)
    write.mockReturnValueOnce(false)

    expect(await t.start(input)).toBe("unavailable")
    expect(t.calls.close.mock.calls).toEqual([[id, BINDING]])
    expect(await t.store.find(id, other)).toEqual({ ready: false })
  })

  it.each(["during", "after"])(
    "keeps the session when the client leaves %s the confirmed write",
    async (when) => {
      const t = setup()
      const { input, write, controller } = t.request()
      if (when === "during") {
        write.mockImplementationOnce(() => {
          controller.abort()
          return true
        })
      }

      expect(await t.start(input)).toBe("opened")
      controller.abort()

      expect(t.calls.close).not.toHaveBeenCalled()
      expect(await t.store.find("session-1", BINDING)).toEqual({ ready: false })
    }
  )

  it.each(["false", "a rejection", "an exception"])(
    "asks no store and frees the place when the negotiation ends with %s",
    async (kind) => {
      const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
      const { input } = t.request()
      const negotiate = vi.fn(async () => false)
      if (kind === "a rejection") negotiate.mockRejectedValueOnce(new Error("synthetic-private"))
      if (kind === "an exception") negotiate.mockImplementationOnce(fail)

      expect(await t.start({ ...input, negotiate })).toBe("unavailable")

      expect(negotiate).toHaveBeenCalledTimes(1)
      expect(t.calls.open).not.toHaveBeenCalled()
      expect(input.prepareEmission).not.toHaveBeenCalled()
      expect(t.alarms.size).toBe(0)
      expect(getEventListeners(input.signal, "abort")).toEqual([])
      expect(await t.next()).toBe("opened")
    }
  )

  it.each([
    ["alarm", "unavailable", true],
    ["alarm", "unavailable", false],
    ["connection", "cancelled", true],
    ["connection", "cancelled", false],
  ])(
    "tells the negotiation of the lost %s (%s, agrees late: %s) and keeps its place until it ends",
    async (kind, expected, agrees) => {
      const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
      const { input, controller } = t.request()
      const late = Promise.withResolvers<boolean>()
      const signals: AbortSignal[] = []
      const negotiate = (signal: AbortSignal) => {
        signals.push(signal)
        return late.promise
      }
      const result = t.start({ ...input, negotiate })
      try {
        expect(signals.map(({ aborted }) => aborted)).toEqual([false])
        t.lose(kind, controller)

        expect(await result).toBe(expected)
        expect(signals[0]?.aborted).toBe(true)
        const later = { ...t.request().input, deadline: DEADLINE + 100 }
        expect(await t.start({ ...later, negotiate })).toBe("unavailable")
        expect(signals).toHaveLength(1)
      } finally {
        if (agrees) late.resolve(true)
        else late.reject(new Error("synthetic-private"))
        await checkpoint()
      }
      expect(t.calls.open).not.toHaveBeenCalled()
      expect(t.alarms.size).toBe(0)
      expect(await t.next()).toBe("opened")
    }
  )

  it.each([
    [DEADLINE - 1, 299_999, "opened"],
    [DEADLINE, 0, "unavailable"],
    [1_000, 300_000, "validity-lost"],
    [DEADLINE, 300_000, "unavailable"],
  ])("looks again after the negotiation, at %s and %s ms", async (at, wall, expected) => {
    const t = setup()
    const { input } = t.request()
    const negotiate = async () => {
      t.advance(at)
      t.wall(wall)
      return true
    }

    expect(await t.start({ ...input, negotiate })).toBe(expected)

    expect(t.calls.open).toHaveBeenCalledTimes(expected === "opened" ? 1 : 0)
    // The life of the session counts from before the negotiation.
    expect(t.opened().map(({ expiresAt }) => expiresAt)).toEqual(
      expected === "opened" ? [new Date(WALL_START + 300_000)] : []
    )
  })

  it.each([true, false])(
    "asks whether it can deliver after the last clock, and then the store (%s)",
    async (lasts) => {
      const t = setup({ ...LIMITS, maxPendingOpenings: 1 })
      const { input } = t.request()
      const steps: string[] = []
      let deliverable = true
      const negotiate = async () => {
        t.meanwhile.reading = () => {
          steps.push("clock")
          // Nothing tells of this loss: there is no event, and no time has passed.
          deliverable = lasts
        }
        return true
      }
      const canDeliver = () => {
        steps.push("state")
        return deliverable
      }
      t.calls.open.mockImplementationOnce((binding, expiresAt) => {
        steps.push("store")
        return t.store.open(binding, expiresAt)
      })

      expect(await t.start({ ...input, negotiate, canDeliver })).toBe(
        lasts ? "opened" : "unavailable"
      )

      expect(steps.slice(0, 3)).toEqual(["clock", "state", ...(lasts ? ["store"] : [])])
      expect(t.calls.open).toHaveBeenCalledTimes(lasts ? 1 : 0)
      expect(t.calls.close).not.toHaveBeenCalled()
      expect(t.alarms.size).toBe(0)
      expect(getEventListeners(input.signal, "abort")).toEqual([])
      t.meanwhile.reading = () => {}
      expect(await t.next()).toBe("opened")
    }
  )

  it("never negotiates a third time when another request enters during arming", async () => {
    const t = setup()
    const late = Promise.withResolvers<boolean>()
    const negotiate = vi.fn(() => late.promise)
    const ask = () => t.start({ ...t.request().input, negotiate })
    const first = ask()
    let inner: Promise<string> | undefined
    t.meanwhile.arming = () => {
      t.meanwhile.arming = () => {}
      inner = ask()
    }
    const outer = ask()
    try {
      expect(await outer).toBe("unavailable")
      expect(negotiate).toHaveBeenCalledTimes(2)
    } finally {
      late.resolve(true)
    }
    expect(await Promise.all([first, inner])).toEqual(["opened", "opened"])
  })

  it.each([
    { maxPendingOpenings: 0 },
    { maxPendingOpenings: Number.NaN },
    { sessionTtlMs: -1 },
    { sessionTtlMs: Number.POSITIVE_INFINITY },
  ])("refuses the limits %j", (changed) => {
    expect(() => setup({ ...LIMITS, ...changed })).toThrow(TypeError)
  })
})

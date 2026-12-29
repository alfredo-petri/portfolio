import { describe, expect, it } from "vitest"

import {
  assignSequences,
  createErasureUnion,
  mergeErasureRegistry,
  type ErasureConflict,
} from "./erasure-merge.ts"
import type { ErasureEntry } from "./formats.ts"

const org = "0190d5a0-0000-7000-8000-00000000b301"
const otherOrg = "0190d5a0-0000-7000-8000-00000000b3ff"
const op = "0190d5a0-0000-7000-8000-00000000b302"
const message = "0190d5a0-0000-7000-8000-00000000b303"

const STATES = {
  pending: { state: "pending", stateVersion: 1, reason: null },
  denied: { state: "denied", stateVersion: 2, reason: "denied" },
  failed: { state: "denied", stateVersion: 2, reason: "failed" },
  done: { state: "done", stateVersion: 2, reason: null },
} as const satisfies Record<string, Pick<ErasureEntry, "state" | "stateVersion" | "reason">>
type State = keyof typeof STATES

const entry = (state: State, overrides: Partial<ErasureEntry> = {}): ErasureEntry => ({
  organizationId: org,
  operationId: op,
  messageId: message,
  occurredAt: "2026-12-23T10:00:00.000Z",
  sequence: "5",
  ...STATES[state],
  ...overrides,
})

// Every source that can say something about an erasure. The final export and the recomposed one are
// batches; the operations of the backup are part of the snapshot.
const ORIGINS = ["snapshot", "earlier batch", "later batch"] as const
type Origin = (typeof ORIGINS)[number]
const COVERAGE: Record<Exclude<Origin, "snapshot">, string> = {
  "earlier batch": "2026-12-23T09:00:00.000Z",
  "later batch": "2026-12-23T12:00:00.000Z",
}

const unite = (sources: ReadonlyArray<readonly [Origin, ErasureEntry]>) => {
  const union = createErasureUnion()
  for (const [origin, value] of sources) {
    if (origin === "snapshot") union.addSnapshot([value], "snapshot")
    else union.add({ entries: [value], sequence: value.sequence, coverageAt: COVERAGE[origin] })
  }
  return union.result()
}

// What survives when two sources disagree. No row mentions a date, a sequence or an origin, and the
// matrix below proves that none of them changes the answer.
const OUTCOME: Record<State, Record<State, { keeps: State; conflict: boolean }>> = {
  pending: {
    pending: { keeps: "pending", conflict: false },
    denied: { keeps: "denied", conflict: false },
    failed: { keeps: "failed", conflict: false },
    done: { keeps: "done", conflict: false },
  },
  denied: {
    pending: { keeps: "denied", conflict: false },
    denied: { keeps: "denied", conflict: false },
    failed: { keeps: "failed", conflict: true },
    done: { keeps: "done", conflict: true },
  },
  failed: {
    pending: { keeps: "failed", conflict: false },
    denied: { keeps: "failed", conflict: true },
    failed: { keeps: "failed", conflict: false },
    done: { keeps: "done", conflict: true },
  },
  done: {
    pending: { keeps: "done", conflict: false },
    denied: { keeps: "done", conflict: true },
    failed: { keeps: "done", conflict: true },
    done: { keeps: "done", conflict: false },
  },
}

const names = Object.keys(STATES) as State[]
const matrix = names.flatMap((left) =>
  names.flatMap((right) =>
    ORIGINS.flatMap((leftOrigin) =>
      ORIGINS.flatMap((rightOrigin) =>
        (
          [
            ["1", "9"],
            ["9", "1"],
            ["5", "5"],
          ] as const
        ).map(([leftSequence, rightSequence]) => ({
          left,
          right,
          leftOrigin,
          rightOrigin,
          leftSequence,
          rightSequence,
        }))
      )
    )
  )
)

describe("union of two sources (Spec 004, 8.1)", () => {
  it.each(matrix)(
    "$left/$leftOrigin/$leftSequence with $right/$rightOrigin/$rightSequence",
    ({ left, right, leftOrigin, rightOrigin, leftSequence, rightSequence }) => {
      const sources = [
        [leftOrigin, entry(left, { sequence: leftSequence })],
        [rightOrigin, entry(right, { sequence: rightSequence })],
      ] as const
      const { keeps, conflict } = OUTCOME[left][right]
      const regressed =
        (left === "pending" && right !== "pending" && leftSequence > rightSequence) ||
        (right === "pending" && left !== "pending" && rightSequence > leftSequence)
      const kinds: ErasureConflict["kind"][] = [
        ...(conflict ? (["terminal-state"] as const) : []),
        ...(regressed ? (["regression"] as const) : []),
      ]
      // Reading the sources in the other order gives the same answer.
      for (const order of [sources, [...sources].reverse()]) {
        const result = unite(order)
        expect(result.entries).toEqual([
          entry(keeps, { sequence: leftSequence > rightSequence ? leftSequence : rightSequence }),
        ])
        expect(result.conflicts.map(({ kind }) => kind)).toEqual(kinds)
        for (const found of result.conflicts) expect(found.operationId).toBe(op)
      }
    }
  )

  // The schema refuses these versions today. The rule must not depend on it.
  const later = (["denied", "failed"] as const).flatMap((state) =>
    ORIGINS.flatMap((origin) =>
      ORIGINS.flatMap((doneOrigin) =>
        (["1", "9"] as const).map((sequence) => ({ state, origin, doneOrigin, sequence }))
      )
    )
  )
  it.each(later)(
    "keeps done against a $state of version 3 ($origin/$sequence, done in $doneOrigin)",
    ({ state, origin, doneOrigin, sequence }) => {
      const sources = [
        [doneOrigin, entry("done")],
        [origin, entry(state, { stateVersion: 3 as never, sequence })],
      ] as const
      for (const order of [sources, [...sources].reverse()]) {
        const result = unite(order)
        expect(result.entries).toEqual([entry("done", { sequence: sequence > "5" ? "9" : "5" })])
        expect(result.conflicts).toEqual([
          { kind: "terminal-state", organizationId: org, operationId: op },
        ])
      }
    }
  )

  it("covers every state of the registry", () => {
    const reachable = (["pending", "done", "denied"] as const).every((state) =>
      Object.values(STATES).some((value) => value.state === state)
    )
    expect(reachable).toBe(true)
    expect(Object.keys(OUTCOME).sort()).toEqual(Object.keys(STATES).sort())
  })
})

describe("conflicts of identity", () => {
  const other = "0190d5a0-0000-7000-8000-00000000b30a"

  it.each(names.flatMap((left) => names.map((right) => [left, right] as const)))(
    "refuses one operation (%s and %s) that names two messages, and names both sources",
    (left, right) => {
      const union = createErasureUnion()
      union.add({
        entries: [entry(left)],
        sequence: "5",
        coverageAt: COVERAGE["earlier batch"],
        label: "erasures/K1",
      })
      expect(() =>
        union.add({
          entries: [entry(right, { messageId: other })],
          sequence: "9",
          coverageAt: COVERAGE["later batch"],
          label: "erasures/K2",
        })
      ).toThrow(`erasure operation ${op} names two messages, in erasures/K1 and in erasures/K2`)
    }
  )

  it("keeps an erasure that a later source moved to another organization, and reports it", () => {
    const result = unite([
      ["earlier batch", entry("done")],
      ["later batch", entry("denied", { organizationId: otherOrg, sequence: "9" })],
    ])
    expect(result.entries).toEqual([
      entry("done"),
      entry("denied", { organizationId: otherOrg, sequence: "9" }),
    ])
    expect(result.conflicts).toEqual([
      { kind: "organization", organizationId: org, operationId: op },
      { kind: "organization", organizationId: otherOrg, operationId: op },
    ])
  })

  it("does not report the same operation identifier for different messages of two organizations", () => {
    const result = unite([
      ["earlier batch", entry("done")],
      ["later batch", entry("denied", { organizationId: otherOrg, messageId: other })],
    ])
    expect(result.entries).toHaveLength(2)
    expect(result.conflicts).toEqual([])
  })

  it("refuses a source that repeats an operation", () => {
    expect(() =>
      mergeErasureRegistry(
        [],
        [
          {
            entries: [entry("done"), entry("denied")],
            sequence: "5",
            coverageAt: COVERAGE["later batch"],
          },
        ]
      )
    ).toThrow("erasure batch has duplicate erasure entries for one operation")
  })
})

describe("choice between entries of the same state", () => {
  it("takes the batch over the snapshot, then the highest sequence and coverage", () => {
    const at = (occurredAt: string, sequence = "5") => entry("done", { occurredAt, sequence })
    const chosen = (sources: ReadonlyArray<readonly [Origin, ErasureEntry]>) =>
      unite(sources).entries[0]!.occurredAt
    const early = "2026-12-22T00:00:00.000Z"
    const late = "2026-12-23T00:00:00.000Z"
    expect(
      chosen([
        ["snapshot", at(late, "9")],
        ["earlier batch", at(early, "1")],
      ])
    ).toBe(early)
    expect(
      chosen([
        ["later batch", at(early, "1")],
        ["earlier batch", at(late, "9")],
      ])
    ).toBe(late)
    expect(
      chosen([
        ["later batch", at(early)],
        ["earlier batch", at(late)],
      ])
    ).toBe(early)
  })
})

describe("failed requests", () => {
  it("reports them without personal data, until another operation erases the message", () => {
    const failed = entry("failed", { sequence: "8" })
    const { organizationId, operationId, messageId, occurredAt } = failed
    expect(mergeErasureRegistry([failed], []).failedRequests).toEqual([
      { organizationId, operationId, messageId, occurredAt },
    ])
    const erased = entry("done", {
      operationId: "0190d5a0-0000-7000-8000-00000000b304",
      sequence: "9",
    })
    expect(mergeErasureRegistry([failed, erased], []).failedRequests).toEqual([])
  })
})

// The rule of ties changed with the absorbing `done`; what each case protects did not.
describe("erasure registry merge (Spec 004, 8.1, P3r)", () => {
  const early = "2026-12-22T00:00:00.000Z"
  const late = "2026-12-23T00:00:00.000Z"
  const batch = (
    value: ErasureEntry,
    { sequence = value.sequence, coverageAt = COVERAGE["later batch"] } = {}
  ) => ({ entries: [value], sequence, coverageAt })

  it("keeps a denied batch over a pending snapshot (case a)", () => {
    const denied = entry("denied", { sequence: "7" })
    const result = mergeErasureRegistry([entry("pending")], [batch(denied)])
    expect(result.entries).toEqual([denied])
    expect(result.failedRequests).toEqual([])
    expect(result.conflicts).toEqual([])
  })

  it("lets the higher state version win and the batch tie-break even when older than the snapshot", () => {
    // A later batch does not take a finished request back; only its sequence counts.
    for (const state of ["done", "denied"] as const) {
      expect(
        mergeErasureRegistry(
          [entry(state, { sequence: "10" })],
          [batch(entry("pending", { sequence: "11" }))]
        ).entries
      ).toEqual([entry(state, { sequence: "11" })])
    }

    // Same state: the batch wins, although older, and the sequence of the snapshot stays.
    const older = { sequence: "4", coverageAt: "2026-12-22T12:00:00.000Z" }
    for (const state of names) {
      const result = mergeErasureRegistry(
        [entry(state, { sequence: "10", occurredAt: late })],
        [batch(entry(state, { sequence: "4", occurredAt: early }), older)]
      )
      expect(result.entries).toEqual([entry(state, { sequence: "10", occurredAt: early })])
      expect(result.conflicts).toEqual([])
    }

    // Two different terminal states are not a tie: `done` stays, on either side, and it is reported.
    const conflicts = [{ kind: "terminal-state", organizationId: org, operationId: op }]
    const doneFirst = mergeErasureRegistry(
      [entry("done", { sequence: "10" })],
      [batch(entry("denied", { sequence: "4" }), older)]
    )
    expect(doneFirst.entries).toEqual([entry("done", { sequence: "10" })])
    expect(doneFirst.conflicts).toEqual(conflicts)
    const deniedLast = mergeErasureRegistry(
      [entry("pending")],
      [batch(entry("done", { sequence: "4" }), older), batch(entry("denied", { sequence: "9" }))]
    )
    expect(deniedLast.entries).toEqual([entry("done", { sequence: "9" })])
    expect(deniedLast.conflicts).toContainEqual(conflicts[0])
  })

  it("sorts batches by sequence and coverageAt regardless of input order", () => {
    // The batch that must win has the older instant, so no other rule could choose it.
    const chosen = entry("done", { sequence: "3", occurredAt: early })
    const other = entry("done", { sequence: "4", occurredAt: late })
    for (const [winner, loser] of [
      // The sequence comes before the coverage.
      [
        batch(chosen, { sequence: "9", coverageAt: COVERAGE["earlier batch"] }),
        batch(other, { sequence: "4", coverageAt: COVERAGE["later batch"] }),
      ],
      // With the same sequence, the coverage decides.
      [
        batch(chosen, { sequence: "9", coverageAt: COVERAGE["later batch"] }),
        batch(other, { sequence: "9", coverageAt: COVERAGE["earlier batch"] }),
      ],
    ] as const) {
      for (const order of [
        [winner, loser],
        [loser, winner],
      ]) {
        const result = mergeErasureRegistry([entry("pending", { sequence: "2" })], order)
        // The highest sequence of the entries, neither the one of the winner nor of an envelope.
        expect(result.entries).toEqual([{ ...chosen, sequence: "4" }])
        expect(result.maxSequence).toBe("4")
      }
    }
  })

  it("omits failed requests once another operation erased the same message", () => {
    const failed = entry("failed", { sequence: "8" })
    const erased = entry("done", {
      operationId: "0190d5a0-0000-7000-8000-00000000b304",
      sequence: "9",
    })
    const result = mergeErasureRegistry([failed, erased], [])
    expect(result.failedRequests).toEqual([])
    expect(result.entries).toEqual([failed, erased])
  })

  it("reports failed denials separately without personal data", () => {
    const failed = entry("failed", { sequence: "8" })
    const result = mergeErasureRegistry([entry("pending")], [batch(failed)])
    expect(result.entries).toEqual([failed])
    expect(result.failedRequests).toEqual([
      {
        organizationId: org,
        operationId: op,
        messageId: message,
        occurredAt: "2026-12-23T10:00:00.000Z",
      },
    ])
  })
})

describe("numbers of the merged registry", () => {
  const assign = (sequences: readonly string[], floor = 0n) => {
    const entries = sequences.map((sequence) => entry("done", { sequence }))
    const { entries: rows, maxSequence } = assignSequences(entries, floor)
    expect(rows.map((row) => ({ ...row, sequence: "" }))).toEqual(
      entries.map((one) => ({ ...one, sequence: "" }))
    )
    return [rows.map(({ sequence }) => sequence), maxSequence]
  }
  const MAX = "9223372036854775807"

  it.each<readonly [string, string[], bigint, string[], string]>([
    ["nothing", [], 0n, [], "0"],
    ["nothing, below what is outside", [], 7n, [], "7"],
    ["two of a batch that is gone", ["1", "1"], 0n, ["1", "2"], "2"],
    ["one that is free up to a higher one after it", ["1", "1", "2"], 0n, ["1", "3", "2"], "3"],
    ["three of the same", ["4", "4", "4", "9"], 5n, ["4", "10", "11", "9"], "11"],
    ["what the envelopes already used", ["1", "1"], 8n, ["1", "9"], "9"],
    ["placeholders of the legacy batches", ["0", "0", "3"], 0n, ["0", "4", "3"], "4"],
    [
      "numbers that a double does not hold",
      ["9007199254740993", "9007199254740993"],
      0n,
      ["9007199254740993", "9007199254740994"],
      "9007199254740994",
    ],
    ["the last number of all, once", [MAX], 0n, [MAX], MAX],
  ])("gives a new one only above everything: %s", (_name, sequences, floor, rows, max) => {
    expect(assign(sequences, floor)).toEqual([rows, max])
  })

  it("refuses a number that the database cannot hold", () => {
    expect(() => assign([MAX, MAX])).toThrow("erasure registry sequence is exhausted")
    expect(() => assign([`${BigInt(MAX) + 1n}`])).toThrow("erasure registry sequence is exhausted")
    expect(() => assign(["1", "1"], BigInt(MAX))).toThrow("erasure registry sequence is exhausted")
  })
})

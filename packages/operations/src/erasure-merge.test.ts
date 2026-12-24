import { describe, expect, it } from "vitest"

import type { ErasureEntry } from "./formats.ts"
import { mergeErasureRegistry, type ErasureMergeBatch } from "./erasure-merge.ts"

const org = "0190d5a0-0000-7000-8000-00000000b301"
const op = "0190d5a0-0000-7000-8000-00000000b302"
const message = "0190d5a0-0000-7000-8000-00000000b303"

const entry = (overrides: Partial<ErasureEntry> = {}): ErasureEntry => ({
  organizationId: org,
  operationId: op,
  messageId: message,
  occurredAt: "2026-12-23T10:00:00.000Z",
  state: "pending",
  stateVersion: 1,
  reason: null,
  sequence: "5",
  ...overrides,
})

const batch = (
  entries: ErasureEntry[],
  { sequence = "7", coverageAt = "2026-12-23T10:05:00.000Z" }: Partial<ErasureMergeBatch> = {}
): ErasureMergeBatch => ({ entries, sequence, coverageAt })

describe("erasure registry merge (Spec 004, 8.1, P3r)", () => {
  it("keeps a denied batch over a pending snapshot (case a)", () => {
    const result = mergeErasureRegistry(
      [entry()],
      [batch([entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "7" })])]
    )

    expect(result.entries).toEqual([
      entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "7" }),
    ])
    expect(result.failedRequests).toEqual([])
  })

  it("lets the higher state version win and the batch tie-break even when older than the snapshot", () => {
    const terminalSnapshot = entry({ state: "done", stateVersion: 2, sequence: "10" })
    const pendingBatch = batch([entry({ state: "pending", sequence: "11" })], {
      sequence: "11",
    })
    expect(mergeErasureRegistry([terminalSnapshot], [pendingBatch]).entries).toEqual([
      entry({ state: "done", stateVersion: 2, sequence: "11" }),
    ])

    // Equal terminal stateVersion: a batch older than the snapshot still wins the tie, and the
    // merged sequence never regresses below the snapshot sequence.
    expect(
      mergeErasureRegistry(
        [entry({ state: "done", stateVersion: 2, sequence: "10" })],
        [
          batch([entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "4" })], {
            sequence: "4",
            coverageAt: "2026-12-22T12:00:00.000Z",
          }),
        ]
      ).entries
    ).toEqual([entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "10" })])

    const olderBatch = batch(
      [
        entry({
          state: "done",
          stateVersion: 2,
          sequence: "4",
          occurredAt: "2026-12-22T00:00:00.000Z",
        }),
      ],
      { sequence: "4", coverageAt: "2026-12-22T12:00:00.000Z" }
    )
    const laterBatch = batch(
      [entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "9" })],
      { sequence: "9", coverageAt: "2026-12-23T12:00:00.000Z" }
    )
    expect(mergeErasureRegistry([entry()], [olderBatch, laterBatch]).entries).toEqual([
      entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "9" }),
    ])
  })

  it("sorts batches by sequence and coverageAt regardless of input order", () => {
    const lowerSequence = batch(
      [entry({ state: "done", stateVersion: 2, reason: null, sequence: "4" })],
      { sequence: "4", coverageAt: "2026-12-23T12:00:00.000Z" }
    )
    const higherSequence = batch(
      [entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "9" })],
      { sequence: "9", coverageAt: "2026-12-23T10:00:00.000Z" }
    )
    for (const order of [
      [lowerSequence, higherSequence],
      [higherSequence, lowerSequence],
    ]) {
      expect(mergeErasureRegistry([entry()], order).entries).toEqual([
        entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "9" }),
      ])
    }

    const earlierCoverage = batch(
      [entry({ state: "done", stateVersion: 2, reason: null, sequence: "9" })],
      { sequence: "9", coverageAt: "2026-12-23T09:00:00.000Z" }
    )
    const laterCoverage = batch(
      [entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "9" })],
      { sequence: "9", coverageAt: "2026-12-23T12:00:00.000Z" }
    )
    for (const order of [
      [earlierCoverage, laterCoverage],
      [laterCoverage, earlierCoverage],
    ]) {
      expect(mergeErasureRegistry([entry()], order).entries).toEqual([
        entry({ state: "denied", stateVersion: 2, reason: "denied", sequence: "9" }),
      ])
    }
  })

  it("omits failed requests once another operation erased the same message", () => {
    const otherOperation = "0190d5a0-0000-7000-8000-00000000b304"
    const result = mergeErasureRegistry(
      [
        entry({ state: "denied", stateVersion: 2, reason: "failed", sequence: "8" }),
        entry({
          operationId: otherOperation,
          state: "done",
          stateVersion: 2,
          reason: null,
          sequence: "9",
        }),
      ],
      []
    )
    expect(result.failedRequests).toEqual([])
    expect(result.entries).toHaveLength(2)
  })

  it("reports failed denials separately without personal data", () => {
    const result = mergeErasureRegistry(
      [entry()],
      [
        batch([entry({ state: "denied", stateVersion: 2, reason: "failed", sequence: "8" })], {
          sequence: "8",
        }),
      ]
    )

    expect(result.entries).toEqual([
      entry({ state: "denied", stateVersion: 2, reason: "failed", sequence: "8" }),
    ])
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

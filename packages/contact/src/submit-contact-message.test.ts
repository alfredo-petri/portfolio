import { describe, expect, it, vi } from "vitest"

import { submitContactMessage } from "./submit-contact-message.ts"

describe("submitContactMessage canonical organization", () => {
  it("completes the operation with the canonical lowercase organization id for a direct uppercase caller", async () => {
    const begin = vi.fn(async (..._args: unknown[]) => ({
      kind: "new" as const,
      id: "0190d5a0-0000-7000-8000-000000000099",
    }))
    const complete = vi.fn(async (..._args: unknown[]) => undefined)
    const unitOfWork = {
      run: async <T>(work: (ports: never) => Promise<T>): Promise<T> =>
        work({
          messages: { insert: vi.fn(async () => undefined) },
          operations: { begin, complete },
          outbox: { append: vi.fn(async () => undefined) },
          jobs: { enqueue: vi.fn(async () => undefined) },
        } as never),
    }
    const submit = submitContactMessage({
      unitOfWork,
      clock: { now: () => new Date("2026-12-21T12:00:00Z") },
      hasher: { hash: () => "hash" },
    })
    const org = "0190d5a0-0000-7000-8000-0000000000aa"
    await submit({
      organizationId: org.toUpperCase(),
      actor: { type: "anonymous" },
      idempotencyKey: "0190d5a0-0000-7000-8000-0000000000bb".toUpperCase(),
      input: {
        name: "Example",
        email: "a@example.com",
        message: "Hello there friend",
        locale: "en",
      },
      traceparent: null,
    })
    expect(begin.mock.calls[0]?.[0]).toMatchObject({
      organizationId: org,
      idempotencyKey: "0190d5a0-0000-7000-8000-0000000000bb",
    })
    expect(complete).toHaveBeenCalledWith(org, expect.any(String), "succeeded", expect.any(Object))
  })
})

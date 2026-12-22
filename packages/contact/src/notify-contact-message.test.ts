import { describe, expect, it, vi } from "vitest"

import { notifyContactMessage, type NotifyContactMessageDeps } from "./notify-contact-message.ts"
import type { ContactMessageState } from "./ports.ts"

const ORGANIZATION = "0190d5a0-0000-7000-8000-000000000001"
const MESSAGE = "0190d5a0-0000-7000-8000-000000000002"
const NOW = new Date("2026-12-21T12:00:00Z")

const setup = (state: ContactMessageState | null, alreadyNotified = false) => {
  const deps = {
    messages: { findCurrent: vi.fn(async () => state) },
    notifications: { exists: vi.fn(async () => alreadyNotified) },
    notifier: { notify: vi.fn(async () => undefined) },
    record: vi.fn(
      async (): Promise<"recorded" | "already-recorded" | "skipped-erased" | "skipped-missing"> =>
        "recorded"
    ),
    clock: { now: () => NOW },
  } satisfies NotifyContactMessageDeps
  return { deps, notify: notifyContactMessage(deps) }
}

describe("notifyContactMessage", () => {
  it("notifies with the stored locale and records the notification", async () => {
    const { deps, notify } = setup({ id: MESSAGE, locale: "pt-BR", state: "active" })

    expect(await notify({ organizationId: ORGANIZATION, messageId: MESSAGE })).toBe("notified")
    expect(deps.notifier.notify).toHaveBeenCalledExactlyOnceWith({
      organizationId: ORGANIZATION,
      messageId: MESSAGE,
      locale: "pt-BR",
    })
    expect(deps.record).toHaveBeenCalledExactlyOnceWith(ORGANIZATION, MESSAGE, NOW)
  })

  it.each([
    [
      "an erased message",
      { id: MESSAGE, locale: "en", state: "erased" } as const,
      "skipped-erased",
    ],
    ["a missing message", null, "skipped-missing"],
  ])("does not notify %s", async (_label, state, outcome) => {
    const { deps, notify } = setup(state)

    expect(await notify({ organizationId: ORGANIZATION, messageId: MESSAGE })).toBe(outcome)
    expect(deps.notifier.notify).not.toHaveBeenCalled()
    expect(deps.record).not.toHaveBeenCalled()
  })

  it("does not notify again once the notification is recorded", async () => {
    const { deps, notify } = setup({ id: MESSAGE, locale: "en", state: "active" }, true)

    expect(await notify({ organizationId: ORGANIZATION, messageId: MESSAGE })).toBe(
      "already-notified"
    )
    expect(deps.notifier.notify).not.toHaveBeenCalled()
  })

  it("returns skipped-erased when revalidation at record time finds the message erased", async () => {
    const { deps, notify } = setup({ id: MESSAGE, locale: "en", state: "active" })
    deps.record.mockResolvedValueOnce("skipped-erased")

    expect(await notify({ organizationId: ORGANIZATION, messageId: MESSAGE })).toBe(
      "skipped-erased"
    )
    expect(deps.record).toHaveBeenCalledOnce()
  })

  it("records nothing when the notifier fails, so the job can retry", async () => {
    const { deps, notify } = setup({ id: MESSAGE, locale: "en", state: "active" })
    deps.notifier.notify.mockRejectedValueOnce(new Error("provider unavailable"))

    await expect(notify({ organizationId: ORGANIZATION, messageId: MESSAGE })).rejects.toThrow(
      "provider unavailable"
    )
    expect(deps.record).not.toHaveBeenCalled()
  })
})

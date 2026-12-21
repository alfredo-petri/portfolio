import { describe, expect, it, vi } from "vitest"

import { purgeExpiredSubmissions } from "./purge-expired-submissions.ts"

describe("purgeExpiredSubmissions", () => {
  it("purges submission records created more than 24 hours before now", async () => {
    const purgeSubmissions = vi.fn(async () => 2)
    const purge = purgeExpiredSubmissions({
      operations: { purgeSubmissions },
      clock: { now: () => new Date("2026-12-21T12:00:00Z") },
    })

    expect(await purge()).toBe(2)
    expect(purgeSubmissions).toHaveBeenCalledExactlyOnceWith(new Date("2026-12-20T12:00:00Z"))
  })
})

import { describe, expect, it } from "vitest"

import { describeSafely, printableName, UsageError } from "./support.ts"

describe("error descriptions of the operator CLIs", () => {
  it("names a filesystem error as one, never as a SQLSTATE", () => {
    const readOnly = Object.assign(new Error("EROFS: read-only file system, open '/x'"), {
      errno: -30,
      code: "EROFS",
      syscall: "open",
    })
    expect(describeSafely(readOnly, [])).toBe("the filesystem refused the operation (EROFS)")
    const full = Object.assign(new Error("ENOSPC: no space left on device"), {
      errno: -28,
      code: "ENOSPC",
    })
    expect(describeSafely(full, [])).toBe("the filesystem refused the operation (ENOSPC)")
    const denied = Object.assign(new Error("EACCES"), { errno: -13, code: "EACCES" })
    expect(describeSafely(denied, [])).toBe("the job user has no permission (EACCES)")
    expect(describeSafely(denied, [])).not.toContain("SQLSTATE")
  })

  it("names a PostgreSQL error with its SQLSTATE and a network failure as unreachable", () => {
    const unique = Object.assign(new Error("duplicate key value violates unique constraint"), {
      severity: "ERROR",
      code: "23505",
    })
    expect(describeSafely(unique, [])).toBe("the database refused the operation (SQLSTATE 23505)")
    const refused = Object.assign(new Error("connect ECONNREFUSED"), {
      errno: -111,
      code: "ECONNREFUSED",
    })
    expect(describeSafely(refused, [])).toContain("unreachable (ECONNREFUSED)")
  })

  it("never repeats an unknown message or a name with other characters", () => {
    expect(describeSafely(new Error("value person@example.com is wrong"), ["known "])).toBeNull()
    expect(describeSafely(new Error("known failure"), ["known "])).toBe("known failure")
    expect(printableName("key-ok_1")).toBe("key-ok_1")
    expect(printableName("bad\nname")).toBe("<invalid name>")
    expect(new UsageError("Missing: X\n").message).toBe("Missing: X\n")
  })
})

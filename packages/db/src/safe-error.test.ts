import { describe, expect, it } from "vitest"

import { describeCliError } from "./safe-error.ts"

describe("describeCliError connection timeouts", () => {
  it.each([
    "timeout expired",
    "timeout exceeded when trying to connect",
    "Connection terminated due to connection timeout",
  ])("reports the driver error %j as a connection failure, even when wrapped", (message) => {
    const error = new Error(message)

    expect(describeCliError(error)).toBe("could not connect to the database")
    expect(describeCliError(new Error("wrapper", { cause: error }))).toBe(
      "could not connect to the database"
    )
  })

  it("keeps other errors generic and never prints their message", () => {
    expect(describeCliError(new Error("timeout expired for person@example.com"))).toBe(
      "database operation failed"
    )
    expect(describeCliError(Object.assign(new Error("timeout expired"), { code: "P0001" }))).toBe(
      "database operation failed (P0001)"
    )
  })
})

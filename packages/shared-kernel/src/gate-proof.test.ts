import { describe, expect, it } from "vitest"

import { uuidv7 } from "./index.ts"

describe("gate proof", () => {
  it("a legitimate new test passes without any other edit", () => {
    expect(uuidv7()).toHaveLength(36)
  })
})

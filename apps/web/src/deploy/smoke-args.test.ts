import { describe, expect, it } from "vitest"

import { parseSmokeArgs } from "./smoke-args"

const SHA = "0123456789abcdef0123456789abcdef01234567"
const BASE = "https://alfredopetri.dev.br"

describe("smoke:redirects arguments", () => {
  it("accepts a base URL without an expected commit", () => {
    expect(parseSmokeArgs([BASE])).toEqual({ base: BASE, expectedSha: undefined })
  })

  it.each([
    [[BASE, "--expect-sha", SHA], SHA],
    [[BASE, `--expect-sha=${SHA}`], SHA],
  ])("accepts an expected commit (%j)", (argv, expectedSha) => {
    expect(parseSmokeArgs(argv)).toEqual({ base: BASE, expectedSha })
  })

  it.each([
    ["missing base", []],
    ["too many arguments", [BASE, "extra"]],
    ["unknown flag", [BASE, "--strict"]],
    ["flag without value", [BASE, "--expect-sha"]],
    ["empty value", [BASE, "--expect-sha", ""]],
    ["equals without value", [BASE, "--expect-sha="]],
    ["short commit", [BASE, "--expect-sha", "abc123"]],
    ["non-hex commit", [BASE, "--expect-sha", "z".repeat(40)]],
    ["duplicate flag", [BASE, "--expect-sha", SHA, "--expect-sha", SHA]],
    ["both forms", [BASE, "--expect-sha", SHA, `--expect-sha=${SHA}`]],
    ["flag before base", ["--expect-sha", SHA, BASE]],
    ["invalid url", ["not-a-url"]],
    ["non-http url", ["ftp://example.com"]],
  ])("rejects %s", (_name, argv) => {
    expect(() => parseSmokeArgs(argv)).toThrow()
  })
})

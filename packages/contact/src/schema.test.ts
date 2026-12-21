import { describe, expect, it } from "vitest"

import { contactMessageInputSchema, toFieldIssues } from "./schema.ts"

const valid = {
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "pt-BR",
}

const issuesFor = (input: unknown) => {
  const result = contactMessageInputSchema.safeParse(input)
  return result.success ? [] : toFieldIssues(result.error)
}

describe("contactMessageInputSchema", () => {
  it.each([
    ["name", "ab"],
    ["name", "a".repeat(100)],
    ["message", "m".repeat(10)],
    ["message", "m".repeat(2000)],
  ])("accepts %s at the inclusive limit (%#)", (field, value) => {
    expect(contactMessageInputSchema.safeParse({ ...valid, [field]: value }).success).toBe(true)
  })

  it.each([
    ["name", "a", "too_small"],
    ["name", "a".repeat(101), "too_big"],
    ["message", "m".repeat(9), "too_small"],
    ["message", "m".repeat(2001), "too_big"],
  ])("rejects %s outside the limit (%#)", (field, value, code) => {
    expect(issuesFor({ ...valid, [field]: value })).toEqual([{ path: field, code }])
  })

  it("measures the limits after trimming and returns trimmed values", () => {
    expect(issuesFor({ ...valid, name: "  a  " })).toEqual([{ path: "name", code: "too_small" }])
    expect(
      contactMessageInputSchema.parse({
        ...valid,
        name: "  Example  ",
        email: " person@example.com ",
      })
    ).toMatchObject({
      name: "Example",
      email: "person@example.com",
    })
  })

  it("rejects an invalid email, an unsupported locale and unknown fields", () => {
    expect(issuesFor({ ...valid, email: "not-an-email" })).toEqual([
      { path: "email", code: "invalid_format" },
    ])
    expect(issuesFor({ ...valid, locale: "pt" })).toEqual([
      { path: "locale", code: "invalid_value" },
    ])
    expect(issuesFor({ ...valid, phone: "000" })).toEqual([{ path: "", code: "unrecognized_keys" }])
  })

  it("reports missing fields without echoing submitted values", () => {
    const issues = issuesFor({ email: "person@example.com" })
    expect(issues.map((issue) => issue.path).sort()).toEqual(["locale", "message", "name"])
    expect(JSON.stringify(issues)).not.toContain("person@example.com")
  })
})

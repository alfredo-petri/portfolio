import { describe, expect, it } from "vitest"

import {
  integerBetween,
  isExactOrigin,
  optionalOtlpEndpoint,
  originList,
  ratioBetween,
  socketPath,
} from "./values.ts"

describe("isExactOrigin", () => {
  it.each(["https://example.com", "https://example.com:8443", "http://127.0.0.1:4000"])(
    "accepts %s",
    (value) => {
      expect(isExactOrigin(value)).toBe(true)
    }
  )

  it.each([
    "https://example.com/",
    "https://example.com/app",
    "https://example.com?",
    "https://example.com#",
    "https://user@example.com",
    "https://*.example.com",
    "https://EXAMPLE.com",
    "https://example.com:443",
    " https://example.com",
    "ftp://example.com",
    "example.com",
    "null",
    "*",
    "",
  ])("refuses %j", (value) => {
    expect(isExactOrigin(value)).toBe(false)
  })
})

describe("originList", () => {
  it("splits entries and ignores the spaces around them", () => {
    expect(originList.parse("https://a.example.com, https://b.example.com")).toEqual([
      "https://a.example.com",
      "https://b.example.com",
    ])
  })
})

describe("integerBetween", () => {
  const schema = integerBetween(1, 4)

  it("accepts the limits", () => {
    expect([schema.parse("1"), schema.parse("4")]).toEqual([1, 4])
  })

  it.each(["0", "5", "-1", "1.0", "1e0", "0x1", "+2", " 2", "02", ""])("refuses %j", (value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })
})

describe("ratioBetween", () => {
  const schema = ratioBetween(0.01, 1)

  it("accepts the limits", () => {
    expect([schema.parse("0.01"), schema.parse("1"), schema.parse("1.0")]).toEqual([0.01, 1, 1])
  })

  it.each(["0", "0.001", "1.01", "1e-1", ".5", "NaN", "Infinity", ""])("refuses %j", (value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })
})

describe("socketPath", () => {
  it("accepts only the slots of the requested service", () => {
    const schema = socketPath("rum")
    expect(schema.safeParse("/run/portfolio/rum/a.sock").success).toBe(true)
    expect(schema.safeParse("/run/portfolio/rum/b.sock").success).toBe(true)
    expect(schema.safeParse("/run/portfolio/api/a.sock").success).toBe(false)
    expect(schema.safeParse("/run/portfolio/rum/a.sock/").success).toBe(false)
  })
})

describe("optionalOtlpEndpoint", () => {
  it.each(["http://otel-collector:4318", "https://otel.example.com/base", "http://[::1]:4318"])(
    "accepts %s",
    (value) => {
      expect(optionalOtlpEndpoint.parse(value)).toBe(value)
    }
  )

  it.each([
    ["http://otel-collector:4318/", "http://otel-collector:4318"],
    ["https://otel.example.com/base//", "https://otel.example.com/base"],
  ])("removes the trailing slash of %s", (value, expected) => {
    expect(optionalOtlpEndpoint.parse(value)).toBe(expected)
  })

  it("treats an empty value as missing", () => {
    expect(optionalOtlpEndpoint.parse("")).toBeUndefined()
  })

  it.each([
    "http://user:password@otel-collector:4318",
    "http://user@otel-collector:4318",
    "http://:password@otel-collector:4318",
    "http://otel-collector:4318?token=value",
    "http://otel-collector:4318?",
    "http://otel-collector:4318#fragment",
    "http://otel-collector:4318#",
    "grpc://otel-collector:4317",
    "ftp://otel-collector",
    "file:///tmp/traces",
    "otel-collector:4318",
    "not-a-url",
  ])("refuses %s without echoing it", (value) => {
    const result = optionalOtlpEndpoint.safeParse(value)
    expect(result.success).toBe(false)
    expect(result.error?.message).not.toContain(value)
  })
})

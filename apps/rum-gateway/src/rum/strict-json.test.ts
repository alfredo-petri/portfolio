import { describe, expect, it } from "vitest"

import { decodeStrictUtf8, parseStrictJson, StrictJsonError } from "./strict-json.ts"

const invalid = (text: string) => expect(() => parseStrictJson(text)).toThrow(StrictJsonError)

describe("parseStrictJson", () => {
  it("parses ordinary JSON into null-prototype objects", () => {
    const parsed = parseStrictJson('{"a":[1,-2.5e3,true,false,null,"x\\n\\u0041"]}') as {
      a: unknown[]
    }
    expect(parsed.a).toEqual([1, -2500, true, false, null, "x\nA"])
    expect(Object.getPrototypeOf(parsed)).toBeNull()
  })

  it("rejects duplicate keys at any depth", () => {
    invalid('{"a":1,"a":2}')
    invalid('{"outer":{"x":1,"x":2}}')
    invalid('[{"k":[{"z":1,"z":2}]}]')
  })

  it("rejects __proto__ keys", () => {
    invalid('{"__proto__":{"polluted":true}}')
    invalid('{"outer":{"__proto__":{"polluted":true}}}')
  })

  it("rejects non-finite numbers, NaN, Infinity and malformed numbers", () => {
    invalid("1e400")
    invalid("-1e400")
    invalid("NaN")
    invalid("Infinity")
    invalid("01")
    invalid("+1")
    invalid(".5")
    invalid("1.")
    invalid("1e")
    invalid("-")
  })

  it("rejects deep nesting beyond the limit", () => {
    invalid(`${"[".repeat(80)}0${"]".repeat(80)}`)
  })

  it("rejects unicode and encoding defects", () => {
    invalid('"\\ud800"')
    invalid('"\\udc00"')
    invalid('"\\ud800\\u0041"')
    invalid('"\\u12"')
    invalid('"\u0001"')
    expect(() => decodeStrictUtf8(Buffer.from([0xff, 0xfe]))).toThrow(StrictJsonError)
    expect(() => decodeStrictUtf8(Buffer.from([0xc0, 0xaf]))).toThrow(StrictJsonError)
    expect(decodeStrictUtf8(Buffer.from("ação", "utf8"))).toBe("ação")
  })

  it("keeps a leading UTF-8 BOM so the parser rejects it", () => {
    const decoded = decodeStrictUtf8(Buffer.from("\ufeff{}", "utf8"))
    expect(decoded).toBe("\ufeff{}")
    expect(() => parseStrictJson(decoded)).toThrow(StrictJsonError)
    expect(() => parseStrictJson("\ufeff{}")).toThrow(StrictJsonError)
  })

  it("rejects trailing data, missing values and raw BOM", () => {
    invalid('{"a":1} trailing')
    invalid('{"a":}')
    invalid('{"a":1')
    invalid("\ufeff{}")
    invalid("")
  })
})

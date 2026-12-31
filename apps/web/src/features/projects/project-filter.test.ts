import { describe, expect, it } from "vitest"

import { fillLabel, readTechnology, withTechnology } from "./project-filter"

const at = (search: string) => new URL(`https://example.com/projects${search}`)

describe("technology in the address (RP2, RP3)", () => {
  it("reads the value as it was shared", () => {
    expect(readTechnology(at("?tech=Example+UI"))).toBe("Example UI")
    expect(readTechnology(at("?tech=C%2B%2B&utm=x"))).toBe("C++")
    expect(readTechnology(at("?tech=First&tech=Second"))).toBe("First")
  })

  it("has no filter without a value, and keeps an unknown one", () => {
    expect(readTechnology(at(""))).toBeUndefined()
    expect(readTechnology(at("?tech="))).toBeUndefined()
    expect(readTechnology(at("?tech=%E0%A4%A"))).toBeTypeOf("string")
    expect(readTechnology(at("?tech=nothing"))).toBe("nothing")
  })

  it("changes only its own parameter and survives a round trip", () => {
    const url = at("?utm=x&tech=Old#main")
    for (const technology of ["C++", "C#", "Example & Co", "Éxemplo"]) {
      const changed = withTechnology(url, technology)
      expect(readTechnology(changed)).toBe(technology)
      expect([changed.pathname, changed.searchParams.get("utm"), changed.hash]).toEqual([
        "/projects",
        "x",
        "#main",
      ])
    }
    expect(withTechnology(url, undefined).href).toBe("https://example.com/projects?utm=x#main")
    expect(url.href).toBe("https://example.com/projects?utm=x&tech=Old#main")
  })
})

describe("labels with numbers", () => {
  it("fills each number wherever the language puts it", () => {
    expect(fillLabel("{shown} of {total}", { shown: 0, total: 12 })).toBe("0 of 12")
    expect(fillLabel("De {total}, {shown}", { shown: 3, total: 12 })).toBe("De 12, 3")
  })
})

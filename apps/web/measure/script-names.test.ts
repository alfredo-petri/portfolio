import { describe, expect, it } from "vitest"

import { inertType, isFileName, isScriptName, publicName } from "./script-names.ts"

const ORIGIN = "http://127.0.0.1:1"
const SECRET = "SENTINEL-7c1e90"

describe("name of a script in the report", () => {
  it("is the whole path of a file, with the hash that it has", () => {
    for (const [address, name] of [
      [`${ORIGIN}/_astro/client.Ab12.js`, "/_astro/client.Ab12.js"],
      [`${ORIGIN}/a.js#part`, "/a.js"],
      ["http://127.0.0.1:2/a.js", "http://127.0.0.1:2/a.js"],
      ["https://example.com/a.js", "https://example.com/a.js"],
    ] as const) {
      expect(publicName(ORIGIN, address)).toBe(name)
      expect(isFileName(name)).toBe(true)
    }
  })

  it("tells what a page wrote only by a digest, which still compares", () => {
    const names = [
      `${ORIGIN}/a.js?key=${SECRET}`,
      `http://user:${SECRET}@127.0.0.1:1/a.js`,
      `data:text/javascript,${SECRET}`,
      `DATA:text/javascript,${SECRET}`,
      SECRET,
      `http://[${SECRET}`,
      `javascript:${SECRET}`,
      "",
    ].map((address) => publicName(ORIGIN, address))
    expect(new Set(names).size).toBe(names.length)
    for (const name of names) {
      expect(name).toMatch(/^(?:\/a\.js|a (?:data|bare|other) script) \(sha256:[0-9a-f]{64}\)$/)
      expect(name).not.toContain(SECRET)
      expect(isScriptName(name)).toBe(true)
    }
    // The port of each image is another one, and the key is the same.
    expect(publicName("http://127.0.0.1:2", `http://127.0.0.1:2/a.js?key=${SECRET}`)).toBe(names[0])
    expect(publicName(ORIGIN, `blob:${ORIGIN}/${SECRET}`)).toBe("a blob script")
    expect(isScriptName("a blob script")).toBe(true)
  })

  it("has no other form", () => {
    for (const name of [
      `data:text/javascript,${SECRET}`,
      `/a.js?key=${SECRET}`,
      "/a.js#part",
      "/a b.js",
      "https://user@example.com/a.js",
      "https://example.com",
      `a ${SECRET} script (sha256:${"a".repeat(64)})`,
      "a data script",
      `a data script (sha256:${"a".repeat(63)})`,
      "/a.js\n",
      "",
    ]) {
      expect(isScriptName(name), name).toBe(false)
    }
    expect(isFileName("a blob script")).toBe(false)
  })
})

describe("type of a data block in the report", () => {
  it("is a known one, or none", () => {
    expect(["application/ld+json", " APPLICATION/JSON ", "importmap"].map(inertType)).toEqual([
      "application/ld+json",
      "application/json",
      "importmap",
    ])
    expect([null, "", SECRET, `text/${SECRET}`].map(inertType)).toEqual(Array(4).fill("other"))
  })
})

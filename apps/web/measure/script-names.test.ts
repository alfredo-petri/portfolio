import { describe, expect, it } from "vitest"

import { addressOf, inertType, isRumClient, labelOf, transportOf } from "./script-names.ts"

const ORIGIN = "http://127.0.0.1:1"
const SECRET = "SENTINEL-7c1e90"

describe("name of a script in the report", () => {
  const all = (addresses: readonly string[]) =>
    addresses.map((address) => labelOf(addressOf(ORIGIN, address)))

  it("is the whole path of a file, with the hash that it has", () => {
    // Told by its digest: any change in it is another one.
    const files = all([
      `${ORIGIN}/_astro/client.Ab12.js`,
      `${ORIGIN}/_astro/client.Ab13.js`,
      `${ORIGIN}/client.Ab12.js`,
      `${ORIGIN}/_astro/client.Ab12.js?x`,
      "http://127.0.0.1:2/_astro/client.Ab12.js",
      "https://example.com/_astro/client.Ab12.js",
    ])
    expect(new Set(files).size).toBe(files.length)
    expect(files.map((name) => name.split(" ")[0])).toEqual([
      ...Array<string>(4).fill("own"),
      ...Array<string>(2).fill("foreign"),
    ])
    // The part after it is never asked for, and still makes another module. An empty one counts too.
    const parts = all(
      ["", "#", "?", "?#", "#part", "?part", "#Part"].map((part) => `${ORIGIN}/a.js${part}`)
    )
    expect(new Set(parts).size).toBe(parts.length)
    // The port of each image is another one.
    expect(addressOf("http://127.0.0.1:2", "http://127.0.0.1:2/a.js")).toEqual(
      addressOf(ORIGIN, `${ORIGIN}/a.js`)
    )
  })

  it("tells what a page wrote only by a digest, which still compares", () => {
    const names = all([
      `${ORIGIN}/${SECRET}.js`,
      `${ORIGIN}/a.js?key=${SECRET}`,
      `http://user:${SECRET}@127.0.0.1:1/a.js`,
      `http://${SECRET}.example/a.js`,
      `data:text/javascript,${SECRET}`,
      `data:application/javascript,${SECRET}`,
      `data:text/javascript;charset=utf-8,${SECRET}`,
      `data:text/javascript;base64,${SECRET}`,
      `DATA:text/javascript,${SECRET}`,
      SECRET,
      `http://[${SECRET}`,
      `javascript:${SECRET}`,
      "",
    ])
    expect(new Set(names).size).toBe(names.length)
    for (const name of names) {
      expect(name).toMatch(/^(?:own|foreign|data|bare|other) sha256:[0-9a-f]{64}$/)
      expect(name).not.toContain(SECRET)
    }
    // The identifier of a blob is another one in each page. Where it was made and its fragment are not.
    const blobs = all([
      `blob:${ORIGIN}/${SECRET}`,
      `blob:${ORIGIN}/${SECRET}#one`,
      `blob:${ORIGIN}/${SECRET}#two`,
      `blob:null/${SECRET}`,
      `blob:http://127.0.0.1:2/${SECRET}`,
    ])
    expect(new Set(blobs).size).toBe(blobs.length)
    expect(blobs.join()).not.toContain(SECRET)
    expect(all([`blob:${ORIGIN}/another#one`, "blob:null/another"])).toEqual([blobs[1], blobs[3]])
    expect(addressOf("http://127.0.0.1:2", "blob:http://127.0.0.1:2/x")).toEqual(
      addressOf(ORIGIN, `blob:${ORIGIN}/y`)
    )
  })

  it("has no other form", () => {
    for (const address of [`${ORIGIN}/a.js`, "data:,1", "blob:x", "bare", "javascript:1", ""]) {
      expect(Object.keys(addressOf(ORIGIN, address))).toEqual(["kind", "sha256"])
    }
    // The one of a file with a fragment also says what goes to the network, and never the fragment alone.
    for (const [address, transport] of [
      ["/a.js#x", "/a.js"],
      ["/a.js#", "/a.js"],
      ["/a.js?k#x#y", "/a.js?k"],
      ["/a.js?#x", "/a.js?"],
    ] as const) {
      for (const server of [ORIGIN, "http://127.0.0.1:2", "https://user@example.com"]) {
        const file = addressOf(ORIGIN, server + address)
        const { kind, sha256 } = addressOf(ORIGIN, server + transport)
        expect(file).toEqual({ kind, sha256: file.sha256, transport: sha256 })
        expect(file.sha256).not.toBe(sha256)
        expect(transportOf(file)).toEqual({ kind, sha256 })
      }
    }
    for (const address of ["data:,1#x", "blob:x#y", "bare#x", `${ORIGIN}/a.js?x`]) {
      const other = addressOf(ORIGIN, address)
      expect(Object.keys(other)).toEqual(["kind", "sha256"])
      expect(transportOf(other)).toEqual(other)
    }
  })

  it("is the one of the RUM only with the digest of its code", () => {
    const [code, other] = ["0123456789".padEnd(64, "a"), "0123456788".padEnd(64, "a")]
    const file = `${ORIGIN}/_astro/rum-client.0123456789.js`
    expect(isRumClient(addressOf(ORIGIN, file), code)).toBe(true)
    expect(isRumClient(addressOf(ORIGIN, file), other)).toBe(false)
    for (const address of [`${file}?x`, file.replace("_astro/", ""), file.replace(":1/", ":2/")]) {
      expect(isRumClient(addressOf(ORIGIN, address), code), address).toBe(false)
    }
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

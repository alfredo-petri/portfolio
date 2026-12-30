import { describe, expect, it } from "vitest"

import { surelyHad, unprovenOf } from "./script-origins.ts"
import type { ExecutedScript, RequestedScript } from "./watch-execution.ts"
import type { DeclaredScript } from "./watch-scripts.ts"

const ORIGIN = "http://127.0.0.1:1"
const FILE = `${ORIGIN}/a.js`
const at = (part: string) => (part.startsWith("/") ? ORIGIN + part : FILE + part)

/** Written short: `m#x` is a module that the browser says to have that address, and `c` a classic script. */
const ran = (short: string, document = "page", times = 1): ExecutedScript => ({
  ...{ address: at(short.slice(1)), module: short.startsWith("m"), document, times },
  ...{ frame: document === "page" ? null : `${ORIGIN}/frame`, line: 0, column: 0, text: "1" },
})
const asked = (way: string, document = "page"): RequestedScript => ({
  document,
  way: way.split(" ").map((part) => at(part === "-" ? "" : part)),
})
const tag = (short: string): DeclaredScript => ({
  address: at(short.slice(1)),
  module: short.startsWith("m"),
})
const had = (
  executed: readonly ExecutedScript[],
  requested: readonly RequestedScript[],
  declared: readonly DeclaredScript[] = []
) =>
  surelyHad(executed, requested, declared).map((addresses) =>
    addresses?.map((address) => address.replace(FILE, "").replace(ORIGIN, ""))
  )

describe("address that a script surely had", () => {
  it("is the one that the browser says of a module, if its document asked for it", () => {
    expect(had([ran("m")], [asked("-")])).toEqual([[""]])
    expect(had([ran("m#x")], [asked("#x")])).toEqual([["#x"]])
    expect(had([ran("m#")], [asked("#")])).toEqual([["#"]])
    expect(had([ran("m#x"), ran("m#y")], [asked("#x"), asked("#y")])).toEqual([["#x"], ["#y"]])
    // The place where it was sent to, with a fragment of its own or with the first one.
    expect(had([ran("m#y")], [asked("/b.js#x #y")])).toEqual([["#y"]])
    // Without any fragment there is nothing to tell apart, also in many documents.
    expect(had([ran("m"), ran("m", "frame")], [asked("-")])).toEqual([[""], [""]])
  })

  it("is not known for a module when two could be it", () => {
    // The browser gives the first address to both.
    expect(had([ran("m#x"), ran("m#x")], [asked("#x")])).toEqual([undefined, undefined])
    expect(had([ran("m#x", "page", 2)], [asked("#x")])).toEqual([undefined])
    expect(had([ran("m"), ran("m")], [asked("-")])).toEqual([undefined, undefined])
    // Also in another document, which asked for another one.
    const both = [asked("#x"), asked("#y", "frame")]
    expect(had([ran("m#x"), ran("m#x", "frame")], both)).toEqual([["#x"], undefined])
    expect(had([ran("m"), ran("m", "frame")], [asked("-"), asked("#y", "frame")])).toEqual([
      [""],
      undefined,
    ])
    // A tag is enough to know that there is a fragment.
    expect(had([ran("m")], [asked("-")], [tag("m#x")])).toEqual([[""]])
    expect(had([ran("m")], [asked("#x")])).toEqual([undefined])
  })

  it("is only known for a classic script by its requests", () => {
    // The browser never says its fragment.
    expect(had([ran("c")], [asked("#x")])).toEqual([["#x"]])
    expect(had([ran("c"), ran("c")], [asked("#y"), asked("#x")])).toEqual([["#x"], ["#y"]])
    expect(had([ran("c", "page", 2)], [asked("#y"), asked("#x")])).toEqual([["#x", "#y"]])
    expect(had([ran("c/b.js")], [asked("/b.js#x #x")])).toEqual([["/b.js#x"]])
    expect(had([ran("c"), ran("c")], [asked("-")])).toEqual([[""], [""]])
    // The second one asked for nothing, and could be any.
    expect(had([ran("c"), ran("c")], [asked("#x")])).toEqual([undefined, undefined])
    expect(had([ran("c", "frame")], [asked("#x"), asked("#y")])).toEqual([undefined])
    // The request of a module is not the one of a classic script.
    expect(had([ran("c"), ran("m#y")], [asked("#x"), asked("#y")])).toEqual([["#x"], ["#y"]])
  })

  it("is told by the tags of the page when they are all that ran", () => {
    const tags = [tag("c"), tag("c#x")]
    expect(had([ran("c"), ran("c")], [asked("-")], tags)).toEqual([[""], [""]])
    // One more than the tags, or in a frame, is not one of them.
    expect(had([ran("c"), ran("c"), ran("c")], [asked("-")], tags)).toEqual(
      Array(3).fill(undefined)
    )
    expect(had([ran("c", "frame"), ran("c", "frame")], [asked("-", "frame")], tags)).toEqual(
      Array(2).fill(undefined)
    )
  })

  it("leaves alone what has no address of its own", () => {
    const inline = { ...ran("m"), address: `${ORIGIN}/` }
    expect(surelyHad([inline, inline], [asked("#x")], [])).toEqual([[`${ORIGIN}/`], [`${ORIGIN}/`]])
    expect(surelyHad([{ ...inline, address: "" }], [], [])).toEqual([[""]])
    expect(had([ran("m#x", "page", 0)], [asked("#x")])).toEqual([[]])
    const data = (part: string) => ({ ...ran("m"), address: `data:text/javascript,1${part}` })
    expect(surelyHad([data("#x"), data("#x")], [], [])).toEqual([undefined, undefined])
  })
})

describe("declared module that did not surely run", () => {
  const unproven = (
    declared: readonly string[],
    executed: readonly ExecutedScript[],
    requested: readonly RequestedScript[]
  ) => {
    const tags = declared.map(tag)
    const known = surelyHad(executed, requested, tags)
    const placed = executed.map((script, index) => ({
      ...script,
      ...{ place: undefined, had: known[index] },
    }))
    return unprovenOf(tags, placed, requested).map((address) => address.replace(FILE, ""))
  }

  it("is each one without a run of its own", () => {
    expect(unproven(["m#x"], [ran("m#x")], [asked("#x")])).toEqual([])
    expect(unproven(["m#x", "m#x"], [ran("m#x")], [asked("#x")])).toEqual([])
    expect(unproven(["m#x", "m#y"], [ran("m#x"), ran("m#y")], [asked("#x"), asked("#y")])).toEqual(
      []
    )
    // A single run for two, or two that the browser calls the same.
    expect(unproven(["m#x", "m#y"], [ran("m#x")], [asked("#x")])).toEqual(["#y"])
    expect(unproven(["m#x", "m#y"], [ran("m#y")], [asked("#y")])).toEqual(["#x"])
    expect(unproven(["m#x", "m#y"], [ran("m#x"), ran("m#x")], [asked("#x")])).toEqual(["#x", "#y"])
    expect(unproven(["m"], [ran("m", "frame")], [asked("-", "frame")])).toEqual([""])
    expect(unproven(["m"], [ran("c")], [asked("-")])).toEqual([""])
    // The classic ones are counted by missingOf.
    expect(unproven(["c#x"], [], [])).toEqual([])
  })

  it("is not one that ran where it was sent to, unless another one was sent there too", () => {
    const moved = (declared: string[], requested: string[]) =>
      unproven(
        declared,
        [ran("m#y")],
        requested.map((way) => asked(way))
      )
    expect(moved(["m/b.js#x"], ["/b.js#x #y"])).toEqual([])
    expect(moved(["m/b.js#x"], ["/b.js#x #x"])).toEqual([`${ORIGIN}/b.js#x`])
    expect(moved(["m/b.js", "m/c.js"], ["/b.js #y", "/c.js #y"])).toEqual([
      `${ORIGIN}/b.js`,
      `${ORIGIN}/c.js`,
    ])
  })
})

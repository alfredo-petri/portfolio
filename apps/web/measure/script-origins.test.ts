import { describe, expect, it } from "vitest"

import { originsOf, surelyHad, unprovenOf } from "./script-origins.ts"
import type { ExecutedScript, RequestedScript } from "./watch-execution.ts"
import type { DeclaredScript, ReceivedScript } from "./watch-scripts.ts"

const ORIGIN = "http://127.0.0.1:1"
const FILE = `${ORIGIN}/a.js`
const at = (part: string) => (part.startsWith("/") ? ORIGIN + part : FILE + part)

/** Written short: `m#x` is a module that the browser says to have that address, and `c` a classic script. */
const ran = (short: string, document = "page", times = 1): ExecutedScript => ({
  ...{ address: at(short.slice(1)), module: short.startsWith("m"), document, times },
  ...{ frame: document === "page" ? null : `${ORIGIN}/frame`, line: 0, column: 0, text: "1" },
})
const asked = (
  way: string,
  document = "page",
  more: Partial<RequestedScript> = {}
): RequestedScript => ({
  ...{ document, frame: document === "page" ? null : `${ORIGIN}/frame`, ahead: false },
  way: way.split(" ").map((part) => at(part === "-" ? "" : part)),
  ...{ failed: false, body: Buffer.from("1"), text: "1" },
  ...more,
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

  it("is the one of the body that ran, whatever came first", () => {
    const [a, b] = [{ text: "a" }, { text: "b" }]
    const of = (short: string, text: string) => ({ ...ran(short), text })
    for (const executed of [
      [of("c", "a"), of("c", "b")],
      [of("c", "b"), of("c", "a")],
    ]) {
      for (const [x, y] of [
        ["#x", "#y"],
        ["#y", "#x"],
      ] as const) {
        const pairs = Object.fromEntries(
          had(executed, [asked(x, "page", a), asked(y, "page", b)]).map((addresses, index) => [
            executed[index]?.text,
            addresses,
          ])
        )
        expect(pairs).toEqual({ a: [x], b: [y] })
      }
    }
    // Not the ones of a body that did not run as many times as it came.
    const two = [asked("#x", "page", a), asked("#y", "page", b)]
    expect(had([of("c", "a"), of("c", "a")], two)).toEqual([undefined, undefined])
    expect(had([of("c", "a")], two)).toEqual([undefined])
    const unknown = { body: undefined, text: undefined }
    expect(had([of("c", "a")], [asked("#x", "page", unknown)])).toEqual([undefined])
    // Tags with bodies of their own are told by their requests, and not by their number.
    const tags = [tag("c#x"), tag("c#y")]
    expect(had([of("c", "a"), of("c", "b")], two, tags)).toEqual([["#x"], ["#y"]])
    expect(had([of("c", "a"), of("c", "b")], [asked("#x", "page", a)], tags)).toEqual([
      undefined,
      undefined,
    ])
    // A module that got another body from there is not that one.
    expect(had([of("m#x", "b")], [asked("#x", "page", a)])).toEqual([undefined])
  })

  it("is of no request that failed or that only had the file ready", () => {
    for (const more of [{ failed: true }, { ahead: true }]) {
      expect(had([ran("c")], [asked("#x", "page", more)])).toEqual([undefined])
      expect(had([ran("c")], [asked("#x", "page", more), asked("#y")])).toEqual([["#y"]])
      expect(had([ran("c")], [asked("#x", "page", more)], [tag("c#x")])).toEqual([["#x"]])
    }
    // The number is right, and what was asked for says that it was another one.
    expect(had([ran("c")], [asked("#y")], [tag("c#x")])).toEqual([["#y"]])
    // The request of a module that ran is only its own.
    expect(had([ran("c"), ran("m#x")], [asked("#x"), asked("#x")], [])).toEqual([["#x"], ["#x"]])
    expect(had([ran("c"), ran("m#x")], [asked("#x"), asked("/b.js #x")], [])).toEqual([
      undefined,
      ["#x"],
    ])
  })

  it("is told by the tags of the page when they are all that ran", () => {
    const tags = [tag("c"), tag("c#x")]
    expect(had([ran("c"), ran("c")], [asked("-")], tags)).toEqual([[""], ["#x"]])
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
    // Each tag of a classic script needs its own address, as many times as it is there.
    expect(unproven(["c#x"], [], [])).toEqual(["#x"])
    expect(unproven(["c#x"], [ran("c")], [asked("#x")])).toEqual([])
    expect(unproven(["c#x"], [ran("c")], [asked("#y")])).toEqual(["#x"])
    expect(
      unproven(["c#x"], [ran("c")], [asked("#x", "page", { failed: true }), asked("#y")])
    ).toEqual(["#x"])
    expect(unproven(["c", "c"], [ran("c")], [asked("-")])).toEqual([""])
    expect(unproven(["c"], [ran("c", "frame")], [asked("-", "frame")])).toEqual([""])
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

describe("way to a file that moved", () => {
  const LAST = `${ORIGIN}/b.js`
  const received = (text: string): ReceivedScript => ({
    ...{
      url: LAST,
      addresses: [FILE, LAST],
      text,
      body: Buffer.from(text),
      kept: false,
      inPage: true,
    },
  })
  const origins = (
    requested: readonly RequestedScript[],
    executed: readonly ExecutedScript[] = [{ ...ran("m"), address: `${LAST}#z` }],
    bodies: readonly string[] = ["1"]
  ) => {
    const { page, frames, untraced } = originsOf({
      executed: executed.map((script) => ({
        ...script,
        ...{ place: undefined, had: Array<string>(script.times).fill(script.address) },
      })),
      requested,
      received: bodies.map(received),
      asked: () => true,
      written: [],
    })
    const waysOf = ({ moved }: typeof page) =>
      moved.map(({ way, file }) => [way.map((one) => one.replace(ORIGIN, "")).join(" "), file.text])
    return { page: waysOf(page), frames: frames.map(waysOf), untraced }
  }

  it("has every address, by its document and with its own body, once for each request", () => {
    const [x, y] = [asked("#x /b.js#z"), asked("#y /b.js#z")]
    // The run may be of any of the two starts, and all of them are told.
    expect(origins([x, y, y])).toEqual({
      page: [
        ["/a.js#x /b.js#z", "1"],
        ["/a.js#y /b.js#z", "1"],
        ["/a.js#y /b.js#z", "1"],
      ],
      ...{ frames: [], untraced: 1 },
    })
    expect(origins([y, y])).toMatchObject({ page: { length: 2 }, untraced: 0 })
    const two = { body: Buffer.from("2"), text: "2" }
    expect(origins([x, asked("#y /b.js#z", "page", two)], undefined, ["1", "2"]).page).toEqual([
      ["/a.js#x /b.js#z", "1"],
      ["/a.js#y /b.js#z", "2"],
    ])
    expect(origins([x, asked("#y /b.js", "frame")]).frames).toEqual([[["/a.js#y /b.js", "1"]]])
    // Without a move there is no way to tell.
    expect(origins([x, asked("#q")]).page).toHaveLength(1)
  })

  it("refuses one that is lost, or a run without any", () => {
    expect(origins([]).untraced).toBe(1)
    expect(origins([asked("#x /b.js#z", "page", { failed: true })]).untraced).toBe(1)
    // The way of another document is not its own.
    expect(origins([asked("#x /b.js#z", "frame")]).untraced).toBe(1)
    const lost = { body: Buffer.from("3"), text: "3" }
    expect(origins([asked("#x /b.js#z"), asked("#y /b.js#z", "page", lost)]).untraced).toBe(1)
    // One whose body is not known is of the only one that came that way.
    const unknown = { body: undefined, text: undefined }
    expect(origins([asked("#x /b.js#z", "page", unknown)]).untraced).toBe(0)
    expect(
      origins([asked("#x /b.js#z"), asked("#y /b.js#z", "page", unknown)], undefined, ["1", "2"])
        .untraced
    ).toBe(1)
  })

  it("is a single one for each run, or as many as the runs", () => {
    const module = (part: string, document = "page") => ({
      ...{ ...ran("m", document), address: `${LAST}${part}` },
    })
    const classic = (times: number, part = "") => ran(`c${part}`, "page", times)
    const [x, y] = [asked("#x /b.js#z"), asked("#y /b.js#z")]
    const [one, two] = [asked("- /b.js#1"), asked("- /b.js#2")]
    const ahead = (way: string) => asked(way, "page", { ahead: true })
    for (const [name, requested, executed, untraced] of [
      ["one way", [x], [module("#z")], 0],
      ["one way twice", [x, x], [module("#z")], 0],
      ["two starts", [x, y], [module("#z")], 1],
      // The one that was only made ready may be the one that ran.
      ["two starts, one ahead", [x, ahead("#y /b.js#z")], [module("#z")], 1],
      ["two ends", [x, asked("#y /b.js#w")], [module("#z"), module("#w")], 0],
      [
        "two starts, that failed",
        [x, asked("#y /b.js#z", "page", { failed: true })],
        [module("#z")],
        0,
      ],
      [
        "two starts, each in its document",
        [x, asked("#y /b.js#z", "frame")],
        [module("#z"), module("#z", "frame")],
        0,
      ],
      ["a classic run for each way", [one, two], [classic(2)], 0],
      ["a classic run for two ways", [one, two], [classic(1)], 1],
      ["three classic runs for two ways", [one, two], [classic(3)], 1],
      ["two classic runs, one ahead", [one, ahead("- /b.js#2")], [classic(2)], 1],
      ["more classic runs than requests", [one], [classic(3)], 0],
      // The browser had it by then, and asked for nothing.
      ["another start of the single way", [x], [classic(1, "#x"), classic(1, "#y")], 0],
      ["another start of two ways", [x, asked("#w /b.js#z")], [classic(1, "#y")], 1],
      // A classic script is where its way began, and a module where it ended.
      ["a classic script at the end", [x], [{ ...module("#z"), module: false }], 1],
      ["a module at the start", [x], [ran("m#x")], 1],
    ] as const) {
      expect(origins(requested, executed).untraced, name).toBe(untraced)
    }
  })
})

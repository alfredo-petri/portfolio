import { describe, expect, it } from "vitest"

import { moduleTextOf, originsOf, surelyHad, textOf, unprovenOf } from "./script-origins.ts"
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

describe("code of a body", () => {
  it("is read by its mark or by its answer in a classic script, and always in UTF-8 in a module", () => {
    const code = '"é"'
    const plain = Buffer.from(code)
    const marked = Buffer.from(`\uFEFF${code}`)
    const wide = (mark: number[], body: Buffer) => Buffer.concat([Buffer.from(mark), body])
    const little = Buffer.from(code, "utf16le")
    const latin = "text/javascript; charset=windows-1252"
    for (const [name, type, body, classic] of [
      ["no charset", "text/javascript", plain, code],
      ["UTF-8", "text/javascript; charset=utf-8", plain, code],
      ["another charset", latin, plain, '"Ã©"'],
      ["another charset in quotes", 'text/javascript;Charset="windows-1252"', plain, '"Ã©"'],
      ["no known charset", "text/javascript; charset=nope", plain, code],
      ["no answer", undefined, plain, code],
      // What the file itself says is above what its answer does.
      ["a mark and another charset", latin, marked, code],
      ["the mark of UTF-16", latin, wide([0xff, 0xfe], little), code],
      ["the other mark of UTF-16", latin, wide([0xfe, 0xff], Buffer.from(little).swap16()), code],
    ] as const) {
      expect(textOf(type, body), name).toBe(classic)
    }
    expect([plain, marked].map(moduleTextOf)).toEqual([code, code])
    // The browser does not read a module in any other way, so that is not its code.
    expect(moduleTextOf(wide([0xff, 0xfe], little))).not.toBe(code)
  })
})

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
    // Two modules of the same code share its address, and the charset of an answer says nothing of them.
    const accent = { body: Buffer.from("é"), text: "Ã©" }
    expect(had([of("m#x", "é")], [asked("#x", "page", accent)])).toEqual([["#x"]])
    expect(had([of("m#x", "Ã©")], [asked("#x", "page", accent)])).toEqual([undefined])
    expect(had([of("c", "Ã©")], [asked("#x", "page", accent)])).toEqual([["#x"]])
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
    bodies: readonly string[] = ["1"],
    declared: readonly DeclaredScript[] = []
  ) => {
    const { page, frames, untraced } = originsOf({
      declared,
      executed: executed.map((script) => ({
        ...script,
        ...{ place: undefined, had: Array<string>(script.times).fill(script.address) },
      })),
      requested,
      received: bodies.map(received),
      asked: () => true,
      written: [],
    })
    const waysOf = ({ asked: all }: typeof page) =>
      all.map(({ way, file }) => [way.map((one) => one.replace(ORIGIN, "")).join(" "), file.text])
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
    // One that nothing arrived for is said to be missing, and is of no file.
    expect(origins([x, asked("#q")]).page).toHaveLength(1)
  })

  it("refuses one that is lost, or a run without any", () => {
    // Nobody asked for what arrived either.
    expect(origins([]).untraced).toBe(2)
    expect(origins([asked("#x /b.js#z", "page", { failed: true })]).untraced).toBe(2)
    // The way of another document is not its own.
    expect(origins([asked("#x /b.js#z", "frame")]).untraced).toBe(1)
    const lost = { body: Buffer.from("3"), text: "3" }
    expect(origins([asked("#x /b.js#z"), asked("#y /b.js#z", "page", lost)]).untraced).toBe(1)
    // One whose body is not known is of the only one that came that way. With two, one of them has no request.
    const unknown = { body: undefined, text: undefined }
    expect(origins([asked("#x /b.js#z", "page", unknown)]).untraced).toBe(0)
    expect(
      origins([asked("#x /b.js#z"), asked("#y /b.js#z", "page", unknown)], undefined, ["1", "2"])
        .untraced
    ).toBe(2)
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
      ["another start that nothing says", [x], [classic(1, "#x"), classic(1, "#y")], 1],
      // A classic script is where its way began, and a module where it ended.
      ["a classic script at the end", [x], [{ ...module("#z"), module: false }], 1],
      ["a module at the start", [x], [ran("m#x")], 1],
    ] as const) {
      expect(origins(requested, executed).untraced, name).toBe(untraced)
    }
    // The tags of the page say it.
    const tags = ["#x", "#y"].map((part) => ({ address: FILE + part, module: false }))
    const runs = [classic(1, "#x"), classic(1, "#y")]
    expect(origins([x], runs, ["1"], tags).untraced).toBe(0)
    expect(origins([x, asked("#w /b.js#z")], runs, ["1"], tags).untraced).toBe(1)
  })
})

describe("ways that may explain a run", () => {
  const END = "/end.js"
  /** Written short: `/a.js /end.js` is a way, with `>` before it if it was only made ready. */
  const request = (short: string, document = "page", more: Partial<RequestedScript> = {}) => ({
    ...asked(short.replace(">", ""), document, { ahead: short.startsWith(">") }),
    ...more,
  })
  const arrival = (short: string, text = "1", kept = false): ReceivedScript => ({
    ...{ url: at(short.split(" ").at(-1) ?? ""), addresses: short.split(" ").map(at) },
    ...{ text, body: Buffer.from(text), kept, inPage: true },
  })
  const module = (address: string, document = "page") => ({
    ...{ ...ran("m", document), address: at(address) },
  })
  const classic = (address: string, times = 1, document = "page") => ({
    ...{ ...ran("c", document, times), address: at(address) },
  })
  const tracedOf = (
    arrived: readonly ReceivedScript[],
    requested: readonly RequestedScript[],
    executed: readonly ExecutedScript[]
  ) =>
    originsOf({
      declared: [],
      executed: executed.map((script) => ({
        ...script,
        ...{ place: undefined, had: Array<string>(script.times).fill(script.address) },
      })),
      requested,
      received: arrived,
      asked: () => true,
      written: [],
    })
  const origins = (...values: Parameters<typeof tracedOf>) => {
    const { page, frames, untraced } = tracedOf(...values)
    const shortOf = (addresses: readonly string[]) =>
      addresses.map((one) => one.replace(ORIGIN, "")).join(" ")
    return {
      untraced,
      ran: [page, ...frames].map(({ files }) =>
        [...files].flatMap(([{ addresses }, runs]) =>
          [...runs.values()].map((run) => `${shortOf(addresses)}: ${run.classic} ${run.module}`)
        )
      ),
    }
  }
  const [a, b] = [`/a.js ${END}`, `/b.js ${END}`]
  /** The same code for the browser, which does not run the mark that starts one of them. */
  const marked = { body: Buffer.from("\uFEFF1"), text: "1" }

  it("are all the files that the browser reads as the code that ran, whatever their bytes are", () => {
    const two = [arrival(a), { ...arrival(b), ...marked }]
    // Only made ready, one of them may still be what ran, and no order says it.
    for (const requested of [
      [request(a), request(`>${b}`, "page", marked)],
      [request(`>${b}`, "page", marked), request(a)],
      [request(`>${a}`), request(b, "page", marked)],
    ]) {
      expect(origins(two, requested, [module(END)])).toEqual({ untraced: 1, ran: [[]] })
      expect(origins(two.toReversed(), requested, [module(END)]).untraced).toBe(1)
    }
    // In documents of their own, each has its request.
    expect(
      origins(
        two,
        [request(a, "one"), request(b, "two", marked)],
        [module(END, "one"), module(END, "two")]
      )
    ).toEqual({ untraced: 0, ran: [[], [`${a}: 0 1`], [`${b}: 0 1`]] })
    // Another code leaves no doubt.
    const other = { body: Buffer.from("2"), text: "2" }
    expect(
      origins(
        [arrival(a), { ...arrival(b), ...other }],
        [request(a), request(`>${b}`, "page", other)],
        [module(END)]
      )
    ).toEqual({ untraced: 0, ran: [[`${a}: 0 1`]] })
  })

  it("are of the text that each answer gave to the same bytes", () => {
    // The bytes of one letter in UTF-8, which are two in another encoding.
    const body = Buffer.from('"é"')
    const [utf, latin] = [
      { body, text: '"é"' },
      { body, text: '"Ã©"' },
    ]
    const received = [
      { ...arrival(END), ...utf },
      { ...arrival(END), ...latin },
    ]
    const asking = [request(END, "one", utf), request(END, "two", latin)]
    // Only a classic script obeys the charset of its answer.
    const runs = [
      { ...classic(END, 1, "one"), text: utf.text },
      { ...classic(END, 1, "two"), text: latin.text },
    ]
    for (const [arrived, executed] of [
      [received, runs],
      [received.toReversed(), runs.toReversed()],
    ] as const) {
      const { files, frames, untraced } = tracedOf(arrived, asking, executed)
      expect(untraced).toBe(0)
      expect(files.map((file) => [file.text, file.received])).toEqual(
        arrived.map(({ text }) => [text, 1])
      )
      for (const { files: ran } of frames) {
        for (const [file, byAddress] of ran) {
          // The text of the run itself, which is also the one of its file.
          expect([...byAddress.values()].map(({ text }) => text)).toEqual([file.text])
        }
      }
      // Each document has its own, in whatever order they came and ran.
      expect(frames.flatMap(({ files: ran }) => [...ran.keys()].map(({ text }) => text))).toEqual([
        utf.text,
        latin.text,
      ])
    }
    // One that never came as it ran is of nobody, and what the browser had came as it had it.
    expect(tracedOf(received.slice(0, 1), asking.slice(0, 1), runs.slice(1)).untraced).toBe(1)
    expect(
      tracedOf(
        [
          { ...arrival(END), ...utf },
          { ...arrival(a), ...latin, kept: true },
        ],
        [],
        []
      ).untraced
    ).toBe(2)
  })

  it("are all the ones that a module reads alike, whatever each answer says of the same bytes", () => {
    const body = Buffer.from('"é"')
    const [utf, latin] = [
      { body, text: '"é"' },
      { body, text: '"Ã©"' },
    ]
    const marked = { body: Buffer.from('\uFEFF"é"'), text: '"é"' }
    const told = { ...module(END), text: '"é"' }
    for (const [name, first, second] of [
      ["the first one says another charset", latin, utf],
      ["the second one does", utf, latin],
      ["both do", latin, latin],
      ["another charset and a mark", latin, marked],
    ] as const) {
      const arrived = [
        { ...arrival(a), ...first },
        { ...arrival(b), ...second },
      ]
      // Also when the browser does not say that one of them was only made ready.
      for (const ready of [a, `>${a}`]) {
        const asking = [request(ready, "page", first), request(b, "page", second)]
        for (const requested of [asking, asking.toReversed()]) {
          expect(origins(arrived, requested, [told]), name).toEqual({ untraced: 1, ran: [[]] })
        }
      }
      // Each in its document, the module is of the only one that it could be.
      const apart = [request(a, "one", first), request(b, "two", second)]
      const runs = ["one", "two"].map((document) => ({ ...told, document, frame: `${ORIGIN}/f` }))
      expect(origins(arrived, apart, runs), name).toEqual({
        ...{ untraced: 0, ran: [[], [`${a}: 0 1`], [`${b}: 0 1`]] },
      })
    }
    // Code that is really another one is told apart, and what the header says is never what a module ran.
    const other = { body: Buffer.from('"ê"'), text: '"Ãª"' }
    const both = [
      { ...arrival(a), ...latin },
      { ...arrival(b), ...other },
    ]
    const asked = [request(a, "page", latin), request(b, "page", other)]
    expect(origins(both, asked, [{ ...told, text: '"ê"' }])).toEqual({
      ...{ untraced: 0, ran: [[`${b}: 0 1`]] },
    })
    expect(origins(both, asked, [{ ...told, text: latin.text }]).untraced).toBe(1)
  })

  it("keep apart what each mode read in the same file, at the same address", () => {
    const latin = { body: Buffer.from('"é"'), text: '"Ã©"' }
    const [asModule, asClassic] = [
      { ...module(END), text: '"é"' },
      { ...classic(END), text: latin.text },
    ]
    const arrived = [{ ...arrival(END), ...latin }]
    const twice = [request(END, "page", latin), request(END, "page", latin)]
    for (const executed of [
      [asModule, asClassic],
      [asClassic, asModule],
    ]) {
      const { page, untraced } = tracedOf(arrived, twice, executed)
      expect(untraced).toBe(0)
      const runs = [...page.files.values()].flatMap((byCode) => [...byCode.values()])
      expect(
        runs.map(({ text, classic: one, module: two }) => [text, one, two]).toSorted()
      ).toEqual(
        [
          ['"é"', 0, 1],
          ['"Ã©"', 1, 0],
        ].toSorted()
      )
    }
    // What one of them read is not what the other one ran.
    expect(tracedOf(arrived, twice, [{ ...asModule, text: latin.text }]).untraced).toBe(1)
    expect(tracedOf(arrived, twice, [{ ...asClassic, text: '"é"' }]).untraced).toBe(1)
    // The classic run may have used any of the two requests, by the code that it read there.
    const utf = { body: latin.body, text: '"é"' }
    const ways = [
      { ...arrival("/a.js /c.js"), ...latin },
      { ...arrival("/a.js /d.js"), ...utf },
    ]
    const asked = [request("/a.js /c.js", "page", latin), request("/a.js /d.js", "frame", utf)]
    const runs = [
      { ...module("/c.js"), text: '"é"' },
      { ...classic("/a.js"), text: latin.text },
    ]
    expect(tracedOf(ways, asked, runs).untraced).toBe(0)
    const more = [...ways, { ...arrival("/b.js /c.js"), ...latin }]
    const others = [...asked, request("/b.js /c.js", "frame", latin)]
    expect(tracedOf(more, others, runs).untraced).toBe(1)
  })

  it("are only the ones of its document, when they leave no doubt", () => {
    expect(
      origins(
        [arrival(a), arrival(b)],
        [request(a, "one"), request(b, "two")],
        [module(END, "one"), module(END, "two")]
      )
    ).toEqual({ untraced: 0, ran: [[], [`${a}: 0 1`], [`${b}: 0 1`]] })
    expect(
      origins(
        [arrival(END), arrival(a)],
        [request(END), request(a, "frame")],
        [module(END), module(END, "frame")]
      )
    ).toEqual({ untraced: 0, ran: [[`${END}: 0 1`], [`${a}: 0 1`]] })
    // A classic script is told by its start, so another one that ends there is not it.
    expect(
      origins(
        [arrival(END), arrival(a)],
        [request(END), request(a)],
        [classic(END), classic("/a.js")]
      )
    ).toEqual({ untraced: 0, ran: [[`${END}: 1 0`, `${a}: 1 0`]] })
    const [c, d] = ["/a.js /c.js", "/a.js /d.js"]
    expect(
      origins(
        [arrival(c), arrival(d)],
        [request(c, "one"), request(c, "one"), request(d, "two")],
        [classic("/a.js", 2, "one"), classic("/a.js", 1, "two")]
      )
    ).toEqual({ untraced: 0, ran: [[], [`${c}: 2 0`], [`${d}: 1 0`]] })
    // The browser had it by then, and nothing else could be it.
    expect(origins([arrival(END)], [request(END)], [module(END), module(END, "frame")])).toEqual({
      ...{ untraced: 0, ran: [[`${END}: 0 1`], [`${END}: 0 1`]] },
    })
  })

  it("are not told apart by order, by what is not seen or by what was only made ready", () => {
    const [one, two] = [`/a.js /m.js ${END}`, `/a.js /n.js ${END}`]
    const unknown = { body: undefined, text: undefined }
    const both = [arrival(a), arrival(b)]
    for (const [name, arrived, requested, executed, untraced] of [
      ["two ways", both, [request(a), request(b)], [module(END)], 1],
      ["two ways, the other way round", both, [request(b), request(a)], [module(END)], 1],
      [
        "straight and by a way",
        [arrival(a), arrival(END)],
        [request(a), request(END)],
        [module(END)],
        1,
      ],
      [
        "another step",
        [arrival(one), arrival(two)],
        [request(one), request(two)],
        [module(END)],
        1,
      ],
      [
        "another step of a classic script",
        [arrival(one), arrival(two)],
        [request(one), request(two)],
        [classic("/a.js")],
        1,
      ],
      ["one only made ready", both, [request(a), request(`>${b}`)], [module(END)], 1],
      // It may have run the one that the browser had, which it did not ask for.
      ["only made ready", both, [request(`>${a}`), request(b, "frame")], [module(END)], 1],
      ["not asked for", both, [request(a, "one"), request(b, "two")], [module(END)], 1],
      ["asked for twice", both, [request(a), request(a), request(b, "frame")], [module(END)], 1],
      [
        "ran more than it was asked for",
        [arrival("/a.js /c.js"), arrival("/a.js /d.js")],
        [request("/a.js /c.js"), request("/a.js /d.js", "frame")],
        [classic("/a.js", 2)],
        1,
      ],
      [
        "ran for two ends",
        [arrival("/a.js /c.js"), arrival("/a.js /d.js")],
        [request("/a.js /c.js"), request("/a.js /d.js")],
        [classic("/a.js", 2)],
        1,
      ],
      // A document has a single module for each address.
      ["a module twice", [arrival(a)], [request(a)], [module(END), module(END)], 1],
      // The only request may be of any of the two.
      [
        "a module and a classic script",
        both,
        [request(a), request(b, "frame")],
        [module(END), classic("/a.js")],
        1,
      ],
      [
        "failed",
        both,
        [request(a, "page", { failed: true }), request(b, "frame")],
        [module(END)],
        2,
      ],
      [
        "another body",
        [arrival(a), arrival(b, "2")],
        [request(a), request(b, "page", { body: Buffer.from("2"), text: "2" })],
        [module(END)],
        0,
      ],
      // Something arrived, and nobody asked for it.
      ["nobody", [arrival(END)], [], [], 1],
      ["fewer than arrived", [arrival(END), arrival(END)], [request(END)], [module(END)], 1],
      [
        "kept, asked once",
        [arrival(END), arrival(END, "1", true)],
        [request(END)],
        [module(END)],
        0,
      ],
      // Which of the two bodies it was is not known.
      [
        "a body that is not known",
        [arrival(END), arrival(END, "2")],
        [
          request(END),
          request(END, "page", { body: Buffer.from("2"), text: "2" }),
          request(END, "page", unknown),
        ],
        [module(END)],
        1,
      ],
    ] as const) {
      expect(origins(arrived, requested, executed).untraced, name).toBe(untraced)
    }
  })
})

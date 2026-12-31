import { EventEmitter } from "node:events"

import type { BrowserContext, Request, Response } from "@playwright/test"
import { describe, expect, it } from "vitest"

import { deadlineIn, untilAborted } from "./deadline.ts"
import {
  offsetOf,
  originsOf,
  parsedText,
  type PlacedScript,
  runsIn,
  runsOf,
} from "./script-origins.ts"
import type { RequestedScript } from "./watch-execution.ts"
import { missingOf, type ReceivedScript, watchScripts, type WayOfScript } from "./watch-scripts.ts"

const NEVER = new Promise<never>(() => {})
const ORIGIN = "http://127.0.0.1:1"

/** The page asked once for each of these, as the browser tells it. */
const requestsOf = (received: readonly ReceivedScript[]): RequestedScript[] =>
  received.map(({ addresses: way, body, text }) => ({
    ...{ document: "page", frame: null, way, ahead: false, failed: false, body, text },
  }))

/** A context that says what a test wants, also what no current browser does. */
const contextOf = () => {
  const events = new EventEmitter()
  const frames = new Set<Request>()
  const scripts = watchScripts(
    events as unknown as Pick<BrowserContext, "on">,
    (request) => !frames.has(request)
  )
  const ask = (path: string, from?: Request, address = ORIGIN + path) => {
    let next: Request | null = null
    const request = {
      url: () => address,
      resourceType: () => "script",
      redirectedFrom: () => from ?? null,
      redirectedTo: () => next,
      sendTo: (value: Request) => (next = value),
    } as unknown as Request
    if (from) (from as unknown as { sendTo: (value: Request) => void }).sendTo(request)
    events.emit("request", request)
    return request
  }
  const bodies = new Map<string, { body: Promise<Buffer>; kept: boolean }[]>()
  const wayOf = (request: Request): string[] => {
    const before = request.redirectedFrom()
    return [...(before ? wayOf(before) : []), request.url()]
  }
  const keyOf = (way: readonly string[], inPage: boolean) => [inPage, ...way].join(" ")
  const answer = (
    request: Request,
    body: Promise<Buffer>,
    status = 200,
    type = "text/javascript",
    kept = false
  ) => {
    const key = keyOf(wayOf(request), !frames.has(request))
    bodies.set(key, [...(bodies.get(key) ?? []), { body, kept }])
    events.emit("response", {
      request: () => request,
      ok: () => status === 200,
      status: () => status,
      headers: () => ({ "content-type": type }),
    } as unknown as Response)
  }
  /** As the debugger of the browser, which loses a body or never has all of it. */
  const read = async ({ way, inPage }: WayOfScript, turn: number) => {
    const found = bodies.get(keyOf(way, inPage))?.[turn]
    const body = await found?.body.catch(() => undefined)
    return found && body ? { body, kept: found.kept } : undefined
  }
  const end = (request: Request) => events.emit("requestfinished", request)
  return { scripts, frames, ask, answer, end, read }
}

describe("limit of a measurement", () => {
  it("is one for all the waits, and leaves none open", async () => {
    const started = Date.now()
    const deadline = deadlineIn(100)
    expect(await deadline.within(Promise.resolve(1))).toBe(1)
    await expect(deadline.within(Promise.reject(new Error("refused")))).rejects.toThrow("refused")
    expect(await Promise.all([deadline.within(NEVER), deadline.within(NEVER)])).toEqual([
      undefined,
      undefined,
    ])
    expect(await deadline.within(NEVER)).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect([deadline.expired(), deadline.left()]).toEqual([true, 1])
  })

  it("lets go of what still waits when the measurement ends before it", async () => {
    const deadline = deadlineIn(60_000)
    const waiting = deadline.within(NEVER)
    deadline.stop()
    expect(await waiting).toBeUndefined()
    expect(deadline.expired()).toBe(true)
  })
})

describe("interruption of a measurement", () => {
  it("ends what is waiting, and leaves alone what ended before it", async () => {
    const control = new AbortController()
    expect(await untilAborted(control.signal, Promise.resolve(1))).toBe(1)
    await expect(untilAborted(control.signal, Promise.reject(new Error("x")))).rejects.toThrow("x")
    const waiting = untilAborted(control.signal, NEVER)
    control.abort("SIGTERM")
    await expect(waiting).rejects.toThrow("the measurement was interrupted")
    await expect(untilAborted(control.signal, NEVER)).rejects.toThrow("interrupted")
    expect(await untilAborted(undefined, Promise.resolve(2))).toBe(2)
  })
})

describe("scripts that the page added", () => {
  const PAGE = `${ORIGIN}/`
  const FILE = `${ORIGIN}/a.js`
  const ran = (address: string, text: string | undefined, more: Partial<PlacedScript> = {}) => ({
    ...{ address, text, frame: null, module: false, line: 0, column: 0, place: undefined },
    ...{ times: 1, document: "page" },
    ...more,
    had: Array.from({ length: more.times ?? 1 }, () => address),
  })
  const file = (text: string, more: Partial<ReceivedScript> = {}): ReceivedScript => ({
    ...{ url: FILE, addresses: [FILE], text, body: Buffer.from(text), kept: false, inPage: true },
    ...more,
  })
  /** The scripts of the document are given by their text, at the even places from 2. */
  const run = (
    executed: PlacedScript[],
    written: string[] = [],
    received: ReceivedScript[] = [file("2")]
  ) => {
    const at = (index: number) => 2 + index * 2
    const { files, page, frames, untraced, runsAt } = originsOf({
      declared: [],
      executed,
      requested: requestsOf(received),
      received,
      asked: (address) => received.some(({ addresses }) => addresses.includes(address)),
      written: written.map((text, index) => ({ position: at(index), text })),
    })
    return {
      added: [page, ...frames].flatMap(({ added }) => added).map(({ text }) => text),
      runs: written.map((_, index) => runsAt(at(index))),
      files: files.map((entry) => [entry.received, runsIn(page, entry).classic]),
      untraced,
    }
  }

  it("are the ones that are neither a file nor written in the document", () => {
    expect(
      run([ran(PAGE, "1", { place: 2 }), ran(FILE, "2"), ran(PAGE, "3", { place: 4 })], ["1", "3"])
    ).toEqual({ added: [], runs: [1, 1], files: [[1, 1]], untraced: 0 })
    expect(run([ran(PAGE, "1", { place: 2 }), ran("", "added")], ["1"]).added).toEqual(["added"])
    // The address of the document may change before the next one, and its place does not.
    expect(run([ran(`${ORIGIN}/other`, "1", { place: 2 })], ["1"]).runs).toEqual([1])
    expect(run([ran("data:text/javascript,4", "4")], ["4"]).added).toEqual(["4"])
    // The script of a frame, even with the text and the place of one of the page.
    expect(
      run(
        [ran(`${ORIGIN}/frame`, "1", { frame: `${ORIGIN}/frame`, document: "2", place: 2 })],
        ["1"]
      )
    ).toMatchObject({
      added: ["1"],
      runs: [0],
      untraced: 0,
    })
  })

  it("include a copy of one that is written, once for each time that it ran", () => {
    expect(run([ran("", "1"), ran(PAGE, "1", { place: 2 }), ran("", "1")], ["1"])).toMatchObject({
      added: ["1", "1"],
      runs: [1],
      untraced: 0,
    })
    // The written one did not run, and does not hide the copy that did.
    expect(run([ran("", "1")], ["1"])).toMatchObject({ added: ["1"], runs: [0], untraced: 0 })
    expect(run([ran("", undefined)], ["1"])).toMatchObject({ added: [], untraced: 1 })
  })

  it("are not the other times that a file ran, by any address that led to it", () => {
    const moved = `${ORIGIN}/moved.js`
    const received = [file("2", { addresses: [moved, FILE] })]
    // The browser names a classic script by where its way began, and a module by where it ended.
    const executed = [ran(moved, "2", { times: 2 }), ran(FILE, "2", { module: true })]
    expect(run(executed, ["2"], received)).toEqual({
      ...{ added: [], runs: [0], files: [[1, 2]], untraced: 0 },
    })
    for (const other of [ran(FILE, "2"), ran(moved, "2", { module: true })]) {
      expect(run([other], ["2"], received)).toMatchObject({ files: [[1, 0]], untraced: 1 })
    }
  })
})

describe("origin of a script", () => {
  const PAGE = `${ORIGIN}/`
  const FILE = `${ORIGIN}/a.js`
  const script = {
    ...{ frame: null, module: false, line: 0, column: 0, place: undefined },
    ...{ times: 1, document: "page", had: [FILE] },
  }
  const body = (text: string, kept = false): ReceivedScript => ({
    ...{ url: FILE, addresses: [FILE], text, body: Buffer.from(text), kept, inPage: true },
  })
  const origins = (
    executed: Partial<PlacedScript>[],
    received: ReceivedScript[],
    written: { position: number; text: string }[] = []
  ) => {
    const { files, page, untraced, runsAt } = originsOf({
      declared: [],
      executed: executed.map((each) => ({ ...script, address: FILE, text: "", ...each })),
      requested: requestsOf(received),
      received,
      asked: (address) => address === FILE,
      written,
    })
    return {
      files: files.map((entry) => [entry.text, entry.received, runsIn(page, entry).classic]),
      runs: written.map(({ position }) => runsAt(position)),
      untraced,
    }
  }

  it("is the one of two equal scripts that is in its place", () => {
    const twins = [
      { position: 0, text: "x" },
      { position: 1, text: "x" },
    ]
    const at = (place: number | undefined, text = "x") => ({ address: PAGE, text, place })
    expect(origins([at(0)], [], twins)).toEqual({ files: [], runs: [1, 0], untraced: 0 })
    expect(origins([at(1)], [], twins)).toEqual({ files: [], runs: [0, 1], untraced: 0 })
    // Without a place, with another text there or twice in the same one, nobody guesses.
    for (const executed of [[at(undefined)], [at(-1)], [at(5)], [at(1, "y")]]) {
      expect(origins(executed, [], twins)).toEqual({ files: [], runs: [0, 0], untraced: 1 })
    }
    expect(origins([at(1), at(1)], [], twins)).toEqual({ files: [], runs: [0, 1], untraced: 1 })
  })

  it("is the body that ran, when an address had more than one", () => {
    const [one, two] = [{ text: "1" }, { text: "2" }]
    expect(origins([one, two], [body("1"), body("2")]).files).toEqual([
      ["1", 1, 1],
      ["2", 1, 1],
    ])
    // The same total, and not the same thing.
    expect(origins([one, one], [body("1"), body("2")]).files).toEqual([
      ["1", 1, 2],
      ["2", 1, 0],
    ])
    expect(origins([one, one], [body("1"), body("1")]).files).toEqual([["1", 2, 2]])
    expect(origins([one, one], [body("1"), body("1", true)]).files).toEqual([["1", 1, 2]])
    expect(origins([{ text: "3" }], [body("1")])).toMatchObject({ untraced: 1 })
  })

  it("tells the two ways of running a file apart, and one that only was read", () => {
    const { files, page, idle } = originsOf({
      declared: [],
      executed: [
        { ...script, address: FILE, text: "1" },
        { ...script, address: FILE, text: "1", module: true },
        { ...script, address: FILE, text: "1", times: 2, had: [FILE, FILE] },
        { ...script, address: FILE, text: "1", module: true, times: 0 },
        { ...script, address: "", text: "added", times: 0 },
      ],
      ...{ requested: requestsOf([body("1")]), received: [body("1")] },
      asked: (address) => address === FILE,
      written: [],
    })
    expect(files.map((entry) => [entry.received, runsIn(page, entry)])).toEqual([
      [1, { classic: 3, module: 1 }],
    ])
    expect(idle).toBe(2)
  })

  it("keeps apart each document that ran a file, and counts its bytes once", () => {
    const frame = `${ORIGIN}/frame`
    const { files, page, frames, untraced } = originsOf({
      declared: [],
      executed: [
        { ...script, address: FILE, text: "1" },
        // Two frames with the same address are two documents.
        { ...script, address: FILE, text: "1", frame, document: "2", times: 2, had: [FILE, FILE] },
        { ...script, address: FILE, text: "1", frame, document: "3", module: true },
        { ...script, address: "", text: "added", frame, document: "3", had: [""] },
        // The same file by another address is another module.
        { ...script, address: `${FILE}#x`, text: "1", module: true, had: [`${FILE}#x`] },
      ],
      requested: [
        ...requestsOf([body("1"), { ...body("1"), addresses: [`${FILE}#x`] }]),
        ...["2", "3"].flatMap((document) =>
          requestsOf([body("1", true)]).map((one) => ({ ...one, document, frame }))
        ),
      ],
      received: [body("1"), { ...body("1", true), inPage: false }],
      asked: (address) => address === FILE,
      written: [],
    })
    expect(untraced).toBe(0)
    expect(files.map(({ received: times, inPage }) => [times, inPage])).toEqual([[1, true]])
    const told = [page, ...frames].map(({ frame: at, files: ran, added }) => [
      at,
      [...ran.values()].flatMap((runs) => [...runs.values()]),
      added.map(({ text }) => text),
    ])
    expect(told).toEqual([
      [
        null,
        [
          { address: FILE, text: "1", classic: 1, module: 0 },
          { address: `${FILE}#x`, text: "1", classic: 0, module: 1 },
        ],
        [],
      ],
      [frame, [{ address: FILE, text: "1", classic: 2, module: 0 }], []],
      [frame, [{ address: FILE, text: "1", classic: 0, module: 1 }], ["added"]],
    ])
    const only = originsOf({
      declared: [],
      executed: [{ ...script, address: FILE, text: "1", frame, document: "2" }],
      requested: requestsOf([body("1")]).map((one) => ({ ...one, document: "2", frame })),
      received: [{ ...body("1"), inPage: false }],
      asked: (address) => address === FILE,
      written: [],
    })
    const [file] = only.files
    expect(file && [file.inPage, runsIn(only.page, file)]).toEqual([
      false,
      { classic: 0, module: 0 },
    ])
    // The page is there even so, and a run whose address is not sure is of nobody.
    expect(only.page.files.size).toBe(0)
    expect(origins([{ had: undefined }], [body("")])).toMatchObject({ untraced: 1 })
  })

  it("keeps apart the ways that led to a file, and does not guess between them", () => {
    const by = (path: string, kept = false): ReceivedScript => ({
      ...body("1", kept),
      addresses: [`${ORIGIN}/${path}`, FILE],
    })
    const run = (address: string, received: ReceivedScript[]) => {
      const { files, page, untraced } = originsOf({
        declared: [],
        executed: [{ ...script, address, text: "1" }],
        requested: requestsOf(received),
        received,
        asked: () => true,
        written: [],
      })
      return [files.map((entry) => [entry.received, runsIn(page, entry).classic]), untraced]
    }
    // The second one was in the browser already, by the first way.
    const two = [by("b.js"), by("c.js", true)]
    expect(run(`${ORIGIN}/c.js`, two)).toEqual([
      [
        [1, 0],
        [0, 1],
      ],
      0,
    ])
    expect(run(FILE, two)).toEqual([
      [
        [1, 0],
        [0, 0],
      ],
      1,
    ])
    expect(run(`${ORIGIN}/b.js`, [by("b.js"), by("b.js")])).toEqual([[[2, 1]], 0])
    // The browser names a classic script by where its way began.
    expect(run(FILE, [by("b.js"), by("b.js")])).toEqual([[[2, 0]], 1])
  })

  it("is not known when the browser had a body that never arrived", () => {
    expect(origins([], [body("1", true)])).toMatchObject({ untraced: 1 })
  })

  it("has its place counted as the parser of the browser does", () => {
    const html = parsedText("\uFEFF<p>😀\r\n\r<b>\n")
    expect(html).toBe("<p>😀\n\n<b>\n")
    expect([offsetOf(html, 0, 3), offsetOf(html, 0, 5)]).toEqual([3, 5])
    expect(offsetOf(html, 2, 3)).toBe(html.indexOf("<b>") + 3)
    expect([offsetOf(html, 9, 0), offsetOf(html, 2, 99)]).toEqual([undefined, undefined])
  })
})

describe("scripts that the page asked for", () => {
  it("do not hold the measurement when the headers arrive and the body never ends", async () => {
    const { scripts, ask, answer, end, read } = contextOf()
    const [whole, endless, silent] = [ask("/whole.js"), ask("/endless.js"), ask("/silent.js")]
    answer(whole, Promise.resolve(Buffer.from("1")))
    end(whole)
    answer(endless, NEVER)
    void silent
    const started = Date.now()
    const deadline = deadlineIn(100)
    await scripts.settled(deadline)
    const { received, unfinished } = await scripts.collected(deadline, read)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(received.map(({ url }) => url)).toEqual([`${ORIGIN}/whole.js`])
    expect(unfinished).toEqual([`${ORIGIN}/endless.js`, `${ORIGIN}/silent.js`])
  })

  it("wait for every other request of the page, which may ask for one", async () => {
    const events = new EventEmitter()
    let changes = 0
    const scripts = watchScripts(
      events as unknown as Pick<BrowserContext, "on">,
      () => true,
      () => (changes += 1)
    )
    const data = { url: () => `${ORIGIN}/data`, resourceType: () => "fetch" }
    events.emit("request", data)
    expect([scripts.asked(), changes]).toEqual([0, 1])
    const short = deadlineIn(50)
    expect(await scripts.settled(short)).toBe(false)
    const deadline = deadlineIn(60_000)
    const settled = scripts.settled(deadline)
    events.emit("requestfailed", data)
    expect([await settled, changes]).toEqual([true, 2])
    deadline.stop()
    // It is not a script, so nothing is missing.
    expect(await scripts.collected(deadline, () => Promise.resolve(undefined))).toEqual({
      received: [],
      unfinished: [],
      doubtful: 0,
    })
  })

  it("count as absent when they failed, are not JavaScript or lost their body", async () => {
    const { scripts, ask, answer, end, read } = contextOf()
    const cases: [string, Promise<Buffer>, number, string][] = [
      ["/gone.js", Promise.resolve(Buffer.from("")), 404, "text/javascript"],
      ["/page.js", Promise.resolve(Buffer.from("<html>")), 200, "text/html"],
      ["/cut.js", Promise.reject(new Error("closed")), 200, "text/javascript"],
    ]
    for (const [path, body, status, type] of cases) {
      const request = ask(path)
      answer(request, body, status, type)
      end(request)
    }
    const deadline = deadlineIn(60_000)
    const { received, unfinished } = await scripts.collected(deadline, read)
    deadline.stop()
    expect(received).toEqual([])
    expect(unfinished).toEqual(cases.map(([path]) => ORIGIN + path))
  })

  it("leaves the ones without a file to what the browser ran", async () => {
    const { scripts, ask } = contextOf()
    ask("/a.js")
    const { asked, has } = scripts
    expect([asked(), has(`${ORIGIN}/a.js#part`), has(`${ORIGIN}/b.js`)]).toEqual([1, true, false])
    ask("", undefined, "blob:http://127.0.0.1:1/x")
    expect([asked(), has("blob:http://127.0.0.1:1/x")]).toEqual([1, false])
  })

  it("are known by every address of a redirect, and import from the last one", async () => {
    const { scripts, ask, answer, end, read } = contextOf()
    const first = ask("/moved.js")
    const last = ask("/deep/target.js", first)
    end(first)
    answer(last, Promise.resolve(Buffer.from('import "./near.js"')))
    end(last)
    const deadline = deadlineIn(60_000)
    const { received, unfinished } = await scripts.collected(deadline, read)
    deadline.stop()
    expect(unfinished).toEqual([])
    const sources = received.map((script) => ({ ...script, runs: runsOf(true, 1) }))
    expect(missingOf([], [`${ORIGIN}/moved.js`], sources)).toEqual([`${ORIGIN}/deep/near.js`])
  })

  it("are proven each in its own way, in any order", () => {
    for (const address of ["data:text/javascript,1", `${ORIGIN}/a.js`]) {
      const classic = { address, module: false }
      const module = { address, module: true }
      const source = (runs: { classic: number; module: number }) => ({
        ...{ addresses: [address], url: address, text: "1", runs },
      })
      for (const declared of [
        [classic, module],
        [module, classic],
        [module, classic, module],
      ]) {
        expect(missingOf(declared, [], [source({ classic: 1, module: 1 })])).toEqual([])
        for (const runs of [
          { classic: 1, module: 0 },
          { classic: 2, module: 0 },
          { classic: 0, module: 1 },
          { classic: 0, module: 2 },
        ]) {
          expect(missingOf(declared, [], [source(runs)]), JSON.stringify(runs)).toEqual([address])
        }
      }
    }
  })

  it("take an answer without a body for the one that came before, and only for that", async () => {
    const { scripts, ask, answer, end, read } = contextOf()
    const reply = (path: string, status: number) => {
      const request = ask(path)
      answer(request, Promise.resolve(Buffer.from(status === 304 ? "" : "1")), status)
      end(request)
    }
    reply("/a.js", 200)
    reply("/a.js", 304)
    reply("/b.js", 304)
    const deadline = deadlineIn(60_000)
    const { received, unfinished } = await scripts.collected(deadline, read)
    deadline.stop()
    expect(received.map(({ url, text, kept }) => [url, text, kept])).toEqual([
      [`${ORIGIN}/a.js`, "1", false],
      [`${ORIGIN}/a.js`, "1", true],
    ])
    expect(unfinished).toEqual([`${ORIGIN}/b.js`])
  })

  it("do not say which one the browser had when more than one came before", async () => {
    const collect = async (
      replies: readonly (readonly [path: string, text: string, status?: number, type?: string])[]
    ) => {
      const { scripts, ask, answer, end, read } = contextOf()
      for (const [path, text, status = 200, type] of replies) {
        const request = ask(path)
        answer(request, Promise.resolve(Buffer.from(text)), status, type)
        end(request)
      }
      const deadline = deadlineIn(60_000)
      const { received, unfinished, doubtful } = await scripts.collected(deadline, read)
      deadline.stop()
      return { received: received.map(({ text, kept }) => [text, kept]), unfinished, doubtful }
    }
    const [one, again]: [string, boolean][] = [
      ["1", false],
      ["1", true],
    ]
    const known = { unfinished: [], doubtful: 0 }
    // The same one, however many times it came, and whatever another address has.
    expect(
      await collect([
        ["/a.js", "1"],
        ["/a.js", "1"],
        ["/b.js", "2"],
        ["/a.js", "", 304],
        ["/a.js", "", 304],
      ])
    ).toEqual({ ...known, received: [one, one, ["2", false], again, again] })
    // One that came later is not what the browser had.
    expect(
      await collect([
        ["/a.js", "1"],
        ["/a.js", "", 304],
        ["/a.js", "2"],
      ])
    ).toEqual({ ...known, received: [one, again, ["2", false]] })
    const doubt = { unfinished: [], doubtful: 1 }
    expect(
      await collect([
        ["/a.js", "1"],
        ["/a.js", "2"],
        ["/a.js", "", 304],
      ])
    ).toEqual({ ...doubt, received: [one, ["2", false]] })
    // Two with the same code, and the same bytes with two texts.
    expect(
      (
        await collect([
          ["/a.js", "1"],
          ["/a.js", "\uFEFF1"],
          ["/a.js", "", 304],
        ])
      ).doubtful
    ).toBe(1)
    expect(
      await collect([
        ["/a.js", "é"],
        ["/a.js", "é", 200, "text/javascript; charset=windows-1252"],
        ["/a.js", "", 304],
      ])
    ).toEqual({
      ...doubt,
      received: [
        ["é", false],
        ["Ã©", false],
      ],
    })
  })

  it("say whether the page itself asked for them, or only a frame", async () => {
    const { scripts, frames, ask, answer, end, read } = contextOf()
    for (const [path, inFrame, status] of [
      ["/a.js", true, 200],
      ["/a.js", false, 304],
      ["/b.js", true, 200],
    ] as const) {
      const request = ask(path)
      if (inFrame) frames.add(request)
      answer(request, Promise.resolve(Buffer.from("1")), status)
      end(request)
    }
    const deadline = deadlineIn(60_000)
    const { received } = await scripts.collected(deadline, read)
    deadline.stop()
    expect(received.map(({ url, kept, inPage }) => [url, kept, inPage])).toEqual([
      [`${ORIGIN}/a.js`, false, false],
      [`${ORIGIN}/a.js`, true, true],
      [`${ORIGIN}/b.js`, false, false],
    ])
  })

  it("say in their order whether the browser had already kept each body", async () => {
    const { scripts, ask, answer, end, read } = contextOf()
    for (const [text, kept] of [
      ["1", false],
      ["1", true],
      ["2", false],
    ] as const) {
      const request = ask("/a.js")
      answer(request, Promise.resolve(Buffer.from(text)), 200, "text/javascript", kept)
      end(request)
    }
    const deadline = deadlineIn(60_000)
    const { received } = await scripts.collected(deadline, read)
    deadline.stop()
    expect(received.map(({ text, kept }) => [text, kept])).toEqual([
      ["1", false],
      ["1", true],
      ["2", false],
    ])
  })

  it("are absent when the document has them more times than they ran", () => {
    const own = "data:text/javascript,1"
    const source = (address: string, times: number, text = "1", module = false) => ({
      ...{ addresses: [address], url: address, runs: runsOf(module, times), text },
    })
    const tag = (address: string, module = false) => ({ address, module })
    for (const address of [own, `${ORIGIN}/a.js`]) {
      expect(missingOf([tag(address)], [], [source(address, 1)])).toEqual([])
      expect(missingOf([tag(address)], [], [])).toEqual([address])
      expect(missingOf([tag(address)], [], [source(address, 0)])).toEqual([address])
      expect(missingOf([tag(address), tag(address)], [], [source(address, 1)])).toEqual([address])
      expect(
        missingOf([tag(address), tag(address)], [], [source(address, 1), source(address, 1)])
      ).toEqual([])
      // The browser runs a module once, and one that is only imported may be there without a tag.
      const asModule = source(address, 1, "1", true)
      expect(missingOf([tag(address, true), tag(address, true)], [], [asModule])).toEqual([])
      expect(missingOf([], [address], [source(address, 0)])).toEqual([])
    }
    // What a script in its own address needs is needed too.
    const nested = `data:text/javascript,import "${ORIGIN}/b.js"`
    expect(missingOf([], [nested], [source(nested, 1, `import "${ORIGIN}/b.js"`)])).toEqual([
      `${ORIGIN}/b.js`,
    ])
  })
})

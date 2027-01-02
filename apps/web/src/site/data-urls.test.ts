import { describe, expect, it } from "vitest"

import { unescapedHtml } from "../content/text-readings.ts"
import {
  DATA_URL_PROBLEM,
  dataBytes,
  dataUrlsIn,
  inspectDataUrls,
  isJsonBase64DataUrl,
  type UrlPlace,
  urlPage,
  writtenDataUrlsIn,
} from "./data-urls.ts"
import { inlineMapsIn, inspectSourceMaps, SOURCE_MAP_PROBLEM } from "./source-maps.ts"

// The rule of the ceiling is the same with any count. With the one of a build, as in the tests of its readers, each
// of these would parse hundreds of pages with 8,192 links.
const SMALL = { count: 16, bytes: 24 * 1024 * 1024 }

describe("explicit data URLs", () => {
  const data = (payload: string) => `data:application/octet-stream;base64,${payload}`
  const reader = (limits?: Parameters<typeof inspectDataUrls>[0]) => {
    const read = inspectDataUrls(limits)
    return (url: string) => read({ original: url, readings: [url] })[0]
  }

  it("uses the standard alphabet and ignores only ASCII whitespace after percent-decoding", () => {
    const bytes = Buffer.from([251, 255])
    expect(dataBytes(data("+%20/%09%0A8%0C%0D ="))).toEqual(bytes)
    expect(dataBytes(data("+/8"))).toEqual(bytes)
    for (const payload of ["-_8=", "+/%2E8=", "+/\u00a08=", "+/%C2%A08=", "+/%0B8=", "+/8=="]) {
      expect(dataBytes(data(payload))).toBeUndefined()
    }
    expect(dataBytes("data:text/plain,a%20b")).toEqual(Buffer.from("a b"))
  })

  it("decodes Base64 as a browser does, whatever the spare bits of the last byte", () => {
    const inBrowser = (payload: string): Buffer | undefined => {
      try {
        return Buffer.from(atob(payload), "latin1")
      } catch {
        return undefined
      }
    }
    for (const payload of ["YQ==", "YR==", "Yf==", "YQ", "YR", "YR ==", "Y R"]) {
      expect(inBrowser(payload), payload).toEqual(Buffer.from("a"))
      expect(dataBytes(data(payload)), payload).toEqual(Buffer.from("a"))
    }
    for (const payload of ["YWI=", "YWJ=", "YWL=", "YWI", "YWJ"]) {
      expect(inBrowser(payload), payload).toEqual(Buffer.from("ab"))
      expect(dataBytes(data(payload)), payload).toEqual(Buffer.from("ab"))
    }
    for (const payload of [
      ...["Y", "YWJjY", "YR=", "YR===", "YWJ==", "YWJj=", "YWJj==", "=", "==", "====", "Y==="],
      ...["Y=R=", "YR==YR==", "Y-==", "Y_==", "YR.=", "Y\u00a0R==", "Y\u000bR=="],
    ]) {
      expect(inBrowser(payload), payload).toBeUndefined()
      expect(dataBytes(data(payload)), payload).toBeUndefined()
    }
    // Every short payload of a few signs, with the browser's own decoder as the judge.
    let payloads = [""]
    for (let length = 0; length <= 5; length += 1) {
      const different = payloads.filter((payload) => {
        const [own, expected] = [dataBytes(data(payload)), inBrowser(payload)]
        return own?.toString("hex") !== expected?.toString("hex")
      })
      expect(different).toEqual([])
      payloads = payloads.flatMap((payload) =>
        ["Y", "R", "=", "-", " "].map((one) => payload + one)
      )
    }

    expect(dataBytes(data("Y%52%3D%3D#preview"))).toEqual(Buffer.from("a"))
    expect(dataBytes(data("YR==%23preview"))).toBeUndefined()
    expect(dataBytes(data("YR==?preview"))).toBeUndefined()
    // Another way to write the same bytes is another URL for the budget.
    const read = reader({ bytes: 1024, count: 1 })
    expect(read(data("YQ=="))).toEqual(Buffer.from("a"))
    expect(() => read(data("YR=="))).toThrow(DATA_URL_PROBLEM)
  })

  it("drops the first literal fragment delimiter before parsing fields or decoding the payload", () => {
    const url = data("Y%20Q==")
    for (const suffix of ["", "#", "#preview", "#%ZZ?private,part#again"]) {
      expect(dataBytes(url + suffix)).toEqual(Buffer.from("a"))
    }
    expect(dataBytes(data("YQ==?preview#ignored"))).toBeUndefined()
    expect(dataBytes(data("YQ==%23preview#ignored"))).toBeUndefined()
    expect(dataBytes("data:text/plain,a%23b?c#%ZZ")).toEqual(Buffer.from("a#b?c"))
    expect(dataBytes("data:text/plain,a%ZZ#preview")).toBeUndefined()
    expect(dataBytes("data:text/plain#preview,a")).toBeUndefined()

    const json = "data:application/json;note=%23;base64,YQ==#%ZZ"
    expect(isJsonBase64DataUrl(json)).toBe(true)
    expect(dataBytes(json)).toEqual(Buffer.from("a"))
    const missingPayload = "data:application/json;note=#preview;base64,YQ=="
    expect(isJsonBase64DataUrl(missingPayload)).toBe(false)
    expect(dataBytes(missingPayload)).toBeUndefined()
  })

  it("charges the encoded size and distinct URLs across successive sources", () => {
    const read = reader({ bytes: 1024, count: 2 })
    expect(read(data("YQ=="))).toEqual(Buffer.from("a"))
    expect(read(data("YQ=="))).toBeUndefined()
    expect(read(data("Yg=="))).toEqual(Buffer.from("b"))
    expect(() => read(data("Yw=="))).toThrow(DATA_URL_PROBLEM)

    const encoded = data("Y%20Q==")
    const small = reader({ bytes: Buffer.byteLength(encoded) - 1, count: 10 })
    let failure: unknown
    try {
      small(encoded)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ message: DATA_URL_PROBLEM, stack: "" })
    expect(failure).not.toHaveProperty("cause")
  })

  it("charges the original fragment in both URL budgets without quoting it", () => {
    const url = data("YQ==")
    const fragment = "#PRIVATE-FRAGMENT%ZZ"
    const bySize = reader({ bytes: Buffer.byteLength(url), count: 10 })
    let failure: unknown
    try {
      bySize(url + fragment)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ message: DATA_URL_PROBLEM, stack: "" })
    expect(failure).not.toHaveProperty("cause")

    const byCount = reader({ bytes: 1024, count: 1 })
    expect(byCount(url + fragment)).toEqual(Buffer.from("a"))
    expect(byCount(url + fragment)).toBeUndefined()
    expect(() => byCount(`${url}#`)).toThrow(DATA_URL_PROBLEM)
  })

  it("reads a URL as it is written and without its escapes, before the text loses it", () => {
    const read = (text: string) =>
      writtenDataUrlsIn(text).flatMap((url) => [...inspectDataUrls()(url)])
    const script = (url: string) => `const a = "${url}";`
    const html = (url: string) => `<a href="${url}">a</a>`
    const head = "data:text/plain;base64,"
    for (const text of [
      ...["#preview", String.raw`\x23preview`, String.raw`\u0023preview`, String.raw`\u{23}p`].map(
        (fragment) => script(`${head}YQ==${fragment}`)
      ),
      script(String.raw`d\x61ta:text\/plain;base64,YQ==\x23preview`),
      script(String.raw`\u0064ata:text/plain\x3bbase64\x2cYQ==`),
      script(`${head}${String.raw`Y\x51\x3d\u003d`}`),
      script(`${head}Y\\nQ=\\\n=`),
      html("data&colon;text/plain;base64,YQ=="),
      html("data&colon;text&sol;plain&semi;base64&comma;YQ&equals;&equals;&num;preview"),
      html("d&#97;ta&#58;text/plain;base64,YQ==&#35;preview"),
    ]) {
      expect(read(text), text).toEqual([Buffer.from("a")])
    }
    for (const text of [
      ...["%23preview", "%29", String.raw`\x2523preview`, String.raw`\x29`].map((end) =>
        script(`${head}YQ==${end}`)
      ),
      ...["%23preview", "%29", "&percnt;23preview", "&percnt;29", "&rpar;"].map((end) =>
        html(`data&colon;text/plain;base64,YQ==${end}`)
      ),
      // The names of HTML have a case, and an end.
      html("data&COLON;text/plain;base64,YQ=="),
      html("data&colontext/plain;base64,YQ=="),
    ]) {
      expect(read(text), text).toEqual([])
    }
  })

  it("keeps each place and its spelling, and charges it once for its two readings", () => {
    const first = String.raw`data:text/plain;base64,YQ==\x23one`
    const second = "d&#97;ta:text/plain;base64,Yg=="
    const text = `"\\n&amp;" "${first}" '\\x41' "${second}"`
    const found = writtenDataUrlsIn(text)
    expect(found.map(({ original }) => original)).toEqual([first, second])
    expect(found.map(({ start, end }) => text.slice(start, end))).toEqual([first, second])
    expect(found.map(({ readings }) => readings)).toEqual([
      [first, "data:text/plain;base64,YQ==#one"],
      ["data:text/plain;base64,Yg=="],
    ])
    const bytes = Buffer.byteLength(first + second)
    const exact = inspectDataUrls({ bytes, count: 2 })
    const page = urlPage()
    expect(found.flatMap((url) => [...exact(url, { writes: page })])).toEqual([
      Buffer.from("a"),
      Buffer.from("b"),
    ])
    // What the page already gave without escapes is not another URL.
    const known = {
      original: "data:text/plain;base64,Yg==",
      readings: ["data:text/plain;base64,Yg=="],
    }
    expect(exact(known, { shownBy: page })).toEqual([])
    // Without that origin, it is a spelling of its own.
    expect(() => exact(known)).toThrow(DATA_URL_PROBLEM)
    for (const limits of [
      { bytes: bytes - 1, count: 2 },
      { bytes, count: 1 },
    ]) {
      const small = inspectDataUrls(limits)
      expect(() => found.map((url) => small(url))).toThrow(DATA_URL_PROBLEM)
    }

    // NUL ends a file for both readings.
    const files = writtenDataUrlsIn(`"d\\x61ta:text/plain;base64,YQ==\0Yg==" data&colon;,a\0b`)
    expect(files.map(({ readings }) => readings)).toEqual([["data:,a"]])
  })

  it("reads the url() of a style as CSS does, also when a script or a page writes the style", () => {
    const read = (text: string) =>
      writtenDataUrlsIn(text).flatMap((url) => [...inspectDataUrls()(url)])
    const head = "data:text/plain;base64,"
    const style = (value: string) => `a{background:url(${value})} b{}`
    const carriers = [
      style,
      (value: string) => style(`"${value}"`),
      (value: string) => style(`' ${value}' `),
      (value: string) => `const css = ${JSON.stringify(style(value))};`,
      (value: string) => `const css = ${JSON.stringify(style(`'${value}'`))};`,
      (value: string) => `<p style="a:url(${value.replace("data:", "data&colon;")})"></p>`,
      (value: string) => `<p style="a:url(&quot;${value}&quot;)"></p>`,
    ]
    for (const write of carriers) {
      for (const value of [
        String.raw`${head}YQ==\23 preview`,
        String.raw`${head}YQ==\000023preview`,
        String.raw`${head}YQ==\23preview`,
        String.raw`\64 ata:text/plain;base64,YQ==`,
        String.raw`d\61ta\3a text/plain\3b base64\2c YQ==\23 preview`,
        String.raw`${head}\59\51 \3d\00003d`,
      ]) {
        // The reading of a script can take other bytes from the same escapes.
        expect(read(write(value)), write(value)).toContainEqual(Buffer.from("a"))
      }
      for (const value of [
        ...["%23preview", "%29"].map((end) => `${head}YQ==${end}`),
        ...[String.raw`\25 23preview`, String.raw`\2523`, String.raw`\29 `, String.raw`\22 `].map(
          (end) => `${head}YQ==${end}`
        ),
      ]) {
        expect(read(write(value)), write(value)).toEqual([])
      }
    }
    // Out of a url(), these are not the escapes of a style.
    expect(read(String.raw`"${head}YQ==\23 preview"`)).toEqual([])
    const [first, second] = [
      String.raw`${head}YQ==\23 a)b`,
      String.raw`\64 ata:text/plain;base64,Yg==`,
    ]
    const text = `a{b:url("${first}") c url( ${second} )} ${head}YQ==`
    expect(writtenDataUrlsIn(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      first,
      second,
      `${head}YQ==`,
    ])
    expect(writtenDataUrlsIn(`url("\\64 ata:,a\0b") url(\\64 ata:,a\\\0b)`)).toEqual([])
  })

  it("ends a URL where its carrier does, and not at a delimiter that an escape wrote", () => {
    const head = "data:text/plain;base64,"
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => ({
        written: text.slice(url.start, url.end),
        bytes: inspectDataUrls()(url).map(String),
      }))
    const script = (url: string) => [`const a = "${url}", b = "Yg=="`, `f('${url}', "Yg==")`]
    const html = (url: string) => [
      `<a href="${url}">Yg==</a>`,
      `<a href='${url}' title="Yg==">a</a>`,
    ]
    const inScript = [
      String.raw`\"`,
      String.raw`\'`,
      String.raw`\x22`,
      String.raw`\u0027`,
      String.raw`\u{22}`,
    ]
    const inHtml = ["&quot;", "&apos;", "&#34;", "&#x27;", "&QUOT;"]
    for (const [carriers, signs, scheme, hash] of [
      [
        script,
        [...inScript, String.raw`\x3c`, String.raw`\x29`, "\\`"],
        String.raw`d\x61ta:`,
        String.raw`\x23`,
      ],
      [html, [...inHtml, "&lt;", "&gt;", "&rpar;", "&#32;."], "data&colon;", "&num;"],
    ] as const) {
      for (const sign of signs) {
        for (const start of [head, head.replace("data:", scheme)]) {
          // In the data, it is one more sign that Base64 does not have.
          for (const url of [`${start}YQ==${sign}`, `${start}YQ==${sign}Yg==`]) {
            for (const text of carriers(url))
              expect(found(text), text).toEqual([{ written: url, bytes: [] }])
          }
          // After the "#", it is a part of the fragment.
          for (const url of [`${start}YQ==#p${sign}Yg==`, `${start}YQ==${hash}${sign}Yg==`]) {
            for (const text of carriers(url)) {
              expect(found(text), text).toEqual([{ written: url, bytes: ["a"] }])
            }
          }
        }
      }
    }
    // A carrier that is inside of another one opens and closes with the same kind of escape.
    for (const [before, after] of [
      [String.raw`const a = "<a href=\"`, String.raw`\">Yg==</a>"`],
      [String.raw`const a = "<a href=\x22`, String.raw`\x22>Yg==</a>"`],
      [String.raw`const a = '<a href=\u0022`, String.raw`\">Yg==</a>'`],
      ['<p data-a="{&quot;a&quot;:&quot;', '&quot;,&quot;b&quot;:&quot;Yg==&quot;}"></p>'],
      ["<p data-a='&lt;a href=&#34;", "&quot;&gt;Yg==&lt;/a&gt;'></p>"],
    ] as const) {
      const url = `${head}YQ==#p`
      expect(found(before + url + after), before).toEqual([{ written: url, bytes: ["a"] }])
    }
    const quoted = `${head}YQ==#p&quot;Yg==`
    expect(found(String.raw`const a = "<a href=\"${quoted}\">"`)).toEqual([
      { written: quoted, bytes: ["a"] },
    ])
    const nested = JSON.stringify(String.raw`const a = "${head}YQ==#p\"Yg==", b = "Yg=="`)
    expect(found(nested)).toEqual([{ written: String.raw`${head}YQ==#p\\\"Yg==`, bytes: ["a"] }])
    for (const [text, written, bytes] of [
      // An escaped backslash leaves the quote as the end.
      [String.raw`f("${head}YQ==#\\", "Yg==")`, String.raw`${head}YQ==#\\`, ["a"]],
      [`<a href=${head}YQ==&quot;Yg== b>`, `${head}YQ==&quot;Yg==`, []],
      [`<a href=${head}YQ==#p&quot;Yg== b>`, `${head}YQ==#p&quot;Yg==`, ["a"]],
      // In a longer text of a script, a line break is still one.
      [String.raw`f("see ${head}YQ==\nYg==")`, `${head}YQ==`, ["a"]],
      [String.raw`a{b:url("${head}YQ==\"")}`, String.raw`${head}YQ==\"`, []],
      [String.raw`a{b:url("${head}YQ==#\"Yg==")}`, String.raw`${head}YQ==#\"Yg==`, ["a"]],
      [String.raw`a{b:url("${head}YQ==#\22 Yg==")}`, String.raw`${head}YQ==#\22 Yg==`, ["a"]],
    ] as const) {
      expect(found(text), text).toEqual([{ written, bytes }])
    }
    // NUL ends the file, and what the quotes would have closed.
    expect(found(`"${head}YQ==#p\\x22\0Yg=="`)).toEqual([])
  })

  it("counts what a page shows and the bytes that wrote it as one URL, in any order", () => {
    const [shown] = writtenDataUrlsIn("data:,a", true)
    const [named] = writtenDataUrlsIn('"data&colon;,a"')
    const [numbered] = writtenDataUrlsIn('"d&#97;ta:,a"')
    if (!shown || !named || !numbered) throw new Error("missing URL")
    const size = (...urls: { original: string }[]) =>
      Buffer.byteLength(urls.map(({ original }) => original).join(""))
    expect([shown, named, numbered].map((url) => size(url))).toEqual([7, 13, 11])
    const readAll = (limits: { bytes: number; count: number }, urls: (typeof shown)[]) => {
      const read = inspectDataUrls(limits)
      const page = urlPage()
      return urls.flatMap((url) => [
        ...read(url, url === shown ? { shownBy: page } : { writes: page }),
      ])
    }
    for (const order of [
      [shown, named],
      [named, shown],
      [shown, named, shown, named],
    ]) {
      expect(readAll({ bytes: 13, count: 1 }, order)).toEqual([Buffer.from("a")])
      for (const bytes of [7, 12]) {
        expect(() => readAll({ bytes, count: 9 }, order)).toThrow(DATA_URL_PROBLEM)
      }
    }
    // Two spellings are two URLs, and only one of them wrote what the page showed.
    for (const order of [
      [named, numbered],
      [shown, named, numbered],
      [numbered, shown, named],
      [named, numbered, shown],
    ]) {
      const bytes = size(named, numbered)
      expect(readAll({ bytes, count: 2 }, order)).toEqual([Buffer.from("a")])
      expect(() => readAll({ bytes: bytes - 1, count: 9 }, order)).toThrow(DATA_URL_PROBLEM)
      expect(() => readAll({ bytes, count: 1 }, order)).toThrow(DATA_URL_PROBLEM)
    }
  })

  it("counts each spelling of the bytes, also when one is what another says without entities", () => {
    type Step = readonly [text: string, place?: UrlPlace, wholeValue?: boolean]
    const [plain, named] = ['"data:,a"', '"data&colon;,a"']
    const readAll = (limits: { bytes: number; count: number }, steps: readonly Step[]) => {
      const read = inspectDataUrls(limits)
      return steps.flatMap(([text, place, wholeValue]) =>
        writtenDataUrlsIn(text, wholeValue).flatMap((url) => read(url, place).map(String))
      )
    }
    const expectCost = (stepsOf: () => readonly Step[], bytes: number, count: number) => {
      // The budget has nothing to do with the data, which is only read once.
      expect(readAll({ bytes, count }, stepsOf())).toEqual(["a"])
      expect(() => readAll({ bytes: bytes - 1, count: 9 }, stepsOf())).toThrow(DATA_URL_PROBLEM)
      expect(() => readAll({ bytes: 99, count: count - 1 }, stepsOf())).toThrow(DATA_URL_PROBLEM)
    }
    for (const [one, other] of [
      [plain, named],
      [named, plain],
    ] as const) {
      expectCost(() => [[`${one} ${other}`]], 20, 2)
      expectCost(() => [[one], [other], [one]], 20, 2)
      expectCost(() => [[`${one}\0${other}`]], 20, 2)
      // What the page shows costs nothing else, wherever it is read.
      for (const at of [0, 1, 2]) {
        expectCost(
          () => {
            const page = urlPage()
            const written: Step[] = [
              [one, { writes: page }],
              [other, { writes: page }],
            ]
            return written.toSpliced(at, 0, ["data:,a", { shownBy: page }, true])
          },
          20,
          2
        )
      }
    }
    // A whole value is not always of a page: a source of a map or a script is one too.
    expectCost(() => [["data:,a", undefined, true], [named]], 20, 2)
    expectCost(() => [[named], ["data:,a", undefined, true]], 20, 2)

    // The bytes of a page only explain what that page shows.
    for (const other of ["another page", "a file"]) {
      const placeOf = () => (other === "a file" ? undefined : { writes: urlPage() })
      expectCost(
        () => [
          ["data:,a", { shownBy: urlPage() }, true],
          [named, placeOf()],
        ],
        20,
        2
      )
      expectCost(
        () => [
          [named, placeOf()],
          ["data:,a", { shownBy: urlPage() }, true],
        ],
        20,
        2
      )
      for (const isFirst of [true, false]) {
        expectCost(
          () => {
            const page = urlPage()
            const own: Step = [named, { writes: page }]
            const independent: Step = [plain, placeOf()]
            return [
              ["data:,a", { shownBy: page }, true],
              ...(isFirst ? [independent, own] : [own, independent]),
            ]
          },
          20,
          2
        )
      }
    }
    expectCost(() => [1, 2].map(() => ["data:,a", { shownBy: urlPage() }, true] as const), 7, 1)
  })

  it("takes a URL in the fragment of another one only for a text of that fragment", () => {
    const [inner, beside] = ["data:text/plain;base64,Yg==", "data:text/plain;base64,Yw=="]
    const found = (text: string) => {
      const urls = writtenDataUrlsIn(text)
      const size = urls.reduce((total, { original }) => total + Buffer.byteLength(original), 0)
      const read = inspectDataUrls({ bytes: size, count: urls.length })
      return urls.map((url) => [url.original, ...read(url).map(String)])
    }
    const script = [
      (url: string) => `f("${url}", "${beside}")`,
      (url: string) => `f('${url}', "${beside}")`,
    ]
    const html = [
      (url: string) => `<a href="${url}" title="${beside}">a</a>`,
      (url: string) => `<a href='${url}' title='${beside}'>a</a>`,
      (url: string) => `<a class="b" href=${url} title=${beside}>a</a>`,
      (url: string) => `<p style="a:url('${url}');b:url(${beside})"></p>`,
    ]
    const css = [
      (url: string) => `a{b:url("${url}")} c{d:url(${beside})}`,
      (url: string) => `a{b:url(${url})} c{d:url("${beside}")}`,
    ]
    for (const [carriers, quotes, schemes, hashes] of [
      [
        script,
        [String.raw`\"`, String.raw`\'`, String.raw`\x22`, String.raw`\u0027`],
        ["data:", String.raw`d\x61ta:`],
        ["#", String.raw`\x23`],
      ],
      [html, ["&quot;", "&#34;", "&#x27;"], ["data:", "data&colon;"], ["#", "&num;"]],
      [
        css,
        [String.raw`\"`, String.raw`\22 `],
        ["data:", String.raw`\64 ata:`],
        ["#", String.raw`\23 `],
      ],
    ] as const) {
      for (const write of carriers) {
        for (const quote of quotes) {
          for (const scheme of schemes) {
            for (const hash of hashes) {
              for (const second of [inner, inner.replace("data:", scheme)]) {
                const before = `${scheme}text/plain;base64,YQ==${hash}f`
                const url = `${before}${quote}x${quote}${second}${quote}`
                expect(found(write(url)), write(url)).toEqual([
                  [url, "a"],
                  [beside, "c"],
                ])
              }
            }
          }
        }
      }
    }
    // Another kind of quote is in the same string, and a style of a page can have both escapes.
    const mixed = String.raw`data:,a#f\" b='${inner}'`
    expect(found(`f("${mixed}", "${beside}")`)).toEqual([
      [mixed, "a"],
      [beside, "c"],
    ])

    // Each one that has a carrier of its own is still a URL, also when an escape opened that carrier.
    for (const text of [
      `<p data-a="[&quot;data:,a#f&quot;,&quot;${inner}&quot;]"></p>`,
      `<p data-a="[&quot;see data:,a#f&quot;,&quot;${inner}&quot;]"></p>`,
      `const a = "[\\"data:,a#f\\",\\"${inner}\\"]"`,
      `const a = "[\\"see data:,a#f\\",\\"${inner}\\"]"`,
      `const a = "[\\"<a href=data:,a#f\\",\\"${inner}\\"]"`,
      `const a = "<a href=\\"data:,a#f\\"><a href=\\"${inner}\\">"`,
      `f("data:,a#f", "${inner}")`,
      `a{b:url(data:,a#f);c:url(${inner})}`,
      `"data:,a#f\\"\0"${inner}"`,
    ]) {
      expect(
        found(text).flatMap(([, ...bytes]) => bytes),
        text
      ).toContain("b")
    }
  })

  it("ends a URL with the attribute of a tag, where a backslash before the quote is no escape", () => {
    const inner = "data:text/plain;base64,Yg=="
    const named = inner.replace(":", "&#58;")
    const own = String.raw`data:,a#f\ `.trim()
    const found = (text: string) => {
      const urls = writtenDataUrlsIn(text)
      for (const { original, start, end } of urls) expect(text.slice(start, end)).toBe(original)
      return urls.map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    }
    const swapped = (text: string) =>
      text.replaceAll(/["']/g, (quote) => (quote === '"' ? "'" : '"'))
    const [first, second] = [
      [own, "a"],
      [inner, "b"],
    ]
    for (const [text, expected] of [
      [`<svg><a title="${own}" href='${inner}' class="c"/></svg>`, [first, second]],
      [`<svg><a href='${inner}' title="${own}" class="c"/></svg>`, [second, first]],
      [`<a title="${own}" href='${named}' class="c"/>`, [first, [named, "b"]]],
      [`<use xlink:href="${own}" x:b='${inner}' xml:lang="c"/>`, [first, second]],
      [`<a title = "${own}"\r\n\thref\n=\r'${inner}'\r class="c" />`, [first, second]],
      [`<a b="1>2" title="${own}" c='>' href='${inner}' d=">"/>`, [first, second]],
      [`<a title="${own}"/><b href='${inner}'/><c d="e"/>`, [first, second]],
      [
        `<a b="${own}" c='${inner}' d="${own}" e='${inner}' f="g"/>`,
        [first, second, first, second],
      ],
      [`<a title="\0<a title="${own}" href='${inner}' class="c"/>`, [first, second]],
      [`<!-- <a b=" --><a title="${own}" href='${inner}' class="c"/>`, [first, second]],
      [`a<b;"<a title="${own}" href='${inner}' class="c"/>`, [first, second]],
      // Its fragment is still one, and the backslash is no sign of Base64.
      [
        `<a title="data:,a#f&quot;x&quot;${inner}&quot;\\" class="c"/>`,
        [[`data:,a#f&quot;x&quot;${inner}&quot;\\`, "a"]],
      ],
      [`<a title="${inner}\\" href='${inner}' class="c"/>`, [[`${inner}\\`], second]],
    ] as const) {
      expect(found(text), text).toEqual(expected)
      expect(found(swapped(text)), swapped(text)).toEqual(expected)
    }

    // The tag of a value without quotes can be as long as it has to be.
    const url = `data:,a#f&quot;x&quot;${inner}&quot;`
    for (const before of [
      `<a href=`,
      `<a class="${"b > ".repeat(200)}" href=`,
      `<a ${"data-b=c ".repeat(200)}\r\nxlink:href = `,
    ]) {
      expect(found(`${before}${url} title='${inner}'>a</a>`), before).toEqual([[url, "a"], second])
    }
    expect(
      found(`<p data-a="[&quot;<a href=data:,a#f&quot;,&quot;${inner}&quot;]"></p>`)
    ).toContainEqual(second)

    // In a script, "<" can be an operator, and there the same backslash is an escape.
    for (const fragment of [`f\\"x\\"${inner}\\"`, `f\\" d='${inner}' `]) {
      for (const [before, after] of [
        ["if(a<b&&c>d){x=", "}"],
        ["x=a<b\nc=", "\nd>e"],
        ["for(;i<n;i++)x=", ";y>z"],
        ["const a = <T b>", ""],
      ] as const) {
        const text = `${before}"data:,a#${fragment}"${after}`
        expect(found(text), text).toEqual([[`data:,a#${fragment}`, "a"]])
      }
    }
    const written = `f("<a title=\\"data:,a#f\\" href='${inner}' class=\\"c\\">")`
    expect(found(written)).toEqual([["data:,a#f", "a"], second])
  })

  it("takes every name of XML for the one of a tag or of an attribute", () => {
    const [own, inner] = ["data:,a#f\\", "data:text/plain;base64,Yg=="]
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    const [first, second] = [
      [own, "a"],
      [inner, "b"],
    ]
    for (const name of [
      ...["a\u00b7b", "data-cafe\u0301", "x\u203fy\u2040", "_a.1-2", ":a", "x:\u00e9-1"],
      ...["\u00c0", "\u02ff", "\u037f", "\u200c\u200d", "\u2c00", "\u3001", "\uf900", "\ufffd"],
      ...["\u{10000}", "a\u{1f600}b", "\u{effff}"],
    ]) {
      for (const [one, other] of [
        [`"${own}"`, `'${inner}'`],
        [`'${own}'`, `"${inner}"`],
      ]) {
        const end = `c="d" e='f'/></svg>`
        for (const [text, expected] of [
          [`<svg><a ${name}=${one} href=${other} ${end}`, [first, second]],
          [`<svg><a href=${other} ${name}=${one} ${end}`, [second, first]],
          [`<svg><a title=${one} ${name}=${other} ${end}`, [first, second]],
          [`<svg><${name} title=${one} href=${other} ${end}`, [first, second]],
          [`<svg><${name} href=${other} title=${one} ${end}`, [second, first]],
        ] as const) {
          expect(found(text), text).toEqual(expected)
        }
      }
    }
    // These start no name, so the text is the one of a script, where the quote has an escape.
    for (const name of ["\u00b7a", "\u0301a", "-a", "1a", "\u00d7", "\u037e", "\u{f0000}", "&&c"]) {
      const text = `a<b ${name}="data:,a#f\\" d='${inner}' "`
      expect(found(text), text).toEqual([[`data:,a#f\\" d='${inner}' `, "a"]])
    }
  })

  it("starts the URL of an attribute after the spaces that an entity can write", () => {
    const inner = "data:text/plain;base64,Yg=="
    const spaces = [
      "&#32;",
      "&#x20;",
      "&#9;",
      "&Tab;",
      "&NewLine;",
      "&#10;&#13;&#12;",
      "&#32;&Tab;&#32",
    ]
    for (const scheme of ["data:", "data&colon;", "&#100;ata:", "d&#97;ta&#58;"]) {
      const url = `${scheme},a#f&quot;x&quot;${inner}&quot;`
      const carriers = [
        ...spaces.flatMap((space) => [`${space}${url}`, `"${space}${url}"`, `'${space}${url}'`]),
        ...[" ", "\r\n\t", " &#32;\n"].flatMap((space) => [`"${space}${url}"`, `'${space}${url}'`]),
      ]
      for (const value of carriers) {
        for (const text of [
          `<a href=${value} title='${inner}'>a</a>`,
          `<a title="${inner}" href=${value} class="c">a</a>`,
        ]) {
          const urls = writtenDataUrlsIn(text)
          expect(urls.map(({ original }) => original).toSorted(), text).toEqual(
            [url, inner].toSorted()
          )
          // It is the URL that the page shows, and only counts once with it.
          const size = Buffer.byteLength(url + inner)
          const read = inspectDataUrls({ bytes: size, count: 2 })
          const page = urlPage()
          const shown = ` ${unescapedHtml(url)}`
          const bytes = [
            ...writtenDataUrlsIn(shown, true).flatMap((one) => read(one, { shownBy: page })),
            ...urls.flatMap((one) => read(one, { writes: page })),
          ]
          expect([...new Set(bytes.map(String))].toSorted(), text).toEqual(["a", "b"])
          const small = inspectDataUrls({ bytes: size - 1, count: 2 })
          expect(() => urls.map((one) => small(one, { writes: page })), text).toThrow(
            DATA_URL_PROBLEM
          )
        }
      }
    }
    // Only spaces can be before it. In a longer text, the other one has a carrier of its own.
    for (const text of [
      `<p data-a="&#32;[&quot;data:,a#f&quot;,&quot;${inner}&quot;]"></p>`,
      `<p data-a=" see data:,a#f&quot;,&quot;${inner}&quot;"></p>`,
      `<p data-a=&#32;see&#32;data:,a#f&quot;,&quot;${inner}&quot;></p>`,
    ]) {
      const bytes = writtenDataUrlsIn(text).flatMap((url) => inspectDataUrls()(url).map(String))
      expect(bytes, text).toContain("b")
    }
  })

  it("explains a line break that a page shows by the one of its bytes, before the entities", () => {
    const head = "data:text/plain;base64,"
    const size = (...urls: string[]) => Buffer.byteLength(urls.join(""))
    type Step = readonly [url: string, side: "shown" | "bytes"]
    const expectCost = (steps: readonly Step[], bytes: number, count: number) => {
      const fits = (limits: { bytes: number; count: number }) => {
        const [read, page] = [inspectDataUrls(limits), urlPage()]
        try {
          for (const [url, side] of steps) {
            const written = { original: url, readings: [url] }
            read(written, side === "shown" ? { shownBy: page } : { writes: page })
          }
          return true
        } catch {
          return false
        }
      }
      const name = JSON.stringify(steps)
      expect(fits({ bytes, count }), name).toBe(true)
      expect(fits({ bytes: bytes - 1, count: 9 }), name).toBe(false)
      expect(fits({ bytes: 999, count: count - 1 }), name).toBe(false)
    }
    for (const [written, shown] of [
      ["Y\r\nQ==", "Y\nQ=="],
      ["Y\rQ==", "Y\nQ=="],
      ["Y\r\r\nQ&equals;=", "Y\n\nQ=="],
      // A reference to a CR is one, also before a line break of the bytes.
      ["Y&#13;Q==", "Y\rQ=="],
      ["Y&#13;&#10;Q==", "Y\r\nQ=="],
      ["Y&#xD;\r\nQ==", "Y\r\nQ=="],
    ] as const) {
      const [bytes, value] = [head + written, head + shown]
      expectCost(
        [
          [value, "shown"],
          [bytes, "bytes"],
        ],
        size(bytes),
        1
      )
      expectCost(
        [
          [bytes, "bytes"],
          [value, "shown"],
        ],
        size(bytes),
        1
      )
    }
    // Two spellings of the bytes are two URLs, although the page shows a single value.
    const [crlf, lf] = [`${head}Y\r\nQ==`, `${head}Y\nQ==`]
    for (const steps of [
      [
        [crlf, "bytes"],
        [lf, "bytes"],
      ],
      [
        [lf, "bytes"],
        [crlf, "bytes"],
      ],
      [
        [lf, "shown"],
        [crlf, "bytes"],
        [lf, "bytes"],
      ],
      [
        [lf, "bytes"],
        [lf, "shown"],
        [crlf, "bytes"],
      ],
      [
        [crlf, "bytes"],
        [lf, "bytes"],
        [lf, "shown"],
      ],
    ] as const) {
      expectCost(steps, size(crlf, lf), 2)
    }
    // The bytes have no CR that is written by a reference.
    expectCost(
      [
        [`${head}Y\rQ==`, "shown"],
        [crlf, "bytes"],
      ],
      size(`${head}Y\rQ==`, crlf),
      2
    )
  })

  it("ends a URL with its attribute also in the bytes of a page that is in another attribute", () => {
    const head = "data:text/plain;base64,"
    const frame = (html: string) => {
      const written = html
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
      return `<iframe srcdoc="${written.replaceAll(">", "&gt;")}"></iframe>`
    }
    for (const [mother, attribute, shown, spelling] of [
      [
        `<iframe srcdoc="<a href=' ${head}Y Q=='></a>"></iframe>`,
        `<a href=' ${head}Y Q=='></a>`,
        ` ${head}Y Q==`,
        `${head}Y Q==`,
      ],
      [
        `<iframe srcdoc="&lt;a href=&quot; ${head}Y&#13;Q==&quot;&gt;&lt;/a&gt;"></iframe>`,
        `<a href=" ${head}Y\rQ=="></a>`,
        ` ${head}Y\nQ==`,
        `${head}Y&#13;Q==`,
      ],
      [
        frame(`<a href="&Tab;${head}Y&#32;Q=="></a>`),
        `<a href="&Tab;${head}Y&#32;Q=="></a>`,
        `\t${head}Y Q==`,
        `${head}Y&amp;#32;Q==`,
      ],
      [
        frame(`<a href=&#32;${head}YQ==#f\\x22></a>`),
        `<a href=&#32;${head}YQ==#f\\x22></a>`,
        ` ${head}YQ==#f\\x22`,
        `${head}YQ==#f\\x22`,
      ],
      [
        frame(`<a title="data:,a#f\\" href='&#32;${head}YQ=='></a>`),
        `<a title="data:,a#f\\" href='&#32;${head}YQ=='></a>`,
        ` ${head}YQ==`,
        `${head}YQ==`,
      ],
    ] as const) {
      const originals = writtenDataUrlsIn(mother).map(({ original }) => original)
      expect(originals.at(-1), mother).toBe(spelling)
      const size = Buffer.byteLength(originals.join(""))
      for (const limits of [
        { bytes: size, count: originals.length },
        { bytes: size - 1, count: 9 },
        { bytes: size, count: originals.length - 1 },
      ]) {
        const [read, page] = [inspectDataUrls(limits), urlPage()]
        const readAll = () => {
          for (const url of writtenDataUrlsIn(mother + mother)) read(url, { writes: page })
          for (let time = 0; time < 2; time += 1) {
            const child = urlPage()
            const place = { shownBy: page, writes: child }
            for (const url of writtenDataUrlsIn(attribute, true)) read(url, place)
            for (const url of writtenDataUrlsIn(shown, true)) read(url, { shownBy: child })
          }
        }
        if (limits.bytes === size && limits.count === originals.length) {
          expect(readAll, mother).not.toThrow()
        } else expect(readAll, mother).toThrow(DATA_URL_PROBLEM)
      }
    }
  })

  it("does not let a quote of a comment, a text or an attribute close in a later tag", () => {
    const [inner, beside] = ["data:text/plain;base64,Yg==", "data:text/plain;base64,Yw=="]
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    const swapped = (text: string) =>
      text.replaceAll(/["']/g, (quote) => (quote === '"' ? "'" : '"'))
    const open = `"data:,a#preview`
    const [second, third] = [
      [inner, "b"],
      [beside, "c"],
    ]
    for (const [text, expected] of [
      ...[` ${inner}`, inner].flatMap((value) =>
        [
          `<!-- ${open} --><a href='${value}' class="c"/>`,
          `<!-- ${open} --><a href='${value}'/><b class="c"/>`,
          `<!-- ${open} --><a href='${value}'/><text>"c"</text><b e="f"/>`,
          `<![CDATA[ ${open} ]]><a href='${value}' class="c"/>`,
          `<text>${open}</text><a href='${value}' class="c"/>`,
          `<a title='${open}' href="${value}" class="c"/>`.replace(`'${open}'`, `'see ${open}'`),
          `<a title='${open}'/><b href='${value}' class="c"/>`,
        ].map((markup) => [`<svg>${markup}</svg>`, [second]] as const)
      ),
      [`<svg><!-- ${open} --><text>${inner}</text><a class="c"/></svg>`, [second]],
      [`<svg><!-- ${open} --><!-- ${open} --><a href=' ${inner}' b="c"/></svg>`, [second]],
      // One that closes where it is open is still a URL, with its own fragment.
      [
        `<svg><!-- "data:,a#f ${inner}" --><a href=' ${beside}' class="c"/></svg>`,
        [[`data:,a#f ${inner}`, "a"], third],
      ],
      [`<svg><!-- '${inner}' --><a href=' ${beside}' class="c"/></svg>`, [second, third]],
    ] as const) {
      expect(found(text), text).toEqual(expected)
      expect(found(swapped(text)), swapped(text)).toEqual(expected)
    }
    // In a script, the string has the whole tag, or the whole comment.
    for (const url of [
      `data:text/html,<a href=' ${inner}' class='c'>`,
      `data:,a#<!-- ' --><a href=' ${inner}'>`,
    ]) {
      expect(writtenDataUrlsIn(`f("${url}", '${beside}')`).map(({ original }) => original)).toEqual(
        [url, beside]
      )
    }
  })

  it("gives no meaning to the quotes of the texts of a markup file, out of its scripts", () => {
    const [inner, beside] = ["data:text/plain;base64,Yg==", "data:text/plain;base64,Yw=="]
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    const swapped = (text: string) =>
      text.replaceAll(/["']/g, (quote) => (quote === '"' ? "'" : '"'))
    const frame = (html: string) => {
      const written = html
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
      return `<iframe srcdoc="${written}"></iframe>`
    }
    const second = [inner, "b"]
    const inText = `<svg><text>"data:,a#b</text><a href='${inner}'/><text>"</text></svg>`
    const inString = `data:,a#<a href='${beside}'>`
    for (const [text, expected] of [
      [inText, [second]],
      [`<?xml version="1.0"?>\n${inText}`, [second]],
      [`\uFEFF \n${inText}`, [second]],
      [`<svg><text>"data:,a#b</text><a href=' ${inner}'/><text>"</text></svg>`, [second]],
      [`<svg><text>"data:,a#b</text><text>${inner}</text><text>"</text></svg>`, [second]],
      [`<g><text>"data:,a#b</text>${inner}"</g>`, [second]],
      [`<g>"data:,a#b<!-- c -->${inner}"</g>`, [second]],
      [`<svg><script>"data:,a#b</script><a href='${inner}'/><text>"</text></svg>`, [second]],
      [`<svg><script>a="<i b='"</script><a href=' ${inner}' c="d"/></svg>`, [second]],
      [`<svg><script>a="<!--"</script><a href=' ${inner}' c="d"/><!-- e --></svg>`, [second]],
      [`<svg><style>/*"data:,a#b*/</style><a href='${inner}' c="d"/></svg>`, [second]],
      // A text without a tag can still have a whole URL.
      [
        `<svg><text>"data:,a#b ${beside}"</text><a href='${inner}'/></svg>`,
        [[`data:,a#b ${beside}`, "a"], second],
      ],
    ] as const) {
      expect(found(text), text).toEqual(expected)
      expect(found(swapped(text)), swapped(text)).toEqual(expected)
    }
    // The string of a script can still have a tag.
    const script = `<svg><script>f("${inString}")</script><a href='${inner}'/></svg>`
    expect(found(script)).toEqual([[inString, "a"], second])
    for (const text of [
      frame(inText),
      frame(frame(inText)),
      `<svg><text>&quot;data:,a#b</text><text>${inner}</text><text>&quot;</text></svg>`,
      `<svg><text>&quot;data:,a#b</text><a href='${inner}'/><text>&quot;</text></svg>`,
      `<svg><a title="see &quot;data:,a#b" b="c">${inner}</a><text>&quot;</text></svg>`,
    ]) {
      expect(found(text), text).toContainEqual(second)
    }
  })

  it("ends a script only with its own closing tag, and its string only with its own quote", () => {
    const [inner, beside] = ["data:text/plain;base64,Yg==", "data:text/plain;base64,Yw=="]
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    const second = [inner, "b"]
    for (const name of ["script", "style", "SCRIPT"]) {
      for (const other of [`</${name}-example>`, `</${name}s>`, `</${name}:a>`, `</ ${name}>`]) {
        const url = `data:,a#preview ${other} ${beside} end`
        for (const end of [`</${name}>`, `</${name} >`, `</${name}\n>`, `</${name}/>`]) {
          const text = `<${name}>const u = "${url}";${end}<a href='${inner}' b="c"></a>`
          expect(found(text), text).toEqual([[url, "a"], second])
        }
      }
      for (const end of [`</${name}>`, `</${name} >`, `</${name}/>`]) {
        const text = `<${name}>const u = "data:,a#preview ${end}<a href='${inner}' b="c"></a>`
        expect(found(text), text).toEqual([second])
      }
    }
    for (const url of [
      String.raw`data:,a#preview\" <a href='${beside}'>`,
      String.raw`data:,a#preview\" <a href=' ${beside}' b=\"c\">`,
      String.raw`data:,a#preview\\\" <a href='${beside}'>`,
      String.raw`data:text/html,\"<a href='${beside}'>#preview\" <a href='${beside}'>`,
    ]) {
      for (const write of [(text: string) => text, (text: string) => `<script>${text}</script>`]) {
        const text = write(`f("${url}", '<a href="${inner}">')`)
        const originals = writtenDataUrlsIn(text).map(({ original }) => original)
        expect(originals[0], text).toBe(url)
        expect(originals.at(-1), text).toBe(inner)
        if (url.startsWith("data:,")) expect(found(text), text).toEqual([[url, "a"], second])
      }
    }
    // The same string in the one of another script, or with a quote that is really its end.
    const nested = JSON.stringify(`f("data:,a#p\\" <a href='${beside}'>", '<a href=" ${inner}">')`)
    expect(found(nested).flatMap(([, ...bytes]) => bytes)).not.toContain("c")
    for (const text of [
      String.raw`f("data:,a#p\\", "<a href='${inner}'>")`,
      `f("data:,a#p", "<a href='${inner}'>")`,
      `<a title="data:,a#p\\" href='${inner}' b="c">`,
    ]) {
      expect(found(text), text).toContainEqual(second)
    }
  })

  it("knows the URL of a string by its own escapes before it looks for a tag in it", () => {
    const inner = "data:text/plain;base64,Yg=="
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    const second = [inner, "b"]
    const payload = "text/plain;base64,Y Q = ="
    for (const scheme of [
      ...["data:", String.raw`d\x61ta:`, String.raw`\u0064ata:`, String.raw`\u{000064}ata\x3a`],
      ...["d\\\nata:", "data&colon;", "&#0000000100;ata:", String.raw`\D\at\a\:`],
    ]) {
      for (const hash of ["#", String.raw`\x23`, String.raw`\u{23}`]) {
        for (const tag of [
          "<a href='data:,ok'>",
          "<a href=' data:,ok' b='c'>",
          "<!-- ' --><i b='c'>",
        ]) {
          const url = `${scheme}${payload}${hash}${tag}`
          for (const write of [
            (string: string) => `f("${string}", '<a href="${inner}">')`,
            (string: string) => `f(" ${string}", '<a href=" ${inner}">')`,
            (string: string) => `<script>f("${string}")</script><a href='${inner}' b="c"></a>`,
          ]) {
            const text = write(url)
            expect(found(text), text).toEqual([[url, "a"], second])
          }
        }
      }
    }
    // In a style, the escapes of the string are the ones of CSS.
    const styled = String.raw`\64 ata:${payload}\23 <a href='data:,ok'>`
    expect(found(`a{b:url("${styled}")} /* <a href='${inner}'> */`)).toEqual([
      [styled, "a"],
      second,
    ])
    // Without a whole header, it is a string like the others, and its tag has an attribute.
    for (const string of ["data: ", "data:a b,", "dat:,", String.raw`d\x62ta:,`]) {
      const text = `f("${string}<a href=' data:text/plain;base64,Y g = =' c='d'>")`
      expect(found(text), text).toEqual([["data:text/plain;base64,Y g = =", "b"]])
    }
  })

  it("reads the whole URL of a url() after the spaces of its quotes, with or without escapes", () => {
    const inner = "data:text/plain;base64,Yg=="
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    const second = [inner, "b"]
    const head = "data:text/plain;base64,"
    for (const [url, bytes] of [
      [`${head}S GVsb G8gd 29yb GQ=`, "Hello world"],
      [`${head}S GVsb G8gd 29yb GQ=#a data:text/plain;base64,Yw== b`, "Hello world"],
      [`${head}S GVsb G8gd 29yb GQ=#<a href='data:,ok'>`, "Hello world"],
      [String.raw`${head}S GVsb G8gd 29yb GQ\3d\23 a data:text/plain;base64,Yw==`, "Hello world"],
      [String.raw`\64 ata:text/plain;base64,Y Q = =\23 a`, "a"],
      ["data:,a b", "a b"],
    ] as const) {
      for (const space of [" ", "\t \t", String.raw`\20 `]) {
        for (const text of [
          `a{b:url("${space}${url}");c:url(${inner})}`,
          `a{b:url( "${space}${url}" );c:url(" ${inner}")}`,
          `<style>a{b:url("${space}${url}")}</style><a href="${inner}">a</a>`,
          `<p style="a:url(&quot;${space}${url}&quot;)"></p><a href=" ${inner}">a</a>`,
        ]) {
          const [first = [], ...rest] = found(text)
          expect(first[0], text).toBe(url)
          expect(first.slice(1), text).toEqual([bytes])
          expect(rest, text).toEqual([second])
        }
      }
    }
    // A call of a script has the same name, and its string can have other arguments after it.
    for (const text of [
      `new URL(" ${head}Y Q = =#<a href='data:,ok'>", import.meta.url), "${inner}"`,
      `new URL(" ${head}Y Q = =#<a href='data:,ok'>"), "${inner}"`,
    ]) {
      expect(found(text), text).toEqual([[`${head}Y Q = =#<a href='data:,ok'>`, "a"], second])
    }
    const script = `f("a{b:url(\\" ${head}Y Q = =\\\\23 a\\")}", "${inner}")`
    expect(found(script).flatMap(([, ...bytes]) => bytes)).toEqual(["a", "b"])

    const invalid = `${head}YQ== !`
    expect(found(`url(" ${invalid}")`)).toEqual([[invalid]])

    const spaced = `${head}Y Q = =`
    const text = `<p style="a:url(&quot; ${spaced}&quot;)"></p>`
    const [written] = writtenDataUrlsIn(text)
    if (!written) throw new Error("missing URL")
    const bytes = Buffer.byteLength(spaced)
    const exact = inspectDataUrls({ count: 1, bytes })
    expect(exact(written)).toEqual([Buffer.from("a")])
    for (const limits of [
      { count: 1, bytes: bytes - 1 },
      { count: 0, bytes },
    ]) {
      expect(() => inspectDataUrls(limits)(written)).toThrow(DATA_URL_PROBLEM)
    }
  })

  it("keeps CSS continuations and comments in their place and template literals in a script", () => {
    const head = "data:text/plain;base64,"
    const folded = `${head}S GVsb G8gd 29yb GQ=`
    const neighbor = `${head}Yg==`
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    const beside = [neighbor, "b"]
    for (const value of [folded, `${folded}#a ${neighbor} b`]) {
      for (const base of ["", ", import.meta.url"]) {
        const code = `new URL(\` ${value}\`${base}); f("${neighbor}")`
        expect(found(code), code).toEqual([[value, "Hello world"], beside])
      }
    }
    const escaped = folded.replace("data:", String.raw`\64 ata:`)
    for (const gap of ["", " /* image */", "/* ) */ \t/* end */\r\n"]) {
      for (const leading of [" ", " \\\n", " \\\r\n\t", " \\\r ", " \\\f ", " \\\n \\\n", "\\\n"]) {
        for (const [value, bytes] of [
          [escaped, ["Hello world"]],
          [folded, ["Hello world"]],
          [`${head}YQ== !`, []],
          [`${folded}#a ${neighbor} b`, ["Hello world"]],
        ] as const) {
          const css = `a{b:url("${leading}${value}"${gap});c:url(${neighbor})}`
          expect(found(css), css).toEqual([[value, ...bytes], beside])
        }
      }
    }
    const continuation = " \\\n"
    const value = `${head}Y Q = =`
    const css = `a:url("${continuation}${value}" /* image */)`
    const html = `<p style='${css}'></p>`
    for (const text of [css, html]) {
      const urls = writtenDataUrlsIn(text)
      expect(
        urls.map(({ original }) => original),
        text
      ).toEqual([value])
      const read = inspectDataUrls({ count: 1, bytes: Buffer.byteLength(value) })
      expect(urls.flatMap((url) => read(url))).toEqual([Buffer.from("a")])
      const small = inspectDataUrls({ count: 1, bytes: Buffer.byteLength(value) - 1 })
      expect(() => urls.flatMap((url) => small(url))).toThrow(DATA_URL_PROBLEM)
    }
    // A comment cannot carry the closing parenthesis into another file.
    expect(found(`url(" ${escaped}" /* image\0 */) "${neighbor}"`)).toContainEqual(beside)
  })

  it("removes every script line continuation without moving or discounting its written URL", () => {
    const neighbor = "data:,beside"
    const value = "data:text/plain;base64,S GVsb G8gd 29yb GQ="
    for (const line of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
      for (const quote of ['"', "'", "`"]) {
        const attribute = quote === "'" ? '"' : "'"
        for (const tail of ["", `#<a href=${attribute}data:,inside${attribute}>`]) {
          const original = `d\\${line}${value.slice(1)}${tail}`
          const code = `const u = ${quote}${original}${quote}; const v = "${neighbor}";`
          const text = `<script>${code}</script>`
          const urls = writtenDataUrlsIn(text)
          const positions = [original, neighbor].map((one) => {
            const start = text.indexOf(one)
            return [one, start, start + one.length]
          })
          expect(
            urls.map((url) => [url.original, url.start, url.end]),
            code
          ).toEqual(positions)
          const [first] = urls
          if (!first) throw new Error("missing URL")
          const bytes = Buffer.byteLength(original)
          expect(inspectDataUrls({ count: 1, bytes })(first)).toEqual([Buffer.from("Hello world")])
          expect(() => inspectDataUrls({ count: 1, bytes: bytes - 1 })(first)).toThrow(
            DATA_URL_PROBLEM
          )
        }
      }
      const original = value.replace("GVsb", `G\\${line}Vsb`)
      const [url] = writtenDataUrlsIn(`const u = "${original}";`)
      if (!url) throw new Error("missing URL")
      expect(url.original).toBe(original)
      expect(inspectDataUrls()(url)).toEqual([Buffer.from("Hello world")])
    }
  })

  it("proves a CSS closing parenthesis through markup in trailing comments", () => {
    const head = "data:text/plain;base64,"
    const value = `${head}S GVsb G8gd 29yb GQ=`
    const escaped = value.replace("data:", String.raw`\64 ata:`)
    const comment = "data:,comment"
    const neighbor = "data:,beside"
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    for (const [url, bytes] of [
      [value, ["Hello world"]],
      [escaped, ["Hello world"]],
      [`${value}#<img src='data:,inside'>`, ["Hello world"]],
      [`${value} !`, []],
      [`${head}YQ== !`, []],
    ] as const) {
      const css = `a{b:url(" ${url} " /* ) <img src='${comment}'> */ /* end */);c:url(${neighbor})}`
      const expected = [
        [`${url} `, ...bytes],
        [comment, "comment"],
        [neighbor, "beside"],
      ]
      expect(found(css), css).toEqual(expected)
      expect(found(`<style>${css}</style>`), css).toEqual(expected)
      const attribute = css.slice(2, -1).replaceAll('"', "&quot;")
      expect(found(`<p style="${attribute}"></p>`), css).toEqual(expected)
    }
    const script = `f("a{b:url(\\" ${value} \\" /* <img src='${comment}'> */);c:url(${neighbor})}")`
    expect(found(script).flatMap(([, ...bytes]) => bytes)).toEqual([
      "Hello world",
      "comment",
      "beside",
    ])
    const alternate = String.raw`data:,a\62`
    expect(found(`url(" ${alternate}" /* <img src='${comment}'> */)`)).toEqual([
      [alternate, String.raw`a\62`, "a62", "ab"],
      [comment, "comment"],
    ])
    const css = `a{b:url(" ${escaped}" /* <img src='${comment}'>`
    for (const text of [
      `<style>${css}</style><img src='${neighbor}'> */)`,
      `${css}\0 */) "${neighbor}"`,
    ]) {
      expect(found(text)).toContainEqual([neighbor, "beside"])
      expect(found(text).flat()).not.toContain("Hello world")
    }
  })

  it("keeps a commented url() whole when an entity writes its quotes in the raw pass", () => {
    const head = "data:text/plain;base64,"
    const valid = `${head}Y Q==`
    const invalid = `${head}SGVsbG8gd29ybGQ= !`
    const neighbor = "data:,ok"
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [
        text.slice(url.start, url.end),
        url.original,
        ...inspectDataUrls()(url).map(String),
      ])
    for (const [open, close] of [
      ["&quot;", "&quot;"],
      ["&#34;", "&#x22;"],
      ["&apos;", "&#39;"],
      ['"', "&quot;"],
      ["&quot;", '"'],
    ]) {
      for (const leading of ["", " "]) {
        const css = `a:url(${open}${leading}${valid}${close} /* <img alt='exemplo'> */)`
        expect(found(`<style>${css}</style>`), css).toEqual([[valid, valid, "a"]])
        const rejected = `a:url(${open}${leading}${invalid}${close} /* <img src='${neighbor}'> */)`
        const expected = [
          [invalid, invalid],
          [neighbor, neighbor, "ok"],
        ]
        expect(found(rejected), rejected).toEqual(expected)
        expect(found(`<style>${rejected}</style>`), rejected).toEqual(expected)
      }
    }
    const fragment = `${valid}#<img src='data:,inside'>`
    const css = `a:url(&quot; ${fragment}&quot; /* <img src='${neighbor}'> */)`
    expect(found(`<style>${css}</style>`)).toEqual([
      [fragment, fragment, "a"],
      [neighbor, neighbor, "ok"],
    ])
    const escaped = valid.replace("data:", String.raw`\64 ata:`)
    const open = `a:url(&quot; ${escaped}&quot; /* <img alt='exemplo'>`
    const image = `<img src='${neighbor}'>`
    for (const text of [
      `<style>${open}</style>${image} */)`,
      `<p style="${open}"></p>${image} */)`,
      `${open}\0 */) "${neighbor}"`,
    ]) {
      const urls = found(text)
      expect(urls).toContainEqual([neighbor, neighbor, "ok"])
      expect(urls.flat()).not.toContain("a")
    }
  })

  it("proves the same commented url() through the script and HTML readings", () => {
    const head = "data:text/plain;base64,"
    const valid = `${head}S GVsb G8gd 29yb GQ=`
    const comment = "data:,comment"
    const neighbor = "data:,beside"
    for (const [fn, open, close] of [
      ["url(", String.raw`\x22`, String.raw`\x22`],
      ["url(", String.raw`\u0022`, String.raw`\u{22}`],
      ["url(", String.raw`\x27`, String.raw`\u0027`],
      ["url(", String.raw`\"`, String.raw`\"`],
      [String.raw`\x75rl\u0028`, String.raw`\x22`, String.raw`\x22`],
      [String.raw`\u0075rl(`, "'", "'"],
      ["&#117;rl&lpar;", "&quot;", "&#34;"],
      ["url(", "&apos;", "&#39;"],
    ]) {
      for (const [value, bytes] of [
        [valid, ["Hello world"]],
        [`${valid}#<img src=data:,inside>`, ["Hello world"]],
        [`${head}SGVsbG8gd29ybGQ= !`, []],
      ] as const) {
        const css = `a{b:${fn}${open} ${value} ${close} /* <img src='${comment}'> */);c:url(${neighbor})}`
        const script = `f(\`${css}\`)`
        const urls = writtenDataUrlsIn(script)
        expect(
          urls.map(({ original, start, end }) => [original, script.slice(start, end)])
        ).toEqual([`${value} `, comment, neighbor].map((one) => [one, one]))
        const exact = Buffer.byteLength(`${value} ${comment}${neighbor}`)
        const read = inspectDataUrls({ count: 3, bytes: exact })
        expect(urls.flatMap((url) => read(url).map(String))).toEqual([
          ...bytes,
          "comment",
          "beside",
        ])
        const tooSmall = inspectDataUrls({ count: 3, bytes: exact - 1 })
        expect(() => urls.flatMap((url) => tooSmall(url))).toThrow(DATA_URL_PROBLEM)
      }
    }
    const escaped = valid.replace("data:", String.raw`\\64 ata:`)
    const script = String.raw`f("url(\x22 ${escaped}\x22 /* <img src='${comment}'> */)")`
    const read = inspectDataUrls()
    expect(writtenDataUrlsIn(script).flatMap((url) => read(url).map(String))).toEqual([
      "Hello world",
      "comment",
    ])
  })

  it("uses the proven outer literal to choose one complete CSS closing", () => {
    const url = "data:text/plain;base64,SGVsbG8gd29ybGQ="
    const json = '{"demo":"Hello world"}'
    const folded = (
      Buffer.from(json)
        .toString("base64")
        .match(/.{1,4}/g) ?? []
    ).join(" ")
    const neighbor = "data:,beside"
    const comment = "data:,comment"
    const fromCss = (
      text: string,
      first: string,
      bytes: string[],
      rest = [[neighbor, "beside"]]
    ) => {
      const urls = writtenDataUrlsIn(text)
      expect(
        urls.map(({ start, end }) => text.slice(start, end)),
        text
      ).toEqual([first, ...rest.map(([original]) => original)])
      const size = Buffer.byteLength(urls.map(({ original }) => original).join(""))
      const read = inspectDataUrls({ count: urls.length, bytes: size })
      expect(
        urls.flatMap((one) => read(one).map(String)),
        text
      ).toEqual([...bytes, ...rest.map(([, value]) => value)])
      const short = inspectDataUrls({ count: urls.length, bytes: size - 1 })
      expect(() => urls.flatMap((one) => short(one))).toThrow(DATA_URL_PROBLEM)
    }
    for (const [quote, escaped] of [
      ['"', String.raw`\"`],
      ['"', String.raw`\x22`],
      ["'", String.raw`\u0027`],
    ]) {
      const rawValue = `${url}${escaped} /* note */) /* rest `
      const shared = `a{b:url(${quote} ${rawValue}${quote}) /* end */;c:url(${neighbor})}`
      for (const text of [
        shared,
        `<style>${shared}</style>`,
        `const css = String.raw\`${shared}\`;`,
      ]) {
        fromCss(text, rawValue, [])
      }
      const template = `const css = \`${shared}\`;`
      for (const text of [template, `<script>${template}</script>`]) {
        fromCss(text, url, ["Hello world"])
      }
    }
    const direct = String.raw`${url}\" /* note */) rest`
    fromCss(`a{b:url(" ${direct}");c:url(${neighbor})}`, direct, [])
    const data = `data:application/json;base64,${folded}#<img src=data:,inside>`
    const script = `const css = \`a{b:url(" ${data}\\x22 /* <img src='${comment}'> " /* end */);c:url(${neighbor})}\`;`
    fromCss(
      script,
      data,
      [json],
      [
        [comment, "comment"],
        [neighbor, "beside"],
      ]
    )
    const rawJson = `data:application/json;base64,${folded}`
    const other = `const css = \`a{b:url(" ${rawJson}\\x22 /* note " /* end */);c:url(${neighbor})}\`;`
    fromCss(`<script>${other}</script>`, rawJson, [json])
    const quoted = String.raw`const css = 'a{b:url(" ${rawJson}\x22 /* note " /* end */);c:url(${neighbor})}';`
    fromCss(quoted, rawJson, [json])
    const attribute = `a:url(' ${url}&apos; /* note */) /* rest ') /* end */;c:url(${neighbor})`
    fromCss(`<p style="${attribute}"></p>`, url, ["Hello world"])
    const rawValue = String.raw`${url}\" /* note */) /* rest `
    const sheet = `<style>a{b:url(" ${rawValue}") /* end */;c:url(${neighbor})}</style>`
    const srcdoc = sheet.replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    fromCss(`<iframe srcdoc="${srcdoc}"></iframe>`, rawValue.replaceAll('"', "&quot;"), [])
  })

  it("lets an entity close a url() only where HTML reads entities", () => {
    const url = "data:text/plain;base64,SGVsbG8gd29ybGQ="
    const [near, after] = ["data:,beside", "data:,after"]
    const raw = `${url}&apos; /* note */) /* rest `
    const tag = `<p style="a:url(' ${raw}') /* end */;c:url(${near})"></p>`
    const link = `<a href=" ${after}" title='b'>c</a>`
    const found = (text: string, context?: "page" | "script" | "text") =>
      writtenDataUrlsIn(text, context === "script" || context === "text", context).map((one) => [
        text.slice(one.start, one.end),
        ...inspectDataUrls()(one).map(String),
      ])
    const [beside, last] = [
      [near, "beside"],
      [after, "after"],
    ]
    const inXml = (text: string) => `<?xml version="1.0"?><é>${text}</é>`
    for (const text of [
      tag,
      `<P a STYLE="${tag.slice(10, -6)}"/>`,
      ...["svg", "math", "noscript", "template", "textarea", "title"].map(
        (a) => `<${a}>${tag}</${a}>`
      ),
      ...["xmp", "style", "script"].map((a) => `<${a}>"<b c='</${a}>${tag}`),
      `<!-- "<b c=' -->${tag}`,
      `<svg><script>${tag}</script></svg>`,
      `<svg><![CDATA[ "<b c=' ]]>${tag}</svg>`,
    ]) {
      for (const context of [undefined, "page"] as const) {
        expect(found(text + link, context), text).toEqual([[url, "Hello world"], beside, last])
      }
    }
    for (const text of [inXml(tag + link), inXml(`<script>${tag}</script>${link}`)]) {
      expect(found(text), text).toEqual([[url, "Hello world"], beside, last])
    }
    for (const text of [
      ...[
        'script type="text/plain"',
        "script",
        "script src",
        "style",
        "xmp",
        "iframe",
        "noembed",
      ].map((a) => `<${a}>${tag}</${a.split(" ")[0]}>`),
      `<!-- ${tag} -->`,
      `<select>${tag}</select>`,
      `<svg><script><![CDATA[${tag}]]></script></svg>`,
      `<svg><script><!-- ${tag} --></script></svg>`,
    ]) {
      for (const context of [undefined, "page"] as const) {
        expect(found(text + link, context), text).toEqual([[raw], beside, last])
      }
    }
    for (const text of [
      inXml(`<script><![CDATA[${tag}]]></script>${link}`),
      inXml(`<script><!-- ${tag} --></script>${link}`),
    ]) {
      expect(found(text), text).toEqual([[raw], beside, last])
    }
    // A page has already read the entities of its values, and a script reads none.
    for (const context of ["text", "script", undefined] as const) {
      expect(found(`f(\`${tag}\`)`, context)).toEqual([[raw], beside])
    }
    expect(found(tag, "text")).toEqual([[raw], beside])
    const bytes = Buffer.byteLength(raw + near)
    for (const limit of [bytes, bytes - 1]) {
      const page = urlPage()
      const read = inspectDataUrls({ count: 2, bytes: limit })
      const readAll = () => [
        ...writtenDataUrlsIn(`<script type="text/plain">${tag}</script>`, false, "page").flatMap(
          (one) => read(one, { writes: page })
        ),
        ...writtenDataUrlsIn(tag, true, "text").flatMap((one) => read(one, { shownBy: page })),
      ]
      if (limit === bytes) expect(readAll()).toEqual([Buffer.from("beside")])
      else expect(readAll).toThrow(DATA_URL_PROBLEM)
    }
    // The page in an attribute has its own elements.
    const written = (html: string) =>
      html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (html: string) => `<iframe srcdoc="${written(html)}"></iframe>${link}`
    // Its end has more levels in the bytes of the mother page, and is the one that the page inside gives.
    expect(found(frame(tag))).toEqual([[url, "Hello world"], beside, last])
    expect(found(tag, "page")).toEqual([[url, "Hello world"], beside])
    expect(found(frame(`<script type="text/plain">${tag}</script>`))).toEqual([
      [written(raw)],
      beside,
      last,
    ])
    expect(found(`<p data-a="${written(tag)}"></p>${link}`)).toEqual([[written(raw)], beside, last])
  })

  it("charges once a URL that an entity ends in a text or in the page of an attribute", () => {
    const url = "data:text/plain;base64,SGVsbG8gd29ybGQ="
    const near = "data:,beside"
    const raw = `${url}&apos; /* note */) /* rest `
    const css = `a:url(' ${raw}') /* end */`
    const written = (html: string) =>
      html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (html: string) => `<iframe srcdoc="${written(html)}"></iframe>`
    const inData = (html: string) => `<script type="text/plain">${html}</script>`
    const links = (length: number) =>
      Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
    /** As the readers of a page do: its bytes, each page in an attribute and what the last one shows. */
    const readAll = (
      pages: readonly string[],
      value: string,
      read: ReturnType<typeof inspectDataUrls>
    ) => {
      const decoded: string[] = []
      let shownBy: ReturnType<typeof urlPage> | undefined
      for (const html of pages) {
        const page = urlPage()
        for (const one of writtenDataUrlsIn(html, shownBy !== undefined, "page")) {
          const place = shownBy ? { shownBy, writes: page } : { writes: page }
          decoded.push(...read(one, place).map(String))
        }
        shownBy = page
      }
      for (const one of writtenDataUrlsIn(value, true, "text")) {
        decoded.push(...read(one, shownBy ? { shownBy } : {}).map(String))
      }
      return decoded.filter((text) => !/^f\d+$/.test(text))
    }
    const [tag, text] = [`<p style="${css}"></p>`, `<p>${css}</p>`]
    const shown = css.replaceAll("&apos;", "'")
    for (const [pages, value, original, expected] of [
      [[tag], shown, url, ["Hello world"]],
      [[text], shown, url, ["Hello world"]],
      [[`a<b>c</b>${css}`], shown, url, ["Hello world"]],
      [[`<svg><text>${css}</text></svg>`], shown, url, ["Hello world"]],
      [[frame(tag), tag], shown, url, ["Hello world"]],
      [[frame(text), text], shown, url, ["Hello world"]],
      [[frame(css), css], shown, url, ["Hello world"]],
      [[frame(frame(tag)), frame(tag), tag], shown, url, ["Hello world"]],
      [
        [frame(frame(frame(text))), frame(frame(text)), frame(text), text],
        shown,
        url,
        ["Hello world"],
      ],
      [[inData(css)], css, raw, []],
      [[frame(inData(tag)), inData(tag)], tag, written(raw), []],
    ] as const) {
      const [first = "", ...others] = pages
      const readWith = (count: number, limits?: Parameters<typeof inspectDataUrls>[0]) =>
        readAll([links(count) + first, ...others], value, inspectDataUrls(limits ?? SMALL))
      expect(readWith(SMALL.count - 1), first).toEqual(expected)
      expect(() => readWith(SMALL.count), first).toThrow(DATA_URL_PROBLEM)
      const bytes = Buffer.byteLength(original)
      expect(readWith(0, { count: 1, bytes }), first).toEqual(expected)
      expect(() => readWith(0, { count: 1, bytes: bytes - 1 }), first).toThrow(DATA_URL_PROBLEM)
      // One beside it has its own cost, and another spelling in the bytes too.
      const link = `<a href="${near}">a</a>`
      const nearby = readAll(
        [links(SMALL.count - 2) + first + link, ...others],
        value,
        inspectDataUrls(SMALL)
      )
      expect(nearby, first).toEqual([...expected, "beside"])
      expect(() =>
        readAll([links(SMALL.count - 1) + first + link, ...others], value, inspectDataUrls(SMALL))
      ).toThrow(DATA_URL_PROBLEM)
      const twice = `${first}<a href="data&colon;${url.slice(5)}">a</a>`
      expect(() =>
        readAll([links(SMALL.count - 1) + twice, ...others], value, inspectDataUrls(SMALL))
      ).toThrow(DATA_URL_PROBLEM)
    }
    // The fragment, and a scheme with an escape of CSS, keep their place in the mother page.
    for (const one of [`${url}#a data:,b`, url.replace("data:", String.raw`\64 ata:`)]) {
      const inner = `<p style="a:url(' ${one}&apos; /* note */) /* rest ') /* end */"></p>`
      const found = writtenDataUrlsIn(
        frame(inner) + `<a href=" ${near}" title='b'>c</a>`,
        false,
        "page"
      )
      expect(found.map(({ original }) => original)).toEqual([one, near])
      expect(found.flatMap((each) => inspectDataUrls()(each).map(String))).toEqual([
        "Hello world",
        "beside",
      ])
    }
  })

  it("charges only the bytes of a URL whose quote is data in them and its end in what the page shows", () => {
    const url = "data:text/plain;base64,SGVsbG8gd29ybGQ="
    const written = (html: string) =>
      html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (html: string) => `<iframe srcdoc="${written(html)}"></iframe>`
    const links = (length: number) =>
      Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
    type Limits = Parameters<typeof inspectDataUrls>[0]
    type Step = readonly [text: string, place: UrlPlace, context?: "page" | "script" | "text"]
    const readAll = (steps: readonly Step[], limits?: Limits) => {
      const read = inspectDataUrls(limits ?? SMALL)
      return steps
        .flatMap(([text, place, context]) =>
          writtenDataUrlsIn(text, place.shownBy !== undefined, context).flatMap((one) =>
            read(one, place).map(String)
          )
        )
        .filter((text) => !/^f\d+$/.test(text))
    }
    const stepsOf = (pages: readonly string[], value: string): Step[] => {
      const all = pages.map(() => urlPage())
      return [...pages, value].map((text, index): Step => {
        const [shownBy, writes] = [all[index - 1], all[index]]
        const place = { ...(shownBy && { shownBy }), ...(writes && { writes }) }
        return [text, place, writes ? "page" : "text"]
      })
    }
    for (const [css, original] of [
      [`a:url(' ${url}&apos; ')`, `${url}&apos; `],
      [`a:url(' ${url}&#39; ' /* e */)`, `${url}&#39; `],
      [`a:url(' ${url}&apos; /* n ') /* e */`, `${url}&apos; /* n `],
      [`a:url(' ${url}&apos;#f ') /* e */`, `${url}&apos;#f `],
      [`a:url(' ${url}&#x27; !')`, `${url}&#x27; !`],
      [`a:url('${url}&apos; ')`, `${url}&apos; `],
      [`a: ' ${url}&apos; b'`, `${url}&apos; b`],
    ] as const) {
      const shown = css.replaceAll(/&apos;|&#39;|&#x27;/g, "'")
      for (const html of [
        `<p style="${css}"></p>`,
        `<p>${css}</p>`,
        `<textarea>${css}</textarea>`,
      ]) {
        let pages = [html]
        let spelling: string = original
        for (let level = 0; level < 4; level += 1) {
          const [first = "", ...others] = pages
          const steps = (before: string, after = "") =>
            stepsOf([before + first + after, ...others], shown)
          expect(readAll(steps(links(SMALL.count - 1))), first).toEqual(["Hello world"])
          expect(() => readAll(steps(links(SMALL.count))), first).toThrow(DATA_URL_PROBLEM)
          const bytes = Buffer.byteLength(spelling)
          expect(readAll(steps(""), { count: 1, bytes }), first).toEqual(["Hello world"])
          expect(() => readAll(steps(""), { count: 1, bytes: bytes - 1 })).toThrow(DATA_URL_PROBLEM)
          // The same spelling that the page shows is another URL when its bytes have it by itself.
          const beside = steps("", `<a href="${url}">a</a>`)
          expect(readAll(beside, { count: 2, bytes: 1e6 }), first).toEqual(["Hello world"])
          const again = steps("", `<a href="${url}">a</a>`)
          expect(() => readAll(again, { count: 1, bytes: 1e6 }), first).toThrow(DATA_URL_PROBLEM)
          pages = [frame(first), ...pages]
          spelling = written(spelling)
        }
        // What is shown can also come first, and only its own page explains it.
        const own = stepsOf([html], shown)
        expect(readAll(own.toReversed(), { count: 1, bytes: 1e6 }), html).toEqual(["Hello world"])
        for (const shownBy of [urlPage(), undefined]) {
          const apart: Step[] = [[html, { writes: urlPage() }, "page"]]
          apart.push([shown, shownBy ? { shownBy } : {}, "text"])
          expect(() => readAll(apart, { count: 1, bytes: 1e6 }), html).toThrow(DATA_URL_PROBLEM)
          expect(readAll(apart, { count: 2, bytes: 1e6 }), html).toEqual(["Hello world"])
        }
      }
    }
    // The entity can also be only before the URL.
    for (const css of [String.raw`\&apos;data:,b\x27;`, String.raw`#&#39; \&apos;data:,b\x27`]) {
      for (const html of [`<p>${css}</p>`, `<p title="${css}"></p>`]) {
        const shown = css.replaceAll(/&apos;|&#39;/g, "'")
        expect(() => readAll(stepsOf([html], shown), { count: 1, bytes: 1e6 }), html).not.toThrow()
      }
    }
    // Another URL starts in another place, so the first one does not explain it.
    const two = `<p>a: ' data:,a&apos; &apos;data:,b&apos; '</p>`
    const shownTwo = two.slice(3, -4).replaceAll("&apos;", "'")
    const all = { count: 2, bytes: 1e6 }
    expect(readAll(stepsOf([two], shownTwo), all)).toEqual(expect.arrayContaining(["a", "b"]))
    expect(() => readAll(stepsOf([two], shownTwo), { ...all, count: 1 })).toThrow(DATA_URL_PROBLEM)
    // Nothing else reads an entity: there, what would be before it is another URL.
    for (const [open, close] of [
      ["<script>", "</script>"],
      ["<style>", "</style>"],
      ["<!--", "-->"],
      ["<svg><![CDATA[", "]]></svg>"],
    ] as const) {
      const html = `${open}a: ' data:,a&apos; b'${close}`
      expect(() => readAll(stepsOf([html], "data:,a"), { count: 1, bytes: 1e6 }), html).toThrow(
        DATA_URL_PROBLEM
      )
    }
  })

  it("charges once the longest that the bytes write of a URL that its page shows longer", () => {
    const written = (html: string) =>
      html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (html: string) => `<iframe srcdoc="${written(html)}"></iframe>`
    const links = (length: number) =>
      Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
    type Step = readonly [text: string, place: UrlPlace, context: "page" | "script" | "text"]
    /** As the readers of a page do, and it only says what is not of the links. */
    const readAll = (steps: readonly Step[], limits?: Parameters<typeof inspectDataUrls>[0]) => {
      const read = inspectDataUrls(limits ?? SMALL)
      const decoded = steps.flatMap(([text, place, context]) =>
        writtenDataUrlsIn(text, place.shownBy !== undefined, context).flatMap((one) =>
          read(one, place).map(String)
        )
      )
      return decoded.filter((text) => !/^f\d+$/.test(text))
    }
    const stepsOf = (pages: readonly string[], value: string, last: "script" | "text"): Step[] => {
      const all = pages.map(() => urlPage())
      return [...pages, value].map((text, index): Step => {
        const [shownBy, writes] = [all[index - 1], all[index]]
        const place = { ...(shownBy && { shownBy }), ...(writes && { writes }) }
        return [text, place, writes ? "page" : last]
      })
    }
    for (const [html, value, cost, last] of [
      ["<p>data:,a b</p>", "data:,a b", "data:,a b"],
      ["<p> data:,a\r\nb\rc</p>", " data:,a\nb\nc", "data:,a\r\nb\rc"],
      ["<p>data:,a &amp;b&apos;</p>", "data:,a &b'", "data:,a &amp;b&apos;"],
      ["<p>data:,a#f g</p>", "data:,a#f g", "data:,a#f g"],
      ["<p>data:,a url(b)</p>", "data:,a url(b)", "data:,a url(b)"],
      ["<textarea>data:,a b</textarea>", "data:,a b", "data:,a b"],
      ["<style>data:,a &amp; b</style>", "data:,a &amp; b", "data:,a &amp; b"],
      ["<script type=text/plain>data:,a b</script>", "data:,a b", "data:,a b"],
      ["<script>data:,a b</script>", "data:,a b", "data:,a b", "script"],
      ["<svg><![CDATA[data:,a b]]></svg>", "data:,a b", "data:,a b"],
      [String.raw`<p title="\&apos;data:,a&amp;b c\x27"></p>`, String.raw`\'data:,a&b c\x27`, ""],
    ] as const) {
      let pages: string[] = [html]
      let spelling: string = cost
      for (let level = 0; level < 4; level += 1) {
        const [first = "", ...others] = pages
        const steps = (before: string, after = "") =>
          stepsOf([before + first + after, ...others], value, last ?? "text")
        expect(() => readAll(steps(links(SMALL.count - 1))), first).not.toThrow()
        expect(() => readAll(steps(links(SMALL.count))), first).toThrow(DATA_URL_PROBLEM)
        // Each one that is by itself in the bytes has its own cost, also the shorter one.
        for (const beside of ["data:,a", "data:,z"]) {
          const link = `<a href="${beside}">a</a>`
          expect(() => readAll(steps(links(SMALL.count - 2), link)), first).not.toThrow()
          expect(() => readAll(steps(links(SMALL.count - 1), link)), first).toThrow(
            DATA_URL_PROBLEM
          )
        }
        const bytes = Buffer.byteLength(spelling)
        if (cost !== "") {
          expect(() => readAll(steps(""), { count: 1, bytes }), first).not.toThrow()
          expect(() => readAll(steps(""), { count: 1, bytes: bytes - 1 })).toThrow(DATA_URL_PROBLEM)
        }
        if (level < 2) {
          const reversed = steps("").toReversed()
          expect(() => readAll(reversed, { count: 1, bytes: 1e6 }), first).not.toThrow()
        }
        pages = [frame(first), ...pages]
        spelling = written(spelling)
      }
      const apart: Step[] = [
        [html, { writes: urlPage() }, "page"],
        [value, { shownBy: urlPage() }, last ?? "text"],
      ]
      // Another page explains nothing, but the same spelling has a single cost in all of an inspection.
      const count = cost === value ? 1 : 2
      expect(readAll(apart, { count, bytes: 1e6 }), html).toEqual(
        readAll(stepsOf([html], value, last ?? "text"))
      )
      if (count === 1) continue
      expect(() => readAll(apart, { count: 1, bytes: 1e6 }), html).toThrow(DATA_URL_PROBLEM)
    }
    // A URL that has all of its text does not hide that another one in it is shown shorter.
    for (const [text, count] of [
      [String.raw`\data:,b\&apos;`, 1],
      [String.raw`\data:,a#b&lt;`, 1],
      // What is shown has two ends here, and the shorter one is charged again: it only gets closer to the ceiling.
      [String.raw`data:,a&grave;&apos;\&#10;`, 2],
    ] as const) {
      for (const html of [`<p>${text}</p>`, `<p title="${text}"></p>`]) {
        const shown = text
          .replace("&apos;", "'")
          .replace("&lt;", "<")
          .replace("&grave;", "`")
          .replace("&#10;", "\n")
        const steps = stepsOf([html], shown, "text")
        const all = readAll(steps)
        expect(readAll(steps, { count, bytes: 99 }), html).toEqual(all)
        // Every reading of the bytes and of the value is there.
        const said = steps.flatMap(([one, place, context]) =>
          writtenDataUrlsIn(one, place.shownBy !== undefined, context).flatMap(({ readings }) =>
            readings.map((url) => String(dataBytes(url)))
          )
        )
        expect(new Set(all), html).toEqual(new Set(said))
      }
    }
    // Both are read, and the places of the bytes stay the same.
    const html = "<p>data:,a data:,b</p>"
    const urls = writtenDataUrlsIn(html, false, "page")
    expect(urls.map(({ original, start, end }) => [original, html.slice(start, end)])).toEqual([
      ["data:,a", "data:,a"],
      ["data:,b", "data:,b"],
    ])
    const inner = stepsOf([html], "data:,a data:,b", "text")
    expect(readAll(inner, { count: 2, bytes: 22 })).toEqual(["a", "b", "a data:,b"])
    expect(() =>
      readAll(stepsOf([html], "data:,a data:,b", "text"), { count: 1, bytes: 99 })
    ).toThrow(DATA_URL_PROBLEM)
  })

  it("charges once a URL whose first letter can have an escape, with its backslash", () => {
    const written = (html: string) =>
      html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (html: string) => `<iframe srcdoc="${written(html)}"></iframe>`
    const links = (length: number) =>
      Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
    type Step = readonly [text: string, place: UrlPlace, context?: "page" | "script" | "text"]
    const readAll = (steps: readonly Step[], limits?: Parameters<typeof inspectDataUrls>[0]) => {
      const read = inspectDataUrls(limits ?? SMALL)
      const decoded = steps.flatMap(([text, place, context]) =>
        writtenDataUrlsIn(text, place.shownBy !== undefined, context).flatMap((one) =>
          read(one, place).map(String)
        )
      )
      return decoded.filter((text) => !/^f\d+$/.test(text))
    }
    const stepsOf = (pages: readonly string[], value: string, last: "script" | "text"): Step[] => {
      const all = pages.map(() => urlPage())
      return [...pages, value].map((text, index): Step => {
        const [shownBy, writes] = [all[index - 1], all[index]]
        const place = { ...(shownBy && { shownBy }), ...(writes && { writes }) }
        return [text, place, writes ? "page" : last]
      })
    }
    // Each one is a single URL, and its cost is written here by hand. In the page around it, a quote that an entity
    // writes is data, so the cost goes on up to the end that those bytes have.
    for (const [html, value, cost, last, around = cost] of [
      [String.raw`<p>\data:,a</p>`, String.raw`\data:,a`, String.raw`\data:,a`],
      [String.raw`<p>b \DATA:,a</p>`, String.raw`b \DATA:,a`, String.raw`\DATA:,a`],
      [String.raw`<p>\data:,a b</p>`, String.raw`\data:,a b`, String.raw`\data:,a b`],
      [String.raw`<p>\data:,a#b c</p>`, String.raw`\data:,a#b c`, String.raw`\data:,a#b c`],
      ["<p>\\data:,a\r\nb</p>", "\\data:,a\nb", "\\data:,a\r\nb"],
      [String.raw`<p>\data:,\x41</p>`, String.raw`\data:,\x41`, String.raw`\data:,\x41`],
      [String.raw`<p>\\\data:,a</p>`, String.raw`\\\data:,a`, String.raw`\data:,a`],
      [String.raw`<p>b \\data:,a</p>`, String.raw`b \\data:,a`, "data:,a"],
      [
        String.raw`<p title="\data:,a"></p>`,
        String.raw`\data:,a`,
        String.raw`\data:,a`,
        "text",
        String.raw`\data:,a"`,
      ],
      [
        String.raw`<style>a{b:url("\data:,a")}</style>`,
        String.raw`a{b:url("\data:,a")}`,
        String.raw`\data:,a`,
        "text",
        String.raw`\data:,a")}`,
      ],
      [
        String.raw`<script>f("\data:,a")</script>`,
        String.raw`f("\data:,a")`,
        String.raw`\data:,a`,
        "script",
        String.raw`\data:,a")`,
      ],
      // The page has only one reading after that quote, and the bytes around it have both.
      [
        String.raw`<p>&#39;\data:,a</p>`,
        String.raw`'\data:,a`,
        "data:,a",
        "text",
        String.raw`\data:,a`,
      ],
      // The backslash can be of an entity, and its place is the one of that entity.
      ["<p>&#92;data:,a</p>", String.raw`\data:,a`, "&#92;data:,a"],
    ] as readonly (readonly [string, string, string, ("script" | "text")?, string?])[]) {
      let pages: string[] = [html]
      let spelling: string = cost
      for (let level = 0; level < 4; level += 1) {
        const [first = "", ...others] = pages
        const steps = (before = "", after = "") =>
          stepsOf([before + first + after, ...others], value, last ?? "text")
        expect(() => readAll(steps(links(SMALL.count - 1))), first).not.toThrow()
        expect(() => readAll(steps(links(SMALL.count))), first).toThrow(DATA_URL_PROBLEM)
        const bytes = Buffer.byteLength(spelling)
        expect(() => readAll(steps(), { count: 1, bytes }), first).not.toThrow()
        expect(() => readAll(steps(), { count: 1, bytes: bytes - 1 }), first).toThrow(
          DATA_URL_PROBLEM
        )
        // What is shown can come first: it may have both readings until the bytes explain them, and never after.
        const later: Step = ['"data:,z"', {}]
        const reversed = [...steps().toReversed(), later]
        expect(() => readAll(reversed, { count: 2, bytes: 1e6 }), first).not.toThrow()
        // The same letters in another place of the bytes are another URL.
        const beside = `<a href="data:,a">b</a>`
        const count = spelling === "data:,a" ? 1 : 2
        expect(() => readAll(steps("", beside), { count, bytes: 1e6 }), first).not.toThrow()
        expect(() => readAll(steps("", beside), { count: count - 1, bytes: 1e6 }), first).toThrow(
          DATA_URL_PROBLEM
        )
        pages = [frame(first), ...pages]
        spelling = written(level === 0 ? around : spelling)
      }
    }
    // A file has the same two readings, each one in the place where it starts.
    const file = String.raw`f("\data:,\x41", "data:,b")`
    const urls = writtenDataUrlsIn(file)
    expect(urls.map(({ original, start, readings }) => [original, start, ...readings])).toEqual([
      [String.raw`\data:,\x41`, 3, "data:,A"],
      [String.raw`data:,\x41`, 4, String.raw`data:,\x41`],
      ["data:,b", 18, "data:,b"],
    ])
    const limits = { count: 2, bytes: 18 }
    expect(readAll([[file, {}]], limits).toSorted()).toEqual(["A", String.raw`\x41`, "b"])
    for (const less of [{ count: 1 }, { bytes: 17 }]) {
      expect(() => readAll([[file, {}]], { ...limits, ...less })).toThrow(DATA_URL_PROBLEM)
    }
  })

  it("gives each URL of the source of a map one entry, with all its readings", () => {
    const mapOf = (source: string) =>
      Buffer.from(JSON.stringify({ version: 3, sources: [], sourcesContent: [source] }))
    const inspect = (source: string, limits?: Parameters<typeof inspectSourceMaps>[1]) => {
      const seen: string[] = []
      inspectSourceMaps((text) => seen.push(text), limits).serialized(mapOf(source))
      return seen
    }
    // The map and its source have an entry each, and the URLs come after them.
    for (const [source, count] of [
      ['"data:,a"', 1],
      [String.raw`"\data:,a"`, 1],
      [String.raw`"\\data:,a"`, 1],
      [String.raw`"\data:,\x41"`, 1],
      ['"data:,a" "data:,a"', 2],
      [String.raw`"\data:,a" "\data:,a"`, 2],
      [String.raw`"\data:,a" "data:,a"`, 2],
    ] as const) {
      const limits = { depth: 12, bytes: 1e6, branches: 2 + count }
      expect(() => inspect(source, limits), source).not.toThrow()
      expect(() => inspect(source, { ...limits, branches: 1 + count }), source).toThrow(
        SOURCE_MAP_PROBLEM
      )
    }
    const urls = Array.from({ length: 8189 }, (_, index) => `"data:,f${index}"`).join(" ")
    expect(() => inspect(String.raw`${urls} "\data:,a"`)).not.toThrow()
    expect(() => inspect(String.raw`${urls} "\data:,a" "data:,a"`)).toThrow(SOURCE_MAP_PROBLEM)
    // The bytes are of the map, its source, the URL with its backslash and the data of each different reading.
    for (const [source, size, data] of [
      [String.raw`"\data:,\x41"`, 13 + 11 + 4 + 1, ["A", String.raw`\x41`]],
      [String.raw`"\data:,a"`, 10 + 8 + 1, ["a"]],
      ['"data:,a" "data:,a"', 19 + 2 * (7 + 1), ["a"]],
    ] as const) {
      const bytes = mapOf(source).length + size
      const limits = { depth: 12, bytes, branches: 4 }
      expect(inspect(source, limits), source).toEqual(expect.arrayContaining([...data]))
      expect(() => inspect(source, { ...limits, bytes: bytes - 1 }), source).toThrow(
        SOURCE_MAP_PROBLEM
      )
    }
  })

  it("charges the fragment of a URL with it only when the page inside proves it", () => {
    const written = (html: string) =>
      html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (html: string) => `<iframe srcdoc="${written(html)}"></iframe>`
    const readAll = (
      pages: readonly string[],
      value: string,
      limits?: Parameters<typeof inspectDataUrls>[0]
    ) => {
      const read = inspectDataUrls(limits ?? SMALL)
      const all = pages.map(() => urlPage())
      return [...pages, value].flatMap((text, index) => {
        const [shownBy, writes] = [all[index - 1], all[index]]
        const place = { ...(shownBy && { shownBy }), ...(writes && { writes }) }
        return writtenDataUrlsIn(text, index > 0, writes ? "page" : "text").flatMap((one) =>
          read(one, place).map(String)
        )
      })
    }
    const links = (length: number) =>
      Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
    for (const [html, value, count] of [
      ["<p>data:,a#f data:,b</p>", "data:,a#f data:,b", 1],
      ["<p>data:,a&num;f data:,b data:,d</p>", "data:,a#f data:,b data:,d", 1],
      [String.raw`<p>data:,a#f \data:,b</p>`, String.raw`data:,a#f \data:,b`, 1],
      ["<style>&apos;data:,g#h\ndata:,b&#39;</style>", "&apos;data:,g#h\ndata:,b&#39;", 1],
      // The bytes around the page do not find the scheme that has two levels of entities.
      ["<p>data&colon;,c#data:,e</p>", "data:,c#data:,e", 1],
      // Without that proof, each one is a URL.
      ["<p>data:,a data:,b</p>", "data:,a data:,b", 2],
      ["<p>see data:,a#f data:,b</p>", "see data:,a#f data:,b", 2],
      ["<style>x data:,g&num;h data:,b</style>", "x data:,g&num;h data:,b", 2],
      // The sign of an entity starts no fragment.
      [String.raw`<style>&#100;ata:,d /*\data:,e</style>`, String.raw`&#100;ata:,d /*\data:,e`, 2],
      ["<style>&#x64;ata:,d data:,b</style>", "&#x64;ata:,d data:,b", 2],
      ["<p>&#100;ata:,d data:,b</p>", "data:,d data:,b", 2],
      ["<p>&#100;ata:,d#f data:,b</p>", "data:,d#f data:,b", 1],
      // Without a digit there is no entity, and the sign is the one of a fragment.
      ["<p>data:,a&#f data:,b</p>", "data:,a&#f data:,b", 1],
      ["<p>data:,a&amp;#f data:,b</p>", "data:,a&#f data:,b", 1],
      ["<p>data:,a&#xg data:,b</p>", "data:,a&#xg data:,b", 1],
      ['<p title="data:,a&#f data:,b"></p>', "data:,a&#f data:,b", 1],
      ["<style>data:,a&#f data:,b</style>", "data:,a&#f data:,b", 1],
      ["<p>see data:,a&#f data:,b</p>", "see data:,a&#f data:,b", 2],
      // The page decodes an entity once: this one is a letter.
      ["<p>data:,a&#100; data:,b</p>", "data:,ad data:,b", 2],
      ["<p>data:,a&#x64; data:,b</p>", "data:,ad data:,b", 2],
      ["<p>data:,a&#100 data:,b</p>", "data:,ad data:,b", 2],
      // What is left after that is text, with a literal sign.
      ["<p>data:,a&amp;#100; data:,b</p>", "data:,a&#100; data:,b", 1],
      ["<p>data:,a&amp;#x64; data:,b</p>", "data:,a&#x64; data:,b", 1],
      ["<p>data:,a&amp;#100 data:,b</p>", "data:,a&#100 data:,b", 1],
      ["<p>data:,a&#38;#x64 data:,b</p>", "data:,a&#x64 data:,b", 1],
      ["<p>see data:,a&amp;#100; data:,b</p>", "see data:,a&#100; data:,b", 2],
      // The text of a style has no entity.
      ["<style>data:,a&#100; data:,b</style>", "data:,a&#100; data:,b", 1],
      ["<style>data:,a&amp;#x64 data:,b</style>", "data:,a&amp;#x64 data:,b", 1],
      // A scheme that still has one is only a URL after another decoding, and that one takes the sign too.
      ["<p>&amp;#100;ata:,d data:,b</p>", "&#100;ata:,d data:,b", 2],
      ["<p>data&amp;#58;,a&amp;#100; data:,b</p>", "data&#58;,a&#100; data:,b", 2],
      // A literal ampersand in a whole header changes nothing.
      [
        "<p>data:text/plain;x=a&amp;b,ok&amp;#100; data:,b</p>",
        ...(["data:text/plain;x=a&b,ok&#100; data:,b", 1] as const),
      ],
      [
        "<p>data:text/plain;x=a&amp;b,ok&#100; data:,b</p>",
        ...(["data:text/plain;x=a&b,okd data:,b", 2] as const),
      ],
      [
        "<style>data:text/plain;x=a&b,ok&#100; data:,b</style>",
        ...(["data:text/plain;x=a&b,ok&#100; data:,b", 1] as const),
      ],
      // A comma that is still an entity ends no header, nor does one that comes after the sign.
      [
        "<p>data:text/plain&amp;comma;ok&amp;#100; data:,b</p>",
        ...(["data:text/plain&comma;ok&#100; data:,b", 2] as const),
      ],
      [
        "<p>data:text/plain&amp;#44;ok,z&amp;#100; data:,b</p>",
        ...(["data:text/plain&#44;ok,z&#100; data:,b", 2] as const),
      ],
      // The only reading of these escapes takes the entity too, and no sign is left.
      [
        String.raw`<p>d\x61ta:,e&amp;#100; z\data:,b</p>`,
        ...([String.raw`d\x61ta:,e&#100; z\data:,b`, 2] as const),
      ],
    ] as const) {
      const beside = '<a href="data:,c">c</a>'
      let pages: string[] = [html + beside]
      for (let level = 0; level < 4; level += 1) {
        const [first = "", ...others] = pages
        const filled = (length: number) => [links(length) + first, ...others]
        expect(() => readAll(filled(SMALL.count - 1 - count), value), first).not.toThrow()
        expect(() => readAll(filled(SMALL.count - count), value), first).toThrow(DATA_URL_PROBLEM)
        const limits = { count: count + 1, bytes: 1e6 }
        expect(readAll(pages, value, limits), first).toContain("c")
        // The same letters outside that fragment are another URL.
        const again = [first + '<a href="data:,b">b</a><a href="data:,e">e</a>', ...others]
        expect(() => readAll(again, value, { ...limits, count: 2 }), first).toThrow(
          DATA_URL_PROBLEM
        )
        pages = [frame(first), ...pages]
      }
    }
    // What the fragment says is still read.
    expect(readAll(["<p>data:,a#f data:,b</p>"], "data:,a#f data:,b")).toEqual(
      expect.arrayContaining(["a", "b"])
    )
  })

  it("charges each URL of a page in an attribute that starts as a URL", () => {
    type Page = readonly [html: string, values: readonly string[], inner?: readonly Page[]]
    const written = (html: string) =>
      html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (html: string) => `<iframe srcdoc="${written(html)}"></iframe>`
    const around = (page: Page): Page => [frame(page[0]), [], [page]]
    const links = (length: number) =>
      Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
    const readAll = (page: Page, limits?: Parameters<typeof inspectDataUrls>[0]) => {
      const read = inspectDataUrls(limits ?? SMALL)
      const decoded: string[] = []
      const visit = ([html, values, inner = []]: Page, shownBy?: UrlPlace["shownBy"]) => {
        const writes = urlPage()
        for (const one of writtenDataUrlsIn(html, shownBy !== undefined, "page")) {
          expect(html.slice(one.start, one.end)).toBe(one.original)
          decoded.push(...read(one, { ...(shownBy && { shownBy }), writes }).map(String))
        }
        for (const value of values) {
          for (const one of writtenDataUrlsIn(value, true, "text")) {
            decoded.push(...read(one, { shownBy: writes }).map(String))
          }
        }
        for (const one of inner) visit(one, writes)
      }
      visit(page)
      return decoded
    }
    const nested: Page = ["data:,c <p title='data:,d'></p>", ["data:,c ", "data:,d"]]
    const escaped: Page = [String.raw`x <p>\ \data:,c</p>`, ["x ", String.raw`\ \data:,c`]]
    for (const [page, count, said] of [
      [["data:,a#f <p title='data:,b'></p>", ["data:,a#f ", "data:,b"]], 2, ["a", "b"]],
      [["data:,a <p title='data:,b'></p>", ["data:,a ", "data:,b"]], 2, ["a", "b"]],
      [[" data:,a <p title='data:,b'></p>", ["data:,a ", "data:,b"]], 2, ["a", "b"]],
      [["data:,a<p>data:,b</p><p>data:,c</p>", ["data:,a", "data:,b", "data:,c"]], 3, ["b", "c"]],
      [
        ['data:,a&amp;e <p title="data:,b&amp;d"></p>', ["data:,a&e ", "data:,b&d"]],
        ...([2, ["a&e", "b&d"]] as const),
      ],
      [["data:,a<!-- data:,b -->", ["data:,a"]], 2, ["a", "b"]],
      // The attribute reads the escape further than the page does, and both readings are still one.
      [
        [String.raw`data:,a <p>\ \data:,b</p>`, ["data:,a ", String.raw`\ \data:,b`]],
        ...([2, ["a", "b"]] as const),
      ],
      // The fragment of the first one ends with its text, and what is in it has no other cost.
      [["data:,a#f data:,b<p>z</p>", ["data:,a#f data:,b"]], 1, ["a", "b"]],
      [["data:,a data:,b<p>z</p>", ["data:,a data:,b"]], 2, ["a", "b"]],
      // The same letters in another place are another URL.
      [["data:,a<p title='data:,a'></p>", ["data:,a", "data:,a"]], 2, ["a"]],
      // Without markup, all of it is only a text.
      [["data:,a data:,b", ["data:,a data:,b"]], 1, ["a data:,b"]],
      [[`data:,a ${frame(nested[0])}`, ["data:,a "], [nested]], 3, ["a", "c", "d"]],
      [[`data:,a ${frame(escaped[0])}`, ["data:,a "], [escaped]], 2, ["a", "c"]],
    ] as const satisfies readonly (readonly [Page, number, readonly string[]])[]) {
      let outer = around(page)
      for (let level = 1; level < 4; level += 1) {
        const [html, values, inner] = outer
        const beside = (before: string, after = ""): Page => [before + html + after, values, inner]
        expect(readAll(beside(links(SMALL.count - count))), html).toEqual(
          expect.arrayContaining([...said])
        )
        expect(() => readAll(beside(links(SMALL.count + 1 - count))), html).toThrow(
          DATA_URL_PROBLEM
        )
        // What is outside of the attribute has its own cost, also with the letters of its first URL.
        const other = beside("", '<a href="data:,y">y</a><a href="data:,z#f">z</a>')
        expect(() => readAll(other, { count: count + 2, bytes: 1e6 }), html).not.toThrow()
        expect(() => readAll(other, { count: count + 1, bytes: 1e6 }), html).toThrow(
          DATA_URL_PROBLEM
        )
        outer = around(outer)
      }
    }
    // The whole attribute is read, so it is charged in whole before that: 45 bytes, and 7 of the other one.
    const html = `<iframe srcdoc="data:,a#f &lt;p title='data:,b'&gt;&lt;/p&gt;"></iframe>`
    const page: Page = [
      html,
      [],
      [["data:,a#f <p title='data:,b'></p>", ["data:,a#f ", "data:,b"]]],
    ]
    expect(() => readAll(page, { count: 2, bytes: 52 })).not.toThrow()
    expect(() => readAll(page, { count: 2, bytes: 51 })).toThrow(DATA_URL_PROBLEM)
    expect(() => readAll(page, { count: 1, bytes: 52 })).toThrow(DATA_URL_PROBLEM)
    const urls = writtenDataUrlsIn(html, false, "page")
    expect(urls.map(({ start, end }) => [start, end])).toEqual([
      [16, 61],
      [39, 46],
    ])
  })

  it("leaves no map of a page in an attribute that starts as a URL", () => {
    const written = (html: string) =>
      html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (html: string) => `<iframe srcdoc="${written(html)}"></iframe>`
    const mapOf = (text: string) =>
      `data:application/json;base64,${Buffer.from(text).toString("base64")}`
    const valid = mapOf(JSON.stringify({ version: 3, sources: [], mappings: "" }))
    for (const url of [valid, mapOf("no map")]) {
      const maps = inspectSourceMaps(() => undefined)
      for (const open of ["//", "/*"]) {
        const read = () => maps.inline(inlineMapsIn(`${open}# sourceMappingURL=${url}`))
        if (url === valid) expect(read).not.toThrow()
        else expect(read).toThrow(SOURCE_MAP_PROBLEM)
      }
      const line = (map: string) => `<script>a()//# sourceMappingURL=${map}\n</script>`
      const block = (map: string) => `<style>a{}/*# sourceMappingURL=${map} */</style>`
      const without = (html: string) => html.replaceAll(url, " ")
      const link = `<a href="data:,x#//# sourceMappingURL=${url}">b</a>`
      for (const start of ["data:,a#f ", "data:,a ", " data:,a&amp;b#f ", "x "]) {
        for (const directive of [line(url), block(url), line(url) + block(url)]) {
          const page = start + directive
          // The fragment of an attribute has no directive, in the same page or around it.
          let html = page + link
          let rest = without(page) + link
          for (let level = 0; level < 4; level += 1) {
            expect(maps.withoutRepresentedMaps(html), html).toBe(rest)
            expect(maps.withoutRepresentedMaps(link + html + link), html).toBe(link + rest + link)
            html = frame(html)
            rest = frame(rest)
          }
        }
      }
      // A comment of that page has no map, whatever it writes, before or after the real one.
      const comment = `<!-- /*# sourceMappingURL=${url} */ //# sourceMappingURL=${url} -->`
      for (const directive of [line, block]) {
        // Only three pages are read one inside of another.
        for (const [levels, write] of [
          [3, (map: string) => `data:,a#f ${comment}${directive(map)}`],
          [3, (map: string) => `data:,a#f ${directive(map)}${comment}`],
          [2, (map: string) => `data:,a#f ${frame(`x ${comment}${directive(map)}`)}`],
          [3, (map: string) => `x ${comment}${directive(map)}`],
          [3, (map: string) => `<p title="b">x</p>${directive(map)}${comment}${link}`],
          [2, (map: string) => `{ ${frame(`${directive(map)}${comment}${directive(map)}`)}`],
          // In a string, or in the text of an element, it is no comment of the page.
          [3, (map: string) => `<script>f("<!-- /*# sourceMappingURL=${map} */ -->")</script>`],
          [3, (map: string) => `<textarea><!-- /*# sourceMappingURL=${map} */ --></textarea>`],
          // The loose quotes of a text make no fragment around a real directive.
          [3, (map: string) => `x " data:,a#f ${directive(map)}"${link}`],
          [3, (map: string) => `x <p>' data:,a#f</p>${directive(map)}<p>'</p>${link}`],
          [3, (map: string) => `x "data:,a#f" " ${directive(map)}"${comment}`],
          // However it starts, it is a page for who reads it as one.
          [3, (map: string) => `{"sourcesContent": ${comment}${directive(map)}`],
          [3, (map: string) => `{"sections": ${directive(map)}${comment}`],
          [3, (map: string) => `{"sourcesContent":["${comment}${directive(map)}"]}`],
        ] as const) {
          let [html, rest] = [write(url), write(" ")]
          for (let level = 0; level <= levels; level += 1) {
            expect(maps.withoutRepresentedMaps(html, "page"), html).toBe(rest)
            html = frame(html)
            rest = frame(rest)
          }
        }
      }
      // Who does not tell that it is a page has the text as before, as the JSON of a map, also when it is broken.
      const copies = (map: string) => `x <!-- ${block(map)} -->${block(map)}`
      const source = (map: string) => JSON.stringify({ version: 3, sourcesContent: [copies(map)] })
      for (const write of [copies, source, (map: string) => source(map).slice(0, -1)]) {
        expect(maps.withoutRepresentedMaps(write(url))).toBe(write(" "))
      }
      const framed = (map: string) => frame(`data:,a#f ${line(map)}`)
      for (const start of ["<svg></svg>", '<?xml version="1.0"?>', "a\0"]) {
        expect(maps.withoutRepresentedMaps(start + framed(url)), start).toBe(start + framed(" "))
      }
      const drawn = `<svg>${framed(url)}</svg>`
      expect(maps.withoutRepresentedMaps(drawn)).toBe(drawn)
      // Another map was not inspected, so it stays. So does a fragment that only looks like a directive.
      for (const text of [
        line(mapOf("another one")),
        `<script>a("sourceMappingURL=${url}")</script>`,
        `<p title="data:,c#sourceMappingURL=${url}"></p>`,
      ]) {
        const html = frame(`data:,a#f ${text}`)
        expect(maps.withoutRepresentedMaps(html), html).toBe(html)
      }
    }
  })

  it("recognizes static literals after ASI and leaves member tags uninterpreted", () => {
    const url = "data:text/plain;base64,SGVsbG8gd29ybGQ="
    const neighbor = "data:,beside"
    const direct = String.raw`${url}\" /* note */) /* rest `
    const literal = `\`a{b:url(" ${direct}") /* end */;c:url(${neighbor})}\``
    const found = (code: string) =>
      writtenDataUrlsIn(code).map((one) => [one.original, ...inspectDataUrls()(one).map(String)])
    const beside = [neighbor, "beside"]
    for (const line of ["\n", "\r\n", "\r", "\u2028", "\u2029"]) {
      for (const gap of [line, ` // before${line}`, ` /* before${line}*/ `]) {
        expect(found(`const n = 1${gap}const css = ${literal}`)).toEqual([
          [url, "Hello world"],
          beside,
        ])
      }
    }
    expect(found(`const n = [1, 2]\ncss = ${literal}`)).toEqual([[url, "Hello world"], beside])
    for (const declaration of ["const", "var"]) {
      expect(found(`let n = 1\nn++ /* before\n*/ ${declaration} css = ${literal}`)).toEqual([
        [url, "Hello world"],
        beside,
      ])
      expect(found(`<script>let n = 1\nn--\n${declaration} css = ${literal}</script>`)).toEqual([
        [url, "Hello world"],
        beside,
      ])
    }
    expect(found(`a{--example:one\nf(${literal})}`)).toEqual([[direct], beside])
    expect(found(`<script>function f(){return /* explanation */ ${literal}}</script>`)).toEqual([
      [url, "Hello world"],
      beside,
    ])
    for (const member of [
      "tags.return",
      "tags./* property */return",
      "tags\n.return",
      "tags['return']",
    ]) {
      expect(found(`<script>tags.return = String.raw; ${member}\n${literal};</script>`)).toEqual([
        [direct],
        beside,
      ])
    }
    for (const name of ["await", "yield", "async", "let", "of"]) {
      for (const gap of ["", " /* between */\n"]) {
        const code = `<script>var ${name} = String.raw; const css = ${name}${gap}${literal};</script>`
        expect(found(code), code).toEqual([[direct], beside])
      }
    }
    // Neither the neighboring property nor a declaration-like token inside a comment proves a literal.
    expect(found(`<script>tags.\nconst${literal};</script>`)).toEqual([[direct], beside])
    expect(found(`<script>// return ${literal}\n</script>`)).toEqual([[direct], beside])
  })

  it("shares a chain of CSS comments without accepting broken endings", () => {
    const url = String.raw`\64 ata:,a`
    const neighbor = "data:,beside"
    const count = 32
    const prefix = `/* ${`url("${url}" /* `.repeat(count)}*/${" ".repeat(256)}${"/* short */ ".repeat(count)}`
    const found = (suffix: string) => {
      const read = inspectDataUrls({ count: 2, bytes: Buffer.byteLength(url + neighbor) })
      return writtenDataUrlsIn(`${prefix}${suffix}\0 "${neighbor}"`).map((one) => [
        one.original,
        ...read(one).map(String),
      ])
    }
    expect(found(")")).toEqual([
      [url, "a"],
      ...Array.from({ length: count - 1 }, () => [url]),
      [neighbor, "beside"],
    ])
    for (const suffix of ["x)", "", "/* open"]) {
      expect(found(suffix)).toEqual([[neighbor, "beside"]])
    }
  })

  it("requires an inline JavaScript script element to prefer its literal's closing quote", () => {
    const url = "data:text/plain;base64,SGVsbG8gd29ybGQ="
    const neighbor = "data:,beside"
    const direct = String.raw`${url}\" /* note */) /* rest `
    const css = `a{b:url(" ${direct}") /* end */}`
    const body = `function f(){return \`${css}\`;} const nearby = "${neighbor}";`
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((one) => [
        text.slice(one.start, one.end),
        ...inspectDataUrls()(one).map(String),
      ])
    const beside = [neighbor, "beside"]
    for (const attributes of [
      "",
      " type",
      ' type="" language=VBScript',
      ' type=" &#x9;MoDuLe&#xA; "',
      " TYPE=APPLICATION/ECMASCRIPT",
      " type=text&sol;javascript1.5",
      " type=text/x-javascript",
      " language=JavaScript1.2",
      ' language=""',
      " language",
      " type=text/javascript type=text/plain",
      " data-type=text/plain data-src=/other.js data-language=VBScript",
      ` title="type='text/plain' src='/other.js'"`,
    ]) {
      const text = `<script${attributes}>${body}</script>`
      expect(found(text), text).toEqual([[url, "Hello world"], beside])
    }
    for (const attributes of [
      " type=text/plain",
      " type=application/json language=javascript",
      " type=importmap",
      " type=speculationrules",
      ' type="text/javascript; charset=utf-8"',
      ' type="&#160;module"',
      " type=text/plain type=text/javascript",
      " language=VBScript",
      ' language=" javascript "',
      " language=module",
      " src=/other.js",
      ' SRC="" type=module',
      " src",
    ]) {
      const text = `<script${attributes}>${body}</script>`
      expect(found(text), text).toEqual([[direct], beside])
    }
    expect(found(`<svg><script type="text/plain">${body}</script></svg>`)).toEqual([
      [direct],
      beside,
    ])
    expect(found(`const css = \`${css}\`;`)).toEqual([[url, "Hello world"]])
  })

  it("honors a value's supplied context without changing standalone files", () => {
    const url = "data:text/plain;base64,SGVsbG8gd29ybGQ="
    const original = String.raw`${url}\" /* note */) /* rest `
    const css = `a{b:url(" ${original}") /* end */}`
    const near = "data:,beside"
    const code = `const css = \`${css}\`; const nearby = "${near}";`
    const found = (text: string, context?: "script" | "text") =>
      writtenDataUrlsIn(text, true, context).map((one) => [
        text.slice(one.start, one.end),
        ...inspectDataUrls()(one).map(String),
      ])
    const data = [[original], [near, "beside"]]
    const script = [
      [url, "Hello world"],
      [near, "beside"],
    ]
    expect(found(code, "text")).toEqual(data)
    expect(found(code)).toEqual(script)
    expect(found(`<script type=module>${code}</script>`, "text")).toEqual(data)
    expect(found(`function f(){return \`${css}\`;} const nearby = "${near}";`, "script")).toEqual(
      script
    )
    const page = urlPage()
    const read = inspectDataUrls({ count: 2, bytes: Buffer.byteLength(original + near) })
    const bytes = writtenDataUrlsIn(`<script type=text/plain>${code}</script>`)
    const shown = writtenDataUrlsIn(code, true, "text")
    expect(bytes.flatMap((one) => read(one, { writes: page })).map(String)).toEqual(["beside"])
    expect(shown.flatMap((one) => read(one, { shownBy: page }))).toEqual([])

    const quoted = String.raw`${url}\' /* note */) /* rest `
    const child = `<script type=module>const css = \`a{b:url(' ${quoted}') /* end */}\`;</script>`
    const attribute = child.replaceAll("<", "&lt;")
    expect(found(`<p data-example="${attribute}"></p>`)).toEqual([[quoted]])
    expect(found(`<iframe title="${attribute}"></iframe>`)).toEqual([[quoted]])
    expect(found(`<iframe srcdoc="${attribute}"></iframe>`)).toEqual([[url, "Hello world"]])
  })

  it("takes only a real script of a page for one, and not the text of another block", () => {
    const url = "data:text/plain;base64,SGVsbG8gd29ybGQ="
    const near = "data:,beside"
    const raw = String.raw`${url}\' /* note */) /* rest `
    const code = `const css = \`a{b:url(' ${raw}') /* end */;c:url(${near})}\`;`
    const script = `<script type=module>${code}</script>`
    const frame = `<iframe srcdoc="${script.replaceAll("<", "&lt;")}"></iframe>`
    const found = (text: string, context?: "page") =>
      writtenDataUrlsIn(text, false, context).map((one) => [
        text.slice(one.start, one.end),
        ...inspectDataUrls()(one).map(String),
      ])
    const beside = [near, "beside"]
    for (const inside of [script, frame]) {
      for (const text of [
        ...["textarea", "title", "xmp", "iframe", "noembed", "noframes", "style"].map(
          (name) => `<p>a</p><${name}>${inside}</${name}>`
        ),
        `<p>a</p><TextArea a='>'>${inside}</textarea-b></TEXTAREA >`,
        `<p>a</p><textarea>${inside}`,
        `<p>a</p><plaintext>${inside}</plaintext>`,
        `<p>a</p><!-- ${inside} -->`,
        `<p>a</p><!-- ${inside}`,
        `<p>a</p><!a ${inside}`,
        `<p>a</p><?a ${inside}`,
        `<p>a</p ${inside}`,
        `<p ${inside}`,
        `<svg><title><textarea>${inside}</textarea></title></svg>`,
        `<p>a</p><svg><p><textarea></svg>${inside}</textarea>`,
      ]) {
        for (const context of [undefined, "page"] as const) {
          expect(found(text, context), text).toEqual([[raw], beside])
        }
      }
      for (const text of [
        inside,
        `<textarea>a</textarea>${inside}`,
        `<textarea><script></textarea>${inside}`,
        `<textarea><!--</textarea>${inside}`,
        `<title>a <b c='</title>${inside}`,
        `<p title="<textarea>">a</p>${inside}`,
        `<!-- <textarea> -->${inside}`,
        `<noscript>${inside}</noscript><template>${inside}</template>`,
        `<p>a</p><svg><title>a</title><textarea></svg>${inside}`,
        `<p>a</p><svg><foreignObject>${inside}</foreignObject></svg>`,
      ]) {
        const count = text.split(inside).length - 1
        const expected = Array.from({ length: count }, () => [[url, "Hello world"], beside]).flat()
        for (const context of [undefined, "page"] as const) {
          expect(found(text, context), text).toEqual(expected)
        }
      }
    }
    // What is known to be a page is HTML, also when it starts as a drawing or as a text.
    for (const start of ["<svg><title>a</title></svg>", "a ", "<title>a <b c='</title>", "<!-->"]) {
      expect(found(`${start}${script}`, "page"), start).toEqual([[url, "Hello world"], beside])
    }
    // A tag of HTML ends the drawing where it is, and some elements of a drawing have HTML.
    const inHtml = '<math><annotation-xml encoding="text/HTML">'
    for (const start of [
      ...["<svg><p>", "<svg><g></p>", "<svg><font color=a>", "<math><mi>", "<svg><p></p></svg>"],
      ...["<svg><title><svg><br>", inHtml, "<svg><font></font></svg>", "<math><title></math>"],
      ...[
        "<svg><p><title>a <b c='</title>",
        "<math><mi><xmp><!--</xmp>",
        `${inHtml}<title>"</title>`,
      ],
    ]) {
      for (const end of ["", "<!-- e --><p title='f'>"]) {
        const html = `<p>a</p>${start}${script}${end}`
        expect(found(html), html).toEqual([[url, "Hello world"], beside])
        expect(found(html, "page"), html).toEqual([[url, "Hello world"], beside])
      }
    }
    for (const start of ["<svg><font>", "<svg><mi>", "<math><title>", "<math><annotation-xml>"]) {
      expect(found(`<p>a</p>${start}${script}`), start).toEqual([[raw], beside])
    }
    // A select takes few tags: no text and no drawing opens in it, and others end it, as parse5 does.
    const ignored = [
      "title",
      "style",
      "xmp",
      "iframe",
      "noembed",
      "noframes",
      "plaintext",
      "svg",
      "math",
    ]
    for (const start of [
      ...ignored.flatMap((name) => [`<select><${name}></select>`, `<select><option><${name}>`]),
      ...["<select><td><title></select>", "<select><title></title><title></select>"],
      ...["<select><input><title>a</title>", "<select><select><title>a <b c='</title>"],
      ...["<select><textarea><!--</textarea>", "<table></table><select><td><title></select>"],
      "<select><template><title>a <b c='</title><svg></template><title></select>",
      "<table><td><select></td><title>a <b c='</title>",
      "<table><tr><td><select><td><xmp><!--</xmp>",
      "<table><td><select></table><select><td><title></select>",
      "<table><td><template><select><td><title></select></template>",
    ]) {
      const html = `<p>a</p>${start}${script}${frame.replace("iframe", "p")}`
      for (const context of [undefined, "page"] as const) {
        expect(found(html, context), html).toEqual([[url, "Hello world"], beside, [raw], beside])
      }
    }
    for (const text of [
      `<select><textarea>${script}</textarea>`,
      `<select><keygen><title>${script}</title>`,
      `<select><select><title>${script}</title>`,
      `<select></select><title>${script}</title>`,
      `<select><template><title>${script}</title></template></select>`,
      `<table><td><select><td><title>${script}</title>`,
      `<table><td><select></tr><title>${script}</title>`,
      `<select>${frame}</select>`,
    ]) {
      expect(found(`<p>a</p>${text}`), text).toEqual([[raw], beside])
      expect(found(`<p>a</p>${text}`, "page"), text).toEqual([[raw], beside])
    }
    // What a text has open ends with its block, and hides no attribute after it.
    const link = `<a href=' data:,a b' title="c">d</a>`
    for (const name of ["textarea", "title", "xmp", "iframe", "noembed", "noframes", "style"]) {
      for (const open of [
        "<b c='",
        '<b c="',
        "<b c='d' e=\"",
        "<!--",
        "<![CDATA[",
        "<script>",
        "<svg>",
      ]) {
        const text = `<p>a</p><${name}>${open}</${name}>`
        for (const end of ["", "<!-- e -->", "<p title='f'>]]></p>"]) {
          for (const context of [undefined, "page"] as const) {
            const html = `${text}${frame}${link}${end}`
            expect(found(html, context), html).toEqual([
              [url, "Hello world"],
              beside,
              ["data:,a b", "a b"],
            ])
          }
        }
      }
      // And the attributes in the text are still read one by one.
      const html = `<p>a</p><${name}>${link}<b c='</${name}>${link}`
      expect(found(html), html).toEqual([
        ["data:,a b", "a b"],
        ["data:,a b", "a b"],
      ])
    }
    for (const start of ["a ", "<svg></svg>", "<!-->", "<!-- a --!>"]) {
      const html = `${start}<title>a <b c='</title>${frame}${link}<!-- e -->`
      expect(found(html, "page"), html).toEqual([
        [url, "Hello world"],
        beside,
        ["data:,a b", "a b"],
      ])
    }
    expect(found(`<svg>${script}</svg>`, "page")).toEqual([[raw], beside])
    expect(found(code, "page")).toEqual([[raw], beside])
    expect(found(`<iframe srcdoc="1 &lt; 2; ${code}"></iframe>`)).toEqual([[raw], beside])
    expect(found(code)).toEqual([[url, "Hello world"], beside])
  })

  it("ends a script as its format does, in HTML and in XML", () => {
    const [inner, beside] = ["data:text/plain;base64,Yg==", "data:text/plain;base64,Yw=="]
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    const [second, third] = [
      [inner, "b"],
      [beside, "c"],
    ]
    const url = `data:,a#preview </script> ${beside} end`
    const code = `const u = "${url}";`
    const link = `<a href='${inner}' b="c"/>`
    // A section of CDATA and a comment keep the closing tag in XML, also in a drawing of an HTML page.
    for (const text of [
      `<svg><script><![CDATA[${code}]]></script>${link}</svg>`,
      `<?xml version="1.0"?><svg><script>//<![CDATA[\n${code}\n//]]></script>${link}</svg>`,
      `<r xmlns:s="http://www.w3.org/2000/svg"><s:script><![CDATA[${code}]]></s:script>${link}</r>`,
      `<svg><script>/*<!-- </script> -->*/<![CDATA[a]]><![CDATA[${code}]]></script>${link}</svg>`,
      `<p>a</p><svg><script><![CDATA[${code}]]></script></svg>${link}`,
      `<svg><script href="a.js"/><script><![CDATA[${code}]]></script>${link}</svg>`,
    ]) {
      expect(found(text), text).toEqual([[url, "a"], second])
    }
    // In HTML, the first one ends it, and what follows is a text.
    for (const text of [
      `<script><![CDATA[${code}]]></script>${link}`,
      `<p>a</p><svg></svg><script>//<![CDATA[\n${code}\n//]]></script>${link}`,
      `<p>a</p><svg><foreignObject><script><![CDATA[${code}]]></script></foreignObject></svg>${link}`,
      `<script><!-- \n${code} --></script>${link}`,
    ]) {
      expect(found(text), text).toEqual([third, second])
    }
    // A script that is written in the comment of another one has its own closing tag.
    const inComment = `<script><!-- a="<script>"; ${code} --></script>${link}`
    expect(found(inComment)).toEqual([[url, "a"], second])
    expect(found(`<script><!-->a="<script>"; ${code}</script>${link}`)).toEqual([third, second])
  })

  it("knows where a URL ends and its fragment starts two pages deep", () => {
    const [inner, beside] = ["data:text/plain;base64,Yg==", "data:text/plain;base64,Yw=="]
    const frame = (html: string) => {
      const written = html
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
      return `<iframe srcdoc="${written.replaceAll(">", "&gt;")}"></iframe>`
    }
    const url = `data:,a#preview ${inner} end`
    for (const write of [
      (html: string) => html,
      frame,
      (html: string) => frame(frame(html)),
      (html: string) => frame(frame(frame(html))),
    ]) {
      const text = write(`<a href="${url}" title='${beside}'></a>`)
      const found = writtenDataUrlsIn(text)
      expect(
        found.map(({ original }) => original),
        text
      ).toEqual([url, beside])
      expect(found.flatMap((one) => inspectDataUrls()(one).map(String))).toEqual(["a", "c"])
    }

    // A scheme with more entities is only read in the page below. Here its fragment has a place, without a cost.
    for (const hash of ["#", "&num;"]) {
      const written = `data&colon;,a${hash}preview ${inner} end`
      const text = frame(frame(`<a href="${written}" title='${beside}'></a>`))
      const found = writtenDataUrlsIn(text)
      const read = inspectDataUrls({ bytes: Buffer.byteLength(beside), count: 1 })
      expect(
        found.flatMap((one) => read(one).map(String)),
        hash
      ).toEqual(["c"])
      const left = found.reduceRight(
        (rest, { start, end }) => rest.slice(0, start) + rest.slice(end),
        text
      )
      expect(left, hash).not.toContain("Yg==")
      expect(left, hash).toContain("colon;,a")
    }

    // The bytes of each page explain the one below, with the space in the data.
    const spaced = "data:text/plain;base64,Y Q=="
    const pages = [`<a href="${spaced}"></a>`]
    for (let depth = 0; depth < 2; depth += 1) pages.unshift(frame(pages[0] ?? ""))
    const fits = (limits: { bytes: number; count: number }) => {
      const read = inspectDataUrls(limits)
      let page = urlPage()
      try {
        for (const one of writtenDataUrlsIn((pages[0] ?? "").repeat(2))) read(one, { writes: page })
        for (const text of pages.slice(1)) {
          const child = urlPage()
          for (const one of writtenDataUrlsIn(text, true))
            read(one, { shownBy: page, writes: child })
          page = child
        }
        for (const one of writtenDataUrlsIn(spaced, true)) read(one, { shownBy: page })
        return true
      } catch {
        return false
      }
    }
    const size = Buffer.byteLength(spaced)
    expect(fits({ bytes: size, count: 1 })).toBe(true)
    expect(fits({ bytes: size - 1, count: 9 })).toBe(false)
    expect(fits({ bytes: size, count: 0 })).toBe(false)
  })

  it("gives an attribute without quotes its whole value, where a backslash is only a sign", () => {
    const inner = "data:text/plain;base64,Yg=="
    const found = (text: string) =>
      writtenDataUrlsIn(text).map((url) => [url.original, ...inspectDataUrls()(url).map(String)])
    for (const scheme of ["data:", "data&colon;", "&#100;ata:"]) {
      for (const quote of ["\\x22", "\\u0022", "\\x27", "&quot;"]) {
        const url = `${scheme}text/plain;base64,YQ==#f${quote}x${quote}${inner}${quote}`
        for (const text of [
          `<a href=${url} title='${inner}'>a</a>`,
          `<a title="${inner}" href=${url}>a</a>`,
        ]) {
          const expected = text.startsWith("<a href")
            ? [
                [url, "a"],
                [inner, "b"],
              ]
            : [
                [inner, "b"],
                [url, "a"],
              ]
          expect(found(text), text).toEqual(expected)
        }
      }
    }
    // A tag in the value of a URL is a part of it, in its data and in its fragment.
    for (const text of [`data:text/html,<a href=' ${inner}'>`, `data:,a#<a href=' ${inner}'>`]) {
      expect(writtenDataUrlsIn(`f("${text}")`).map(({ original }) => original)).toEqual([text])
    }
  })

  it("charges for good what the bytes of a page explain, when they come first", () => {
    type Step = readonly [text: string, place: UrlPlace, wholeValue?: boolean]
    const expectCost = (
      name: string,
      stepsOf: () => readonly Step[],
      bytes: number,
      count: number
    ) => {
      const fits = (limits: { bytes: number; count: number }) => {
        const read = inspectDataUrls(limits)
        try {
          for (const [text, place, wholeValue] of stepsOf()) {
            for (const url of writtenDataUrlsIn(text, wholeValue)) read(url, place)
          }
          return true
        } catch {
          return false
        }
      }
      expect(fits({ bytes, count }), name).toBe(true)
      expect(fits({ bytes: bytes - 1, count: 99 }), name).toBe(false)
      expect(fits({ bytes: 999, count: count - 1 }), name).toBe(false)
    }
    const spelling = "data:,a&amp;b"
    const size = Buffer.byteLength(spelling)
    const shown = (page: UrlPlace["shownBy"], ...values: string[]): Step[] =>
      values.map((value) => [value, { shownBy: page }, true])
    for (const values of [
      ["data:,a&b", spelling],
      [spelling, "data:,a&b"],
    ]) {
      const stepsOf = (bytes: string) => (): Step[] => {
        const page = urlPage()
        return [[bytes, { writes: page }], ...shown(page, ...values)]
      }
      expectCost("a href and a script", stepsOf(`"${spelling}" "${spelling}"`), size, 1)
      expectCost("two spellings", stepsOf(`"${spelling}" "data:,a&#38;b"`), size * 2, 2)
      expectCost("no spelling", stepsOf(""), size + "data:,a&b".length, 2)
    }
    const frames = (): Step[] => {
      const page = urlPage()
      const frame = (): Step[] => {
        const child = urlPage()
        return [
          ["<a href='data:,a\rb'></a>", { shownBy: page, writes: child }],
          ...shown(child, "data:,a\nb"),
        ]
      }
      return [["'data:,a&#13;b' 'data:,a&#13;b'", { writes: page }], ...frame(), ...frame()]
    }
    expectCost("two equal pages in attributes", frames, "data:,a&#13;b".length, 1)
    const apart = (): Step[] => {
      const [page, other] = [urlPage(), urlPage()]
      return [
        [`"${spelling}"`, { writes: page }],
        ...shown(page, "data:,a&b"),
        ...shown(other, "data:,a&b"),
      ]
    }
    expectCost("another page", apart, size + "data:,a&b".length, 2)
  })

  it("follows a URL from a page in an attribute to the bytes of the page that has it", () => {
    // A page remembers what it was told, so each attempt has pages of its own.
    const cost = (stepsOf: () => readonly (readonly [string, UrlPlace, boolean?])[]) => {
      const fits = (bytes: number, count: number) => {
        const read = inspectDataUrls({ bytes, count })
        const steps = stepsOf()
        try {
          for (const [text, place, wholeValue] of steps) {
            for (const url of writtenDataUrlsIn(text, wholeValue)) read(url, place)
          }
          return true
        } catch {
          return false
        }
      }
      const sizes = Array.from({ length: 60 }, (_, index) => index)
      return [sizes.find((bytes) => fits(bytes, 9)), sizes.find((count) => fits(99, count))]
    }
    const link = (colon: string) => `<a href='data${colon},a'></a>`
    for (const [written, attribute, expected] of [
      [link(":"), link(":"), [7, 1]],
      [link("&colon;"), link(":"), [13, 1]],
      // Two levels of entities are only seen in the attribute.
      [link("&amp;colon;"), link("&colon;"), [13, 1]],
      [link(":") + link("&amp;colon;"), link(":") + link("&colon;"), [20, 2]],
      [link("&amp;colon;") + link(":"), link("&colon;") + link(":"), [20, 2]],
    ] as const) {
      const stepsOf = () => {
        const [page, child] = [urlPage(), urlPage()]
        return [
          ["data:,a", { shownBy: child }, true],
          [attribute, { shownBy: page, writes: child }],
          [`<iframe srcdoc="${written}"></iframe>`, { writes: page }],
        ] as const
      }
      expect(cost(stepsOf), written).toEqual(expected)
    }
  })

  it("recognizes quoted and CSS-delimited values without accepting bare punctuation as a delimiter", () => {
    const url = data("YQ==")
    const read = (text: string) => [...dataUrlsIn(text)].map(({ url: value }) => dataBytes(value))
    expect(read(`url(${url})`)).toEqual([Buffer.from("a")])
    expect(read(`"${data("Y \t\n\f\rQ==")}"`)).toEqual([Buffer.from("a")])
    expect(read(JSON.stringify(`url("${url}")`))).toEqual([Buffer.from("a")])
    expect(read(`${url})`)).toEqual([undefined])
  })
})

import { describe, expect, it } from "vitest"

import { inventedSeo, seoFilesOf, withSpareBits } from "../test/seo.ts"
import { DATA_URL_PROBLEM } from "./data-urls.ts"
import {
  closeSeoAssetFailure,
  guardedCssAliases,
  guardSeoAssets,
  seoAssetsIn,
  seoFileOf,
} from "./seo-assets.ts"
import { seoDigestsOf, TEST_SEO_SENTINEL } from "./seo-origin.ts"
import { inlineMapsIn, inspectSourceMaps, SOURCE_MAP_PROBLEM } from "./source-maps.ts"

const ROOT = "/app/apps/web"
const ownTexts = inventedSeo("own probe")
const own = seoFilesOf(ownTexts)
const other = seoFilesOf(inventedSeo("other probe"))
const digests = [seoDigestsOf(own), seoDigestsOf(other)]

const asset = (source: string | Uint8Array, ...originalFileNames: string[]) => ({
  type: "asset" as const,
  fileName: "output.css",
  originalFileNames,
  source,
})
const chunk = (code: string) => ({ type: "chunk" as const, code })
const dataUrl = (text: string) =>
  `data:application/json;base64,${Buffer.from(text).toString("base64")}`
const foldedJson = (text: string, separator = "%20%09%0A%0C%0D") => {
  const pieces =
    Buffer.from(text)
      .toString("base64")
      .match(/.{1,4}/g) ?? []
  return `data:application/json;base64,${pieces.join(separator)}`
}
const mapOf = (...sourcesContent: (string | null)[]) => ({ version: 3, sourcesContent })
const indexed = (...maps: unknown[]) => ({ version: 3, sections: maps.map((map) => ({ map })) })
const inline = (map: unknown, css = false) => {
  const json = JSON.stringify(map)
  // A quote ends the URL of a directive, and encodeURIComponent() leaves the single one as it is.
  const data = encodeURIComponent(json).replaceAll("'", "%27")
  return css
    ? `/*# sourceMappingURL=data:application/json;charset=utf-8,${data}*/`
    : `//# sourceMappingURL=${dataUrl(json)}`
}
const external = (fileName: string, map: unknown) => ({
  ...asset(Buffer.from(JSON.stringify(map))),
  fileName,
})

describe("SEO outside the page generator", () => {
  it("finds complete JSON data URLs in delivered scripts and CSS, including CSS from prerender", () => {
    const js = chunk(`new URL("${dataUrl(own.en)}", import.meta.url)`)
    const css = asset(`a{background:url(${dataUrl(other["pt-BR"])})}`)
    expect(seoAssetsIn(ROOT, "client", [js, css], digests)).toEqual(["en", "pt-BR"])
    expect(seoAssetsIn(ROOT, "ssr", [js], digests)).toEqual(["en"])
    expect(seoAssetsIn(ROOT, "prerender", [js, css], digests)).toEqual(["pt-BR"])
  })

  it("finds complete folded JSON in the client, Node and moved CSS but keeps ordinary URLs", () => {
    const js = chunk(`new URL("${foldedJson(own.en, " ")}", import.meta.url)`)
    const css = asset(`a{background:url(${foldedJson(other["pt-BR"])})}`)
    expect(seoAssetsIn(ROOT, "client", [js, css], digests)).toEqual(["en", "pt-BR"])
    expect(seoAssetsIn(ROOT, "ssr", [js], digests)).toEqual(["en"])
    expect(seoAssetsIn(ROOT, "prerender", [js, css], digests)).toEqual(["pt-BR"])
    expect(seoAssetsIn(ROOT, "worker", [chunk(JSON.stringify(js.code))], digests)).toEqual(["en"])
    const ordinary = chunk(`"${foldedJson('{"title":"Theme"}', " ")}"`)
    const invalid = chunk(`"${dataUrl(own.en)}%2E"`)
    expect(seoAssetsIn(ROOT, "client", [ordinary, invalid], digests)).toEqual([])
  })

  it("checks full JSON bytes in scripts and styles even when their data URLs have fragments", () => {
    const js = chunk(`new URL("${foldedJson(own.en, " ")}#preview%ZZ", import.meta.url)`)
    const css = asset(`a{background:url(${dataUrl(other["pt-BR"])}#)}`)
    const ordinary = chunk(`"${dataUrl('{"title":"Theme"}')}#${dataUrl(own.en)}"`)
    const invalid = chunk(`"${dataUrl(own.en)}%23wrong#preview"`)
    expect(seoAssetsIn(ROOT, "client", [js, css, ordinary, invalid], digests)).toEqual([
      "en",
      "pt-BR",
    ])
    expect(seoAssetsIn(ROOT, "client", [ordinary, invalid], digests)).toEqual([])
  })

  it("checks the bytes that a browser reads when the last Base64 sign has spare bits", () => {
    const url = (text: string) => withSpareBits(dataUrl(text))
    const js = chunk(`new URL("${url(own.en)}#preview", import.meta.url)`)
    const css = asset(`a{background:url(${url(other["pt-BR"]).replace(/=+$/, "")})}`)
    expect(seoAssetsIn(ROOT, "client", [js, css], digests)).toEqual(["en", "pt-BR"])
    expect(seoAssetsIn(ROOT, "prerender", [css], digests)).toEqual(["pt-BR"])
    const invalid = chunk(`"${url(own.en)}="`)
    expect(seoAssetsIn(ROOT, "client", [invalid], digests)).toEqual([])

    const source = JSON.stringify(mapOf(`const file = "${url(own.en)}"`))
    for (const length of [1, 2]) {
      // Spaces after the JSON choose how many bytes its last group has.
      const spaces = (length - (Buffer.byteLength(source) % 3) + 3) % 3
      const map = `//# sourceMappingURL=${url(source + " ".repeat(spaces))}`
      expect(seoAssetsIn(ROOT, "worker", [chunk(map)], digests)).toEqual(["en"])
    }
  })

  it("checks the JSON bytes of a URL that a script writes with escapes", () => {
    const url = dataUrl(own.en)
    const spellings = [
      `${url}#preview`,
      `${url}\\x23preview`,
      `${url}\\u0023preview`,
      url.replace("data:", "d\\x61ta:"),
      url.replace("application/", "application\\/"),
      url.replace("=", "\\x3d"),
    ]
    for (const written of spellings) {
      const code = `new URL("${written}", import.meta.url)`
      expect(seoAssetsIn(ROOT, "client", [chunk(code)], digests), written).toEqual(["en"])
      expect(seoAssetsIn(ROOT, "worker", [chunk(inline(mapOf(code)))], digests), written).toEqual([
        "en",
      ])
    }
    for (const end of ["%23preview", "\\x2523preview", "%29", "\\x29"]) {
      const code = `new URL("${url}${end}", import.meta.url)`
      expect(
        seoAssetsIn(ROOT, "client", [chunk(code), chunk(inline(mapOf(code)))], digests)
      ).toEqual([])
    }
    // In the metadata of a map, the same text is only a text.
    const named = { version: 3, sources: [], names: [`"${url}\\x23preview"`], mappings: "" }
    expect(seoAssetsIn(ROOT, "client", [{ ...chunk(""), map: named }], digests)).toEqual([])
  })

  it("checks the JSON bytes of a url() that a style writes with its own escapes", () => {
    const url = dataUrl(own.en)
    for (const written of [
      `${url}\\23 preview`,
      `${url}\\000023preview`,
      url.replace("data:", "\\64 ata:"),
      url.replace("=", "\\3d "),
    ]) {
      for (const value of [written, `"${written}"`, `'${written}'`]) {
        const css = `a{background:url(${value})}`
        for (const [environment, file] of [
          ["client", asset(css)],
          ["prerender", asset(css)],
          ["client", chunk(`const css = ${JSON.stringify(css)}`)],
          ["worker", chunk(inline(mapOf(css)))],
          ["client", asset(`b{}${inline(mapOf(css), true)}`)],
        ] as const) {
          expect(seoAssetsIn(ROOT, environment, [file], digests), css).toEqual(["en"])
        }
      }
    }
    for (const end of ["%23preview", "\\25 23preview", "%29", "\\29 "]) {
      const css = `a{background:url(${url}${end})}`
      const files = [asset(css), chunk(inline(mapOf(css)))]
      expect(seoAssetsIn(ROOT, "client", files, digests), css).toEqual([])
    }
    // With that quote as it is, the map is cut and nothing of it can be read: it is refused, and never passed over.
    const quoted = inline(mapOf(`a{background:url('${url}')}`), true).replaceAll("%27", "'")
    for (const environment of ["client", "prerender", "worker"]) {
      expect(() => seoAssetsIn(ROOT, environment, [asset(quoted)], digests)).toThrow(
        SOURCE_MAP_PROBLEM
      )
    }
    const named = { version: 3, sources: [`url(${url}\\23 preview)`], names: [], mappings: "" }
    expect(seoAssetsIn(ROOT, "client", [{ ...chunk(""), map: named }], digests)).toEqual([])
  })

  it("checks a map after an unquoted url() whose data has slashes and escapes of CSS", () => {
    const map = mapOf(own.en)
    for (const value of [
      "data:image/png;base64,AA//BB\\23 preview",
      "data:image/png;base64,AA//BB\\000023preview",
      "\\64 ata:image/png;base64,AA//BB",
      "d\\61ta:text/plain,//a\\29 b",
      " data:text/plain,//\\28 a\\  ",
    ]) {
      const css = `a{background:url(${value})}`
      expect(seoAssetsIn(ROOT, "client", [asset(css)], digests), value).toEqual([])
      const right = asset(css + inline(map, true))
      expect(seoAssetsIn(ROOT, "client", [right], digests), value).toEqual(["en"])
      const nested = chunk(inline(mapOf(css + inline(map, true))))
      expect(seoAssetsIn(ROOT, "worker", [nested], digests), value).toEqual(["en"])
      const wrong = asset(`${css}/*# sourceMappingURL=data:application/json,%7B*/`)
      expect(() => seoAssetsIn(ROOT, "client", [wrong], digests), value).toThrow(SOURCE_MAP_PROBLEM)
    }
    // In a call of a script, the slashes start a comment, also without a space.
    const url = dataUrl(JSON.stringify(map))
    for (const code of [
      `url(//# sourceMappingURL=${url}\n0)`,
      `url(//#sourceMappingURL=${url}\n)`,
      `url(//a\\b\n) //# sourceMappingURL=${url}`,
    ]) {
      expect(seoAssetsIn(ROOT, "client", [chunk(code)], digests), code).toEqual(["en"])
    }
  })

  it("checks the fragment of a directive as a text, without opening anything in it", () => {
    const { heading } = ownTexts.en.home
    const url = dataUrl(JSON.stringify(mapOf("ordinary")))
    const encoded = Buffer.from(heading).toString("base64")
    for (const write of [
      (fragment: string) => `//# sourceMappingURL=${url}#${fragment}*/a\nb`,
      (fragment: string) => `/*# sourceMappingURL=${url}#${fragment}*/b{}`,
    ]) {
      const files = (fragment: string) =>
        [
          ["client", chunk(write(fragment))],
          ["worker", chunk(write(fragment))],
          ["client", asset(write(fragment))],
          ["worker", chunk(inline(mapOf(write(fragment))))],
          ["client", external("a.js.map", mapOf(write(fragment)))],
          ["client", { ...chunk(""), map: mapOf(write(fragment)) }],
        ] as const
      for (const [fragment, found] of [
        [encodeURIComponent(heading), ["en"]],
        [`a=${TEST_SEO_SENTINEL}en-title`, ["en"]],
        [`%66${TEST_SEO_SENTINEL.slice(1)}en-title`, ["en"]],
        ["preview", []],
        [encoded, []],
        [`data:text/plain;base64,${encoded}`, []],
        [dataUrl(own.en), []],
      ] as const) {
        for (const [environment, file] of files(fragment)) {
          const locales = seoAssetsIn(ROOT, environment, [file], digests, [], ownTexts)
          expect(locales, fragment).toEqual(found)
        }
      }
    }
  })

  it("checks the header and the whole JSON of an inline map as texts", () => {
    const { heading } = ownTexts.en.home
    const mark = `${TEST_SEO_SENTINEL}en-title`
    const encoded = Buffer.from(heading).toString("base64")
    const percents = (json: string) => `data:application/json,${encodeURIComponent(json)}`
    const empty = Buffer.from("{}").toString("base64")
    const urls = (value: object) =>
      [dataUrl, percents].map((encode) => encode(JSON.stringify(value)))
    const found = (url: string) =>
      [`//# sourceMappingURL=${url}\na`, `/*# sourceMappingURL=${url}*/a{}`].flatMap((code) =>
        [
          ["client", chunk(code)] as const,
          ["worker", chunk(inline(mapOf(code)))] as const,
          ["prerender", asset(code)] as const,
        ].map(([environment, file]) =>
          seoAssetsIn(ROOT, environment, [file], digests, [], ownTexts).join()
        )
      )
    for (const url of [
      ...[mark, `%66${mark.slice(1)}`, encodeURIComponent(heading)].map(
        (text) => `data:application/json;note=${text};base64,${empty}`
      ),
      ...[
        mark,
        heading,
        String.raw`\u0049${heading.slice(1)}`,
        encodeURIComponent(heading),
      ].flatMap((text) => [
        ...urls({ x_note: text }),
        ...urls({ version: 3, sources: [], names: [], mappings: text }),
        ...urls({ x_more: [{ [text]: null }] }),
      ]),
    ]) {
      expect(new Set(found(url)), url).toEqual(new Set(["en"]))
    }
    for (const url of urls({
      x_parts: [heading.slice(0, 18), heading.slice(18)],
      x_note: [encoded, dataUrl(own.en)],
      x_code: "//# sourceMappingURL=data:application/json,%7B",
    })) {
      expect(new Set(found(url)), url).toEqual(new Set([""]))
    }
  })

  it("does not take the JSON bytes before an escaped quote for a whole URL", () => {
    const url = dataUrl(own.en)
    for (const quote of ['\\"', "\\x22", "\\u0022", "\\x27"]) {
      for (const start of [url, url.replace("data:", "d\\x61ta:")]) {
        for (const [written, found] of [
          [`${start}${quote}`, []],
          [`${start}${quote}#preview`, []],
          [`${start}#preview${quote}a`, ["en"]],
          [`${start}\\x23${quote}a`, ["en"]],
        ] as const) {
          const code = `new URL("${written}", import.meta.url)`
          const files = [chunk(code), chunk(inline(mapOf(code)))]
          for (const file of files) {
            expect(seoAssetsIn(ROOT, "worker", [file], digests), written).toEqual(found)
          }
        }
      }
    }
    const css = (end: string) => asset(`a{background:url("${url}${end}")}`)
    expect(seoAssetsIn(ROOT, "client", [css('\\"'), css("\\22 ")], digests)).toEqual([])
    expect(seoAssetsIn(ROOT, "client", [css('#\\"a')], digests)).toEqual(["en"])
  })

  it("finds complete JSON beside an attribute of a drawing, and not in the fragment of its URL", () => {
    const url = dataUrl(own.en)
    for (const [attributes, found] of [
      [`title="data:,a#f\\" href='${url}'`, ["en"]],
      [`a\u00b7b="data:,a#f\\" href='${url}'`, ["en"]],
      [`href='${url}' data-cafe\u0301="data:,a#f\\"`, ["en"]],
      [`href=&#32;data:,a#f&quot;x&quot; title='${url}'`, ["en"]],
      [`href=&#32;data:,a#f&quot;x&quot;${url}&quot;`, []],
      [`href=" &Tab;data&colon;,a#f&quot;x&quot;${url}&quot;"`, []],
    ] as const) {
      const files = [asset(`<svg><a ${attributes} class="c"/></svg>`)]
      expect(seoAssetsIn(ROOT, "client", files, digests), attributes).toEqual(found)
    }
  })

  // Each case has a few thousand URLs, so none of them has more than two searches.
  describe("the count of independent spellings of a URL", () => {
    const head = "data:application/json;base64,e30=#"
    const [literal, named] = [`"${head}a"`, `"${head.replace(":", "&colon;")}a"`]
    const fillers = (length: number) =>
      Array.from({ length }, (_, index) => `"${head}f${index}"`).join()

    describe.each([
      { order: "the literal one first", first: literal, second: named },
      { order: "the one with an entity first", first: named, second: literal },
    ])("has two of them, $order,", ({ first, second }) => {
      it.each([
        {
          place: "together in a chunk",
          filesOf: (length: number) => [chunk([fillers(length), first, second].join())],
        },
        {
          place: "around the other ones in an asset",
          filesOf: (length: number) => [asset([first, fillers(length), second].join())],
        },
        {
          place: "in two files",
          filesOf: (length: number) => [chunk([fillers(length), first].join()), asset(second)],
        },
      ])("$place", ({ filesOf }) => {
        const check = (length: number) => seoAssetsIn(ROOT, "client", filesOf(length), digests)
        expect(check(8190)).toEqual([])
        expect(() => check(8191)).toThrow(DATA_URL_PROBLEM)
      })
    })
  })

  it("finds whole emitted bytes or an exact original path, even when the file changed", () => {
    const copy = asset(Buffer.from(own.en))
    const changed = asset("new bytes", "a/seo/pt-BR.json", "test/seo/pt-BR.json")
    expect(seoAssetsIn(ROOT, "prerender", [copy, changed], digests)).toEqual(["en", "pt-BR"])
  })

  it("uses the URL read identity when inline bytes were swapped after validation", () => {
    const swapped = chunk(`new URL("${dataUrl("a different file")}", import.meta.url)`)
    expect(seoAssetsIn(ROOT, "client", [swapped], digests)).toEqual([])
    expect(seoAssetsIn(ROOT, "client", [swapped], digests, [`${ROOT}/seo/en.json`])).toEqual(["en"])
    const css = asset(`a{background:url(${dataUrl("a different file")})}`)
    expect(seoAssetsIn(ROOT, "prerender", [css], digests, [`${ROOT}/seo/pt-BR.json`])).toEqual([
      "pt-BR",
    ])
  })

  it("does not mistake homonyms, words or a different payload with a matching prefix for SEO", () => {
    const unrelated = asset('{"title":"Theme"}', "src/other/seo/en.json")
    const near = [chunk(`"${dataUrl(own.en)}="`), asset(dataUrl(other.en + "\n")), unrelated]
    expect(
      seoAssetsIn(ROOT, "client", near, digests, [
        `${ROOT}/src/other/seo/en.json`,
        `${ROOT}-another/seo/en.json`,
      ])
    ).toEqual([])
  })

  it("identifies resolved worker imports independently of queries and of the file's bytes", () => {
    for (const suffix of ["", "?raw", "?url&inline", "?url&no-inline#probe", "?attributes=probe"]) {
      expect(seoFileOf(ROOT, `${ROOT}/seo/en.json${suffix}`)).toBe("en")
      expect(seoFileOf(ROOT, `${ROOT}/test/seo/pt-BR.json${suffix}`)).toBe("pt-BR")
      expect(seoFileOf(ROOT, `${ROOT}/src/site/url-probe/seo/en.json${suffix}`)).toBeUndefined()
    }
    expect(seoFileOf(ROOT, "../seo/en.json")).toBeUndefined()
    expect(seoFileOf(ROOT, `${ROOT}/seo/en.json.css`)).toBeUndefined()
  })

  it("checks worker module identities and complete sources in worker maps", () => {
    const generated = {
      ...chunk('postMessage("another text")'),
      moduleIds: [`${ROOT}/seo/en.json?raw`],
    }
    const sourceMap = { sourcesContent: ["an ordinary source", other["pt-BR"]] }
    const cssMap = { ...asset(JSON.stringify(sourceMap)), fileName: "output.css.map" }
    expect(seoAssetsIn(ROOT, "worker", [generated, cssMap], digests)).toEqual(["en", "pt-BR"])
    expect(seoAssetsIn(ROOT, "worker", [{ ...chunk(""), map: sourceMap }], digests)).toEqual([
      "pt-BR",
    ])
    const control = { ...generated, moduleIds: [`${ROOT}/src/site/url-probe/seo/en.json`] }
    expect(seoAssetsIn(ROOT, "worker", [control], digests)).toEqual([])
  })

  it("checks nested sources in chunk objects, inline CSS and JS, and emitted maps", () => {
    const copiedJson = indexed(indexed(mapOf(null, own.en)))
    const jsonUrl = indexed(mapOf(`const file = "${dataUrl(other["pt-BR"])}"`))
    const percentJson = indexed(mapOf(`data:application/json,${encodeURIComponent(own.en)}`))
    expect(seoAssetsIn(ROOT, "client", [{ ...chunk(""), map: copiedJson }], digests)).toEqual([
      "en",
    ])
    expect(seoAssetsIn(ROOT, "ssr", [chunk(inline(jsonUrl))], digests)).toEqual(["pt-BR"])
    expect(seoAssetsIn(ROOT, "prerender", [asset(inline(percentJson, true))], digests)).toEqual([
      "en",
    ])
    expect(
      seoAssetsIn(ROOT, "prerender", [external("_astro/other.js.map", jsonUrl)], digests)
    ).toEqual(["pt-BR"])
    expect(
      seoAssetsIn(ROOT, "prerender", [external("_astro/other.css.map", jsonUrl)], digests)
    ).toEqual(["pt-BR"])
  })

  it("keeps directive-shaped strings as data in bundles, workers, and map sources", () => {
    const marker = "//# sourceMappingURL=data:application/json;base64,"
    const template = "console.log(`" + marker + "${` nested " + marker + "`}`)"
    const literals = [
      `console.log("${marker}")`,
      `console.log('${marker}')`,
      String.raw`console.log("escaped quote: \" ${marker}")`,
      template,
    ]
    const css = 'a::after{content:"/*# sourceMappingURL=data:application/json;base64,*/"}'
    const ordinary = [...literals.map(chunk), asset(css)]
    for (const environment of ["client", "worker"]) {
      expect(seoAssetsIn(ROOT, environment, ordinary, digests)).toEqual([])
    }
    const ordinaryMap = chunk(inline(mapOf(...literals, css)))
    expect(seoAssetsIn(ROOT, "worker", [ordinaryMap], digests)).toEqual([])

    const protectedUrl = chunk(`console.log("//# sourceMappingURL=${dataUrl(own.en)}")`)
    expect(seoAssetsIn(ROOT, "worker", [protectedUrl], digests)).toEqual(["en"])
    const js = `${template}; ${inline(mapOf(own.en))}`
    expect(seoAssetsIn(ROOT, "worker", [chunk(js)], digests)).toEqual(["en"])
    expect(seoAssetsIn(ROOT, "worker", [chunk(inline(mapOf(js)))], digests)).toEqual(["en"])
    const inExpression = "`${" + inline(mapOf(own.en), true) + "1}`"
    expect(seoAssetsIn(ROOT, "worker", [chunk(inExpression)], digests)).toEqual(["en"])
    const afterRegex = "const pattern = /[`\"']/; " + inline(mapOf(own.en))
    expect(seoAssetsIn(ROOT, "worker", [chunk(afterRegex)], digests)).toEqual(["en"])
    const afterCondition = "if (ok) /[`\"']/.test(text); " + inline(mapOf(own.en))
    expect(seoAssetsIn(ROOT, "worker", [chunk(afterCondition)], digests)).toEqual(["en"])
    const background = "a{background:url(https://example.invalid/background.png)}"
    const cssWithMap = asset(`${css}${background}${inline(mapOf(own.en), true)}b{}`)
    expect(seoAssetsIn(ROOT, "client", [cssWithMap], digests)).toEqual(["en"])
    const malformed = chunk(`${literals[0]}; ${marker}`)
    expect(() => seoAssetsIn(ROOT, "worker", [malformed], digests)).toThrow(SOURCE_MAP_PROBLEM)
  })

  it("checks maps after unquoted CSS URLs, JS blocks, regexes and division", () => {
    const escaped = String.raw`\u0066${TEST_SEO_SENTINEL.slice(1)}en-title`
    const map = mapOf(inline(mapOf(`const title = "${escaped}"`)))
    const malformed = "//# sourceMappingURL=data:application/json,%7B"
    for (const code of [
      'if (ok) {} /["]/ .test(x);',
      "if (ok) {} /['`]/.test(x);",
      "{} /['`]/.test(x);",
      "/['`]/.test(x);",
      "function match() { return /['`]/.test(x); }",
      "const n = {} / 2;",
      "const n = {} / 2 / 3;",
    ]) {
      expect(seoAssetsIn(ROOT, "worker", [chunk(`${code} ${inline(map)}`)], digests)).toEqual([
        "en",
      ])
      const wrong = chunk(`${code} ${malformed}`)
      expect(() => seoAssetsIn(ROOT, "worker", [wrong], digests)).toThrow(SOURCE_MAP_PROBLEM)
    }
    const inTemplate = "const n = `${{} / 2 " + inline(map) + "\n}`"
    expect(seoAssetsIn(ROOT, "client", [chunk(inTemplate)], digests)).toEqual(["en"])

    for (const address of [
      "//example.invalid/a",
      "/assets//a",
      "data:image/jpeg;base64,/9j+AA",
      "data:font/woff2;base64,AA//BB",
    ]) {
      const css = `a{background:url(${address})}`
      expect(seoAssetsIn(ROOT, "client", [asset(css)], digests)).toEqual([])
      expect(inlineMapsIn(css + inline(map, true)).residue).toContain(css)
      expect(seoAssetsIn(ROOT, "client", [asset(css + inline(map, true))], digests)).toEqual(["en"])
      const wrong = asset(`${css}/*# sourceMappingURL=data:application/json,%7B*/`)
      expect(() => seoAssetsIn(ROOT, "client", [wrong], digests)).toThrow(SOURCE_MAP_PROBLEM)
    }

    const literal = `const n = {} / 2; console.log("${malformed}")`
    const template = "const n = `${{} / 2} " + malformed + "`"
    const css =
      "a{background:url(//example.invalid/a/*#sourceMappingURL=data:application/json,%7B*/)}"
    const jsCall = chunk(
      "url(//example.invalid/a)/*# sourceMappingURL=data:application/json,%7B*/\n0)"
    )
    const ordinary = [chunk(literal), chunk(template), asset(css), jsCall]
    expect(seoAssetsIn(ROOT, "client", ordinary, digests)).toEqual([])
  })

  it("checks maps after a regex that starts an expression, and after division", () => {
    const escaped = String.raw`\u0066${TEST_SEO_SENTINEL.slice(1)}en-title`
    const map = mapOf(inline(mapOf(`const title = "${escaped}"`)))
    const malformed = "//# sourceMappingURL=data:application/json,%7B"
    const patterns = [
      'x.replace(/`/g, "");',
      String.raw`x.replace(/[/"]\/` + '`/g, "");',
      "f(/* ` */ /`/);",
      "f(a, /`/);",
      "ok = !/`/.test(x);",
      "a && /`/.test(x);",
      "a || /`/.test(x);",
      "a ? /`/ : /['`]/;",
      "[/`/];",
      "a; /`/.test(x);",
      "`${/`/.test(x)}`;",
      "function f() {} /`/.test(x);",
      "export default async function f({ a } = {}) {} /`/.test(x);",
      "(() => { function f() {} /`/.test(x); })();",
      'const x = "" + /`/.source;',
      "const kind = typeof /[`]/;",
      ...["+", "-", "*", "**", "/", "%", "<", "<<", ">", ">>>", "^", "+=", "!=="].map(
        (operator) => `a ${operator} /\`/;`
      ),
      ...["in", "instanceof"].map((word) => `a ${word} /\`/;`),
      ...["void", "delete", "new", "throw", "await", "export default"].map(
        (word) => `${word} /\`/;`
      ),
      ...["~/`/;", "++/`/.lastIndex;", "a++ + /`/.source;", "a+ +/`/;", "a*/`/;"],
      ...["function* g() { yield /`/; }", "function* g() { yield* /`/; }"],
      "switch (a) { case /`/: break; }",
      "for (const a of /`/.source) b(a);",
      "if (a) b; else /`/.test(c);",
      ...[
        "do /`/.test(a); while (b)",
        "do {} while (a) /`/.test(b);",
        "do {} while (a)\n/`/.test(b);",
      ],
    ]
    const divisions = [
      "f() / 2;",
      "[n] / 2;",
      "x = function () {} / 2;",
      "(function () {}) / 2;",
      "obj.return / 2;",
      "this.#return / 2;",
      "async / 2;",
      "n++ / 2;",
      "n-- / 2;",
      "n! / 2;",
      "`${n++ / 2}`;",
      ...["obj.typeof / 2;", "obj?.in / 2;", "this.#of / 2;", "of / 2;", "x = of / 2;"],
      ...["typeof n / 2;", "void f() / 2;", "new A() / 2;", "this / 2;", "(a + b) / 2;"],
      ...["a + b / 2;", "a + +b / 2;", "-n / 2;", "1e-5 / 2;", "a[0]++ / 2;", "a + n-- / 2;"],
      ...["`${a + f() / 2}`;", "/`/.source.length / 2;", "const a = <b></b>;", "const a = <br />;"],
    ]
    for (const code of [...patterns, ...divisions]) {
      for (const space of ["", "\n"]) {
        const nested = chunk(code + space + inline(map))
        expect(seoAssetsIn(ROOT, "worker", [nested], digests), code).toEqual(["en"])
        const wrong = chunk(code + space + malformed)
        expect(() => seoAssetsIn(ROOT, "worker", [wrong], digests), code).toThrow(
          SOURCE_MAP_PROBLEM
        )
      }
    }
    const literals = [
      `x.replace(/\`/g, "${malformed}")`,
      "x.replace(/`/g, `" + malformed + "`)",
      "`${n++ / 2} " + malformed + "`",
      `const x = "" + /\`/.source + "${malformed}"`,
      "const kind = typeof /[`]/ + `" + malformed + "`",
    ]
    expect(seoAssetsIn(ROOT, "client", literals.map(chunk), digests)).toEqual([])

    for (const rule of [
      "a{font:100%/1.5 serif}",
      "a{font:12.5%/1 serif}",
      "a{width:calc(100%/3)}",
      "a{grid-area:1/-1/2}",
      "a{color:rgb(0 0 0/50%)}",
      "a>b+c~d{margin:-1px}",
      "a{background:url(data:image/jpeg;base64,/9j+AA) 0 0/50%}",
    ]) {
      const nested = asset(rule + inline(map, true))
      expect(seoAssetsIn(ROOT, "client", [nested], digests), rule).toEqual(["en"])
      const wrong = asset(`${rule}/*# sourceMappingURL=data:application/json,%7B*/`)
      expect(() => seoAssetsIn(ROOT, "client", [wrong], digests), rule).toThrow(SOURCE_MAP_PROBLEM)
    }
  })

  it("checks each metadata text of chunk, worker, inline, external and indexed maps", () => {
    const { heading } = ownTexts.en.home
    const mark = `${TEST_SEO_SENTINEL}en-title`
    for (const text of [
      ...[heading, String.raw`\u0049${heading.slice(1)}`, encodeURIComponent(heading)],
      ...[mark, String.raw`\u0066${mark.slice(1)}`, `%66${mark.slice(1)}`],
    ]) {
      const map = { version: 3, sources: [null, "", "ordinary.ts"], names: [], mappings: "" }
      for (const [field, leaking] of Object.entries({
        sources: { ...map, sources: [null, "", text] },
        sourceRoot: { ...map, sourceRoot: text },
        file: { ...map, file: text },
        names: { ...map, names: [null, "", text] },
        "section url": { version: 3, sections: [{ url: text }] },
        "section map": indexed({ ...map, names: [text] }),
      })) {
        for (const [environment, file] of [
          ["client", { ...chunk(""), map: leaking }],
          ["worker", { ...chunk(""), map: leaking }],
          ["worker", chunk(inline(leaking))],
          ["client", asset(`${inline(leaking, true)}a{}`)],
          ["client", external("_astro/a.js.map", leaking)],
          ["prerender", external("_astro/a.css.map", leaking)],
        ] as const) {
          const found = seoAssetsIn(ROOT, environment, [file], digests, [], ownTexts)
          expect(found, `${field} in ${environment}`).toEqual(["en"])
        }
      }
    }
  })

  it("keeps metadata values apart, and reads no directive or Base64 in them", () => {
    const { heading } = ownTexts.en.home
    const [start, end] = [heading.slice(0, 18), heading.slice(18)]
    const payload = Buffer.from(heading).toString("base64")
    const map = {
      version: 3,
      file: start,
      sourceRoot: end,
      sources: [start, end, payload],
      names: [start, end, "//# sourceMappingURL=data:application/json,%7B"],
      mappings: "",
    }
    for (const file of [{ ...chunk(""), map }, chunk(inline(map)), external("a.js.map", map)]) {
      expect(seoAssetsIn(ROOT, "client", [file], digests, [], ownTexts)).toEqual([])
    }
    const privateMap = { ...map, names: [heading] }
    const privateChunk = { ...chunk(""), map: privateMap, sourcemapFileName: "private.js.map" }
    const files = [privateChunk, external("private.js.map", privateMap)]
    expect(seoAssetsIn(ROOT, "prerender", files, digests, [], ownTexts)).toEqual([])
  })

  it("preserves the private prerender script and its generated external map", () => {
    const privateMap = mapOf(own.en)
    const privateChunk = {
      ...chunk(inline(privateMap)),
      map: privateMap,
      sourcemapFileName: "private.js.map",
    }
    expect(
      seoAssetsIn(
        ROOT,
        "prerender",
        [privateChunk, external("private.js.map", privateMap)],
        digests
      )
    ).toEqual([])
  })

  it("finds fragments and the invented SEO mark in maps, without matching ordinary source", () => {
    const fragment = mapOf(`export const title = ${JSON.stringify(ownTexts.en.home.title)}`)
    const sentinel = indexed(mapOf(inline(mapOf(`/* ${TEST_SEO_SENTINEL}pt-BR-title */`), true)))
    const ordinary = indexed(
      mapOf(null, "/* That's a style. */", 'let title = "Theme"', dataUrl('{"title":"Theme"}'))
    )
    expect(seoAssetsIn(ROOT, "client", [chunk(inline(fragment))], digests, [], ownTexts)).toEqual([
      "en",
    ])
    expect(
      seoAssetsIn(ROOT, "worker", [external("nested.js.map", sentinel)], digests, [], ownTexts)
    ).toEqual(["pt-BR"])
    expect(
      seoAssetsIn(ROOT, "client", [asset(`${inline(ordinary, true)}a{}`)], digests, [], ownTexts)
    ).toEqual([])
    expect(
      seoAssetsIn(
        ROOT,
        "client",
        [external("standalone.map", mapOf(`/* ${ownTexts.en.home.title} */`))],
        digests,
        [],
        ownTexts,
        [ownTexts.en.home.title]
      )
    ).toEqual([])
  })
})

describe("the aggregate source map budget", () => {
  it("resets the lexical context at each NUL-delimited member", () => {
    const seen: string[] = []
    const directive = inline(mapOf("a separate source"))
    const inspect = inspectSourceMaps((source) => seen.push(source))
    inspect.inline(inlineMapsIn(`\`unterminated\0${directive}`))
    expect(seen).toEqual(["a separate source"])
  })

  it("ends a directive at the end of its own kind of comment", () => {
    const url = `${dataUrl(JSON.stringify(mapOf("a source")))}#preview`
    for (const end of ["\n", "\r", "\u2028", "\u2029", "\0", " "]) {
      const line = inlineMapsIn(`a //# sourceMappingURL=${url}*/b*/${end}c`)
      expect(line).toEqual({ urls: [{ url: `${url}*/b*/`, comment: "//" }], residue: `a  ${end}c` })
      const block = inlineMapsIn(`a /*# sourceMappingURL=${url}*/b*/${end}c`)
      expect(block).toEqual({ urls: [{ url, comment: "/*" }], residue: `a  */b*/${end}c` })
    }
    const joined = `/*#sourceMappingURL=${url}*/a{}/*#sourceMappingURL=${url}*/b{}`
    expect(inlineMapsIn(joined).residue).toBe(" */a{} */b{}")
    // A percent sign writes data, so neither comment has a map that can be read.
    for (const text of [
      `//# sourceMappingURL=${url.replace("#", "%23")}*/b`,
      `/*# sourceMappingURL=${url.replace("#", "%23")}*/b`,
    ]) {
      expect(() => inspectSourceMaps(() => undefined).inline(inlineMapsIn(text))).toThrow(
        SOURCE_MAP_PROBLEM
      )
    }
  })

  it("charges the whole written URL of each comment, and reads a large fragment in one pass", () => {
    const json = JSON.stringify(mapOf("a source"))
    const url = `${dataUrl(json)}#preview`
    const inner = Buffer.byteLength(`${json}a source`)
    for (const [text, written] of [
      [`//# sourceMappingURL=${url}*/é*/`, `${url}*/é*/`],
      [`/*# sourceMappingURL=${url}*/é*/`, url],
    ] as const) {
      const bytes = Buffer.byteLength(written) + inner
      const seen: string[] = []
      const exact = { depth: 3, bytes, branches: 3 }
      inspectSourceMaps((source) => seen.push(source), exact).inline(inlineMapsIn(text))
      expect(seen).toEqual(["a source"])
      const small = inspectSourceMaps(() => undefined, { ...exact, bytes: bytes - 1 })
      expect(() => small.inline(inlineMapsIn(text))).toThrow(SOURCE_MAP_PROBLEM)
    }
    const large = `${url}${"*a/".repeat(2_000_000)}`
    for (const [open, close] of [
      ["//", "\n"],
      ["/*", "*/"],
    ] as const) {
      const directive = `${open}# sourceMappingURL=${large}${close}`
      const maps = inspectSourceMaps(() => undefined)
      const found = inlineMapsIn(`${directive}b`)
      maps.inline(found)
      expect(found.residue === ` ${close}b`).toBe(true)
      expect(maps.withoutRepresentedMaps(`"${directive}"b`).length).toBeLessThan(64)
    }
  })

  it("gives each text of a map once, already charged, and none that is over the limit", () => {
    const json = JSON.stringify(mapOf("a source"))
    const url = `${dataUrl(json)}#first%20one*/`
    const code = `//# sourceMappingURL=${url}`
    const size = Buffer.byteLength(url)
    const inner = Buffer.byteLength(`${json}a source`)
    const read = (bytes: number, text: string, inspect = true) => {
      const [sources, texts]: [string[], string[]] = [[], []]
      const maps = inspectSourceMaps(
        (source) => sources.push(source),
        { depth: 3, bytes, branches: 9 },
        undefined,
        (found) => texts.push(found)
      )
      let refused = false
      try {
        maps.inline(inlineMapsIn(text), inspect)
      } catch (error) {
        expect(error).toMatchObject({ message: SOURCE_MAP_PROBLEM, stack: "" })
        refused = true
      }
      return { sources, texts, refused }
    }
    const around = ["application/json;base64", "first%20one*/"]
    const closed = { sources: [], texts: around, refused: true }
    // The JSON comes last, when every part of it was inspected.
    const complete = { sources: ["a source"], texts: [...around, json], refused: false }
    expect(read(size + inner, code)).toEqual(complete)
    expect(read(size + inner - 1, code)).toEqual(closed)
    expect(read(size, code)).toEqual(closed)
    expect(read(size - 1, code)).toEqual({ sources: [], texts: [], refused: true })

    // After a map that cannot be read, the next ones stay closed, and their addresses are still a text.
    const wrong = "data:application/json,%7B"
    const all = `//# sourceMappingURL=${wrong}#wrong\n${code}\n/*# sourceMappingURL=${dataUrl(json)}*/`
    const bytes = Buffer.byteLength(`${wrong}#wrong${url}${dataUrl(json)}`) + 1
    const texts = ["application/json", "wrong", ...around, "application/json;base64"]
    const found = { sources: [], texts, refused: true }
    expect(read(bytes, all)).toEqual(found)
    expect(read(bytes, all, false)).toEqual({ ...found, refused: false })
    expect(read(size - 1, code, false)).toEqual({ sources: [], texts: [], refused: false })
  })

  it("takes out a represented directive by its own kind of comment", () => {
    const url = `${dataUrl(JSON.stringify(mapOf("a source")))}#preview`
    const maps = inspectSourceMaps(() => undefined)
    maps.inline(inlineMapsIn(`//# sourceMappingURL=${url}*/a\n/*# sourceMappingURL=${url}*/a`))
    for (const [text, rest] of [
      [`//# sourceMappingURL=${url}*/a`, "//# sourceMappingURL= "],
      [`/*# sourceMappingURL=${url}*/a`, "/*# sourceMappingURL= */a"],
      // Another fragment is another directive, which nobody inspected.
      [`//# sourceMappingURL=${url}`, `//# sourceMappingURL=${url}`],
      [`"//# sourceMappingURL=${url}*/a\\nb"`, '"//# sourceMappingURL= \\nb"'],
      [`&#47;/# sourceMappingURL&#61;${url}*/a\0b`, "&#47;/# sourceMappingURL&#61; \0b"],
      [
        `/*#sourceMappingURL=${url}*/b/*#sourceMappingURL=${url}*/c`,
        "/*#sourceMappingURL= */b/*#sourceMappingURL= */c",
      ],
    ] as const) {
      expect(maps.withoutRepresentedMaps(text), text).toBe(rest)
    }
  })

  it("takes out only the bytes of a represented directive, whatever wrote it, and keeps the others", () => {
    const url = `${dataUrl(JSON.stringify(mapOf("a source")))}#preview`
    const maps = inspectSourceMaps(() => undefined)
    maps.inline(inlineMapsIn(`//# sourceMappingURL=${url}\n/*# sourceMappingURL=${url}*/`))
    const [once, twice] = [url.replace(":", "&colon;"), url.replace(":", "&amp;colon;")]
    const html = (written: string) => `<i data-map="&#47;/# sourceMappingURL&#61;${written}"></i>`
    const frame = (written: string) =>
      `<iframe srcdoc="&lt;i data-map=&quot;&amp;#47;/# sourceMappingURL=${written}&quot;>"></iframe>`
    const script = (written: string) => String.raw`f("\/\/# sourceMappingURL=${written}\r\nb\x22")`
    const style = (written: string) => `<p style="/*# sourceMappingURL=${written}*/a:b&quot;"></p>`
    const around = `<a href="data:,x&quot;">&amp;quot;</a>\r\n\\x41\r&#13;\0`
    const escaped = url.replace("data:", String.raw`d\x61ta:`)
    for (const [write, written] of [
      [html, url],
      [html, once],
      [frame, once],
      [frame, twice],
      [script, url],
      [script, escaped],
      [style, once],
    ] as const) {
      for (const count of [1, 2]) {
        const textOf = (value: string) => around + `${write(value)}${around}`.repeat(count)
        expect(maps.withoutRepresentedMaps(textOf(written)), written).toBe(textOf(" "))
      }
    }
    // Each one has its own number of readings.
    const all = (one: string, two: string, three: string) =>
      [html(one), around, frame(two), script(three), around, html(two)].join("")
    expect(maps.withoutRepresentedMaps(all(once, twice, escaped))).toBe(
      [html(" "), around, frame(" "), script(" "), around, html(twice).replace(twice, " ")].join("")
    )
    const foreign = all(
      ...([once, twice, escaped].map((one) => `${one}b`) as [string, string, string])
    )
    expect(maps.withoutRepresentedMaps(foreign)).toBe(foreign)
  })

  it("reads the numbers of a reference as a page does, to know its directive again", () => {
    const secret = `data:text/plain;base64,${Buffer.from("a refused map").toString("base64")}`
    for (const [reference, shown] of [
      ...[
        ["&#128;", "\u20ac"],
        ["&#x80;", "\u20ac"],
        ["&#X9f", "\u0178"],
        ["&#150;", "\u2013"],
      ],
      ...[
        ["&#129;", "\u0081"],
        ["&#xD800;", "\ufffd"],
        ["&#0;", "\ufffd"],
        ["&#160;", "\u00a0"],
      ],
      ...[
        ["&#0000000000128;", "\u20ac"],
        ["&#99999999999;", "\ufffd"],
        ["&#x0000000020AC;", "\u20ac"],
      ],
    ] as const) {
      const maps = inspectSourceMaps(() => undefined)
      const directive = `//# sourceMappingURL=${secret}#`
      expect(() => maps.inline(inlineMapsIn(`${directive}${shown}`))).toThrow(SOURCE_MAP_PROBLEM)
      const around = `<a href="data:,x${reference}">${reference}</a>`
      const write = (written: string) =>
        `${around}<i a="//# sourceMappingURL=${written}"></i>${around}`
      expect(maps.withoutRepresentedMaps(write(`${secret}#${reference}`)), reference).toBe(
        write(" ")
      )
      const other = write(`${secret}#${reference}a`)
      expect(maps.withoutRepresentedMaps(other), reference).toBe(other)
    }
  })

  it("does not take a directive out of the fragment of a URL, and does beside it", () => {
    const maps = inspectSourceMaps(() => undefined)
    const url = dataUrl('{"version":3}')
    maps.inline(inlineMapsIn(`/*# sourceMappingURL=${url}*/`))
    const directive = (written: string) => `/*# sourceMappingURL=${written}*/`
    for (const link of [
      `<a href="data:,a#f${directive(url)}">`,
      `<a href=' data&colon;,a&num;f${directive(url)}'>`,
      `<i srcdoc="<a href=' data:,a#f${directive(url)}'>">`,
    ]) {
      const write = (written: string) =>
        `<style>${directive(written)}</style>${link}<i a="${directive(written)}"></i>`
      expect(maps.withoutRepresentedMaps(write(url)), link).toBe(write(" "))
    }
    // Before the "#", it is in the data of the URL, which the page also shows without it.
    const inData = (written: string) =>
      `<a href="data:text/css,a{}/*@ sourceMappingURL=${written}*/#f">`
    expect(maps.withoutRepresentedMaps(inData(url))).toBe(inData(" "))
  })

  it("takes out a represented directive with any length of spaces in each of its places", () => {
    const url = `${dataUrl(JSON.stringify(mapOf("a source")))}#preview`
    const maps = inspectSourceMaps(() => undefined)
    maps.inline(inlineMapsIn(`//# sourceMappingURL=${url}\n/*# sourceMappingURL=${url}*/`))
    const around = `<a href="data:,x&quot;">&amp;</a>\r\n\\x41\0`
    for (const length of [0, 1, 255, 256, 257, 300, 100_000]) {
      const [spaces, tabs] = [" ".repeat(length), "\t ".repeat(length / 2)]
      for (const gaps of [
        [spaces, "", ""],
        ["", tabs, ""],
        ["", "", spaces],
        [tabs, spaces, tabs],
      ]) {
        const [afterSign = "", beforeEquals = "", afterEquals = ""] = gaps
        const directive = `${afterSign}sourceMappingURL${beforeEquals}=${afterEquals}`
        for (const write of [
          (written: string) => `//#${directive}${written}\nb`,
          (written: string) => `/*@${directive}${written}*/b`,
          (written: string) => `<i a="&#47;/#${directive}${written.replace(":", "&colon;")}"></i>`,
          (written: string) =>
            String.raw`f("\/*\x23${directive}${written.replace("d", "\\x64")}*/")`,
        ]) {
          const text = around + write(url) + around
          // A difference of this size has to stay out of the report.
          expect(
            maps.withoutRepresentedMaps(text) === around + write(" ") + around,
            `${length}`
          ).toBe(true)
        }
      }
    }
    for (const entity of ["&#32;", "&Tab;", "&#x20;"]) {
      const write = (written: string) =>
        `<i a="//#${entity.repeat(300)}sourceMappingURL${entity.repeat(300)}=${entity.repeat(300)}${written}"></i>`
      expect(maps.withoutRepresentedMaps(write(url))).toBe(write(" "))
    }

    // Without its own comment, sign, name or value, it is another text, also when only a space is between them.
    const spaces = " ".repeat(300)
    for (const text of [
      `"//# sourceMappingURL=${spaces}" + "${url}"`,
      `"//# sourceMappingURL${spaces}${url}"`,
      `"// # sourceMappingURL=${spaces}${url}"`,
      `"# sourceMappingURL=${spaces}${url}"`,
      `//# sourceMappingURL=${spaces}\n${url}`,
      `//# sourceMappingURL=${spaces}\0${url}`,
      `//# sourceMappingURL=${spaces}a ${url}`,
      `//# sourcemappingurl=${spaces}${url}`,
    ]) {
      expect(maps.withoutRepresentedMaps(text), text).toBe(text)
    }
    const block = inspectSourceMaps(() => undefined)
    block.inline(inlineMapsIn(`/*#${spaces}sourceMappingURL=${spaces}${url}*/`))
    const line = `//# sourceMappingURL=${spaces}${url}`
    expect(block.withoutRepresentedMaps(line)).toBe(line)
    expect(block.withoutRepresentedMaps(`${line}\n/*# sourceMappingURL=${spaces}${url}*/`)).toBe(
      `${line}\n/*# sourceMappingURL=${spaces} */`
    )
  })

  it("decodes folded inline maps and folded JSON URLs in their sources", () => {
    const seen: string[] = []
    const source = `const data = "${foldedJson(own.en, " ")}#preview"`
    const map = indexed(mapOf(source))
    const url = foldedJson(JSON.stringify(map))
    const inspect = inspectSourceMaps((text) => seen.push(text))
    inspect.inline(inlineMapsIn(`//# sourceMappingURL=${url}#%ZZ`))
    expect(seen).toEqual([source, own.en])
    expect(() => inspect.inline(inlineMapsIn(`//# sourceMappingURL=${url}%21`))).toThrow(
      SOURCE_MAP_PROBLEM
    )
  })

  it("charges folded URLs in map sources before visiting their decoded values", () => {
    const url = "data:text/plain;base64,Y%20Q=="
    const seen: string[] = []
    inspectSourceMaps((text) => seen.push(text)).map(mapOf(url))
    expect(seen).toEqual([url, "a"])

    const inspect = inspectSourceMaps((text) => seen.push(text), {
      bytes: Buffer.byteLength(url) * 2,
      depth: 2,
      branches: 10,
    })
    seen.length = 0
    expect(() => inspect.map(mapOf(url))).toThrow(SOURCE_MAP_PROBLEM)
    expect(seen).toEqual([url])
  })

  it("counts depth through both index sections and inline maps", () => {
    const nested = indexed(mapOf(inline(indexed(mapOf("deep")))))
    const inspect = inspectSourceMaps(() => undefined, { depth: 2, bytes: 4096, branches: 50 })
    expect(() => inspect.map(nested)).toThrow(SOURCE_MAP_PROBLEM)
  })

  it("counts across distinct roots and all branches, including empty source slots", () => {
    const volume = inspectSourceMaps(() => undefined, { depth: 8, bytes: 8, branches: 20 })
    volume.map(mapOf("1234"))
    volume.map(mapOf("éé"))
    expect(() => volume.map(mapOf("!"))).toThrow(SOURCE_MAP_PROBLEM)
    const branches = inspectSourceMaps(() => undefined, { depth: 8, bytes: 4096, branches: 3 })
    branches.map(mapOf(null, null))
    expect(() => branches.map(mapOf())).toThrow(SOURCE_MAP_PROBLEM)
  })

  it("counts the bytes and every slot of the metadata in the same budget", () => {
    const limits = { depth: 8, bytes: 8, branches: 20 }
    const volume = inspectSourceMaps(() => undefined, limits)
    volume.map({ file: "12", sourceRoot: "34" })
    volume.map({ sources: ["é"], names: ["é"] })
    expect(() => volume.map({ sections: [{ url: "!" }] })).toThrow(SOURCE_MAP_PROBLEM)
    const branches = inspectSourceMaps(() => undefined, { depth: 8, bytes: 4096, branches: 5 })
    branches.map({ sources: [null, ""], names: [null, ""] })
    expect(() => branches.map({})).toThrow(SOURCE_MAP_PROBLEM)
    try {
      inspectSourceMaps(() => undefined, limits).map({ names: ["SECRET name"] })
      expect.unreachable()
    } catch (error) {
      expect(error).toMatchObject({ message: SOURCE_MAP_PROBLEM, stack: "" })
      expect(error).not.toHaveProperty("cause")
    }
  })

  it("charges a loose JSON only when it is a map, and does not parse one over the whole budget", () => {
    const limits = { depth: 8, bytes: 200, branches: 20 }
    const map = '{"versi\\u006fn":3e0,"sources":[],"names":["a"],"mapp\\u0069ngs":"AAAA"}'
    const inspect = inspectSourceMaps(() => undefined, limits)
    const foreign = '{"version":3,"sources":{},"mappings":"an ordinary text of another kind"}'
    for (let time = 0; time < 10; time += 1) expect(inspect.possibleMap(foreign)).toBe(false)
    expect(inspect.possibleMap(map)).toBe(true)
    expect(inspect.possibleMap(map)).toBe(true)
    expect(() => inspect.possibleMap(map)).toThrow(SOURCE_MAP_PROBLEM)

    const large = "A".repeat(limits.bytes)
    const separate = inspectSourceMaps(() => undefined, limits)
    expect(separate.possibleMap(`{"label":"${large}"}`)).toBe(false)
    // Its end is missing, so only its size could refuse it.
    for (const start of ['{"version":3,"mappings":"', '{"s\\u006furcesContent":["']) {
      expect(() => separate.possibleMap(start + large)).toThrow(SOURCE_MAP_PROBLEM)
    }
    expect(separate.possibleMap(map)).toBe(true)
  })

  it("reads references only as names, without following them, and closes parsing failures", () => {
    const seen: string[] = []
    const inspect = inspectSourceMaps((source) => seen.push(source))
    const opaque = Buffer.from(JSON.stringify(mapOf("ignored content"))).toString("base64")
    const comment = "//# sourceMappingURL=https://example.invalid/private.map"
    const directive = `//# sourceMappingURL=${dataUrl("SECRET invalid {")}`
    inspect.map({
      ...mapOf(opaque, comment),
      file: "private.js",
      sourceRoot: "https://example.invalid/",
      sources: ["../../seo/en.json", null, opaque],
      names: [directive],
      sections: [{ url: "https://example.invalid/indexed.map" }],
    })
    // Only what the map says: nothing of a file, an address, a directive or a decoded payload.
    expect(seen).toEqual([
      ...["private.js", "https://example.invalid/", "../../seo/en.json", opaque, directive],
      ...[opaque, comment, "https://example.invalid/indexed.map"],
    ])
    const malformed = () =>
      inspect.inline(inlineMapsIn(`//# sourceMappingURL=${dataUrl("SECRET invalid {")}`))
    expect(malformed).toThrow(SOURCE_MAP_PROBLEM)
    try {
      malformed()
    } catch (error) {
      expect(error).toMatchObject({ message: SOURCE_MAP_PROBLEM, stack: "" })
      expect(error).not.toHaveProperty("cause")
    }
  })
})

describe("closing SEO asset errors at the application build", () => {
  const marker = "portfolio-seo-asset-refusal: synthetic"
  const refusals = new Map([[marker, ["en"] as const]])
  const message = "SEO texts are only for the generation of the pages: en.json"

  it("removes the worker and wrapper diagnostics, including nested plugin messages and stacks", () => {
    const leaf = new Error(`[postcss] ${marker}\n/app/seo/en.json: SENTINEL`)
    const nested = new AggregateError([leaf], "worker wrapped the SEO error with a path")
    const wrapper = new Error("parent decorated the worker error", { cause: nested })
    const failure = closeSeoAssetFailure(wrapper, refusals)
    expect(failure).toMatchObject({ message, stack: "" })
    expect(failure).not.toHaveProperty("cause")
    expect(failure).not.toHaveProperty("errors")
  })

  it("leaves unrelated failures alone and retains their messages in a mixed failure", () => {
    const unrelated = new Error("unrelated worker syntax error")
    expect(closeSeoAssetFailure(unrelated, refusals)).toBe(unrelated)
    const mixed = new AggregateError([new Error(marker), unrelated], "raw worker diagnostics")
    expect(closeSeoAssetFailure(mixed, refusals)).toMatchObject({
      message: `${message}\n${unrelated.message}`,
      stack: "",
    })
  })

  it("closes a data URL budget refusal without losing an independent bundle error", () => {
    const leaf = new Error(`decorated plugin error: ${marker}\nprivate frame`)
    const independent = new Error("ordinary bundle failure")
    const mixed = new AggregateError([leaf, independent], "unclosed bundle message")
    const failure = closeSeoAssetFailure(mixed, new Map([[marker, DATA_URL_PROBLEM]]))
    expect(failure).toMatchObject({
      message: `${DATA_URL_PROBLEM}\n${independent.message}`,
      stack: "",
    })
    expect(failure).not.toHaveProperty("cause")
  })

  it("closes inspection failures from a nested worker before the application can write", async () => {
    const { plugin, workerPlugins } = guardSeoAssets(digests, ownTexts)
    const parent = workerPlugins()[0]
    const nested = workerPlugins()[0]
    const generate = nested?.generateBundle
    const start = plugin.buildApp
    if (
      parent === nested ||
      !generate ||
      typeof generate === "function" ||
      !start ||
      typeof start === "function"
    ) {
      throw new Error("missing separate build hooks")
    }
    const invalid = external(
      "nested.js.map",
      mapOf(`//# sourceMappingURL=${dataUrl("SENTINEL {")}`)
    )
    const independent = new Error("ordinary build failure")
    let wrote = false
    const builder = {
      async build() {
        let worker: Error | undefined
        try {
          await Reflect.apply(generate.handler, { environment: { config: { root: ROOT } } }, [
            {},
            { [invalid.fileName]: invalid },
            false,
          ])
        } catch (error) {
          worker = new Error("worker diagnostic including SENTINEL", { cause: error })
        }
        // Only the error of the worker has the cause: the parent has none.
        if (worker) {
          throw new AggregateError([worker, independent], "parent diagnostic including SENTINEL")
        }
        wrote = true
        return { output: [] }
      },
    } as unknown as Parameters<typeof start.handler>[0]
    await start.handler.call({} as ThisParameterType<typeof start.handler>, builder)
    const environment = { name: "client" } as Parameters<typeof builder.build>[0]
    await expect(builder.build(environment)).rejects.toMatchObject({
      message: `${SOURCE_MAP_PROBLEM}\n${independent.message}`,
      stack: "",
    })
    expect(wrote).toBe(false)
  })
})

describe("refusing resolved SEO imports before loading or linking", () => {
  const buildWith = async (
    plugin: ReturnType<typeof guardSeoAssets>["plugin"],
    run: () => void
  ) => {
    const start = plugin.buildApp
    if (!start || typeof start === "function") throw new Error("missing build hook")
    const builder = {
      async build() {
        run()
        return { output: [] }
      },
    } as unknown as Parameters<typeof start.handler>[0]
    await start.handler.call({} as ThisParameterType<typeof start.handler>, builder)
    return builder.build({ name: "client" } as Parameters<typeof builder.build>[0])
  }
  const loadIn = (plugin: ReturnType<typeof guardSeoAssets>["plugin"], name: string) => {
    const load = plugin.load
    if (!load || typeof load === "function") throw new Error("missing ordered load hook")
    expect(load.order).toBe("pre")
    return (path: string) =>
      Reflect.apply(load.handler, { environment: { name, config: { root: ROOT } } }, [
        `${ROOT}/${path}`,
      ])
  }

  it.each([
    { environment: "client", file: "en.json", locale: "en" },
    { environment: "client", file: "pt-BR.json?raw", locale: "pt-BR" },
    { environment: "ssr", file: "en.json?raw", locale: "en" },
    { environment: "ssr", file: "pt-BR.json?probe#part", locale: "pt-BR" },
    { environment: "prerender", file: "en.json", locale: "en" },
    { environment: "prerender", file: "pt-BR.json?raw&probe", locale: "pt-BR" },
    { environment: "prerender", file: "en.json?raw", locale: "en", folder: "test/seo" },
  ])("refuses $environment loading $file with a closed diagnostic", async (one) => {
    const { environment, file, locale, folder = "seo" } = one
    const path = `${folder}/${file}`
    const { plugin } = guardSeoAssets(digests)
    const load = loadIn(plugin, environment)
    let reachedReader = false
    const rejected = buildWith(plugin, () => {
      try {
        load(path)
        reachedReader = true
      } catch (error) {
        throw new Error("Rolldown quoting /app/importer.ts and SENTINEL", { cause: error })
      }
    })
    await expect(rejected).rejects.toMatchObject({
      message: `SEO texts are only for the generation of the pages: ${locale}.json`,
      stack: "",
    })
    await expect(rejected).rejects.not.toHaveProperty("cause")
    expect(reachedReader).toBe(false)
  })

  it("leaves the private raw loader, homonyms and other modules alone", async () => {
    const { plugin } = guardSeoAssets(digests)
    const prerender = loadIn(plugin, "prerender")
    const client = loadIn(plugin, "client")
    const unrelated = new Error("ordinary missing export")
    await expect(
      buildWith(plugin, () => {
        expect(prerender("seo/en.json?raw")).toBeUndefined()
        expect(prerender("seo/pt-BR.json?raw")).toBeUndefined()
        expect(client("src/site/url-probe/seo/en.json")).toBeUndefined()
        expect(client("src/site/probe.ts")).toBeUndefined()
        throw unrelated
      })
    ).rejects.toBe(unrelated)
  })

  it("carries prior load refusals to the bundle and retains an independent error", async () => {
    const { plugin } = guardSeoAssets(digests)
    const load = loadIn(plugin, "client")
    const generate = plugin.generateBundle
    if (!generate || typeof generate === "function") throw new Error("missing bundle hook")
    const rejected = buildWith(plugin, () => {
      for (const path of ["seo/en.json?raw", "test/seo/pt-BR.json"]) {
        try {
          load(path)
        } catch {
          // Even if another plugin handles these failures, the application may not write.
        }
      }
      let refusal: unknown
      try {
        Reflect.apply(
          generate.handler,
          { environment: { name: "client", config: { root: ROOT } } },
          [{}, {}, false]
        )
      } catch (error) {
        refusal = error
      }
      // The refusal is only one of the errors: the wrapper has no cause.
      if (refusal) {
        throw new AggregateError([refusal, new Error("ordinary build failure")], "private wrapper")
      }
    })
    await expect(rejected).rejects.toMatchObject({
      message:
        "SEO texts are only for the generation of the pages: en.json, pt-BR.json\nordinary build failure",
      stack: "",
    })
    await expect(rejected).rejects.not.toHaveProperty("cause")
  })
})

it("checks a resolved CSS alias before the caller can read it and keeps other resolutions", async () => {
  let css = true
  const unrelated = new Error("ordinary resolution failed")
  const resolved = { external: false, moduleSideEffects: true, attributes: {}, meta: {} }
  const found = { ...resolved, id: `${ROOT}/src/site/url-probe/seo/en.json` }
  const checked = guardedCssAliases(
    [{ find: "@probe", replacement: `${ROOT}/styles/probe.css` }],
    () => css,
    (id) => {
      if (seoFileOf(ROOT, id)) throw new Error("closed refusal")
    }
  )
  const custom = checked[0]?.customResolver
  const resolver = typeof custom === "function" ? custom : custom?.resolveId
  if (!resolver) throw new Error("missing CSS resolver")
  const resolveTo = (id: string) => {
    if (id === "unrelated") throw unrelated
    return id === "ordinary" ? found : { ...resolved, id: `${ROOT}/seo/en.json` }
  }
  const context = { resolve: async (id: string) => resolveTo(id) } as ThisParameterType<
    typeof resolver
  >
  const use = (id: string) =>
    resolver.call(context, id, undefined, {
      isEntry: false,
      kind: "import-rule",
      attributes: {},
      importerRawId: undefined,
      importerAttributes: {},
      importerPhase: "evaluation",
    })
  await expect(use("protected")).rejects.toThrow("closed refusal")
  await expect(use("ordinary")).resolves.toBe(found)
  await expect(use("unrelated")).rejects.toBe(unrelated)
  css = false
  await expect(use("protected")).resolves.toEqual({ ...resolved, id: `${ROOT}/seo/en.json` })
})

it("closes a worker CSS refusal in the application's build without reaching the read", async () => {
  const { plugin, workerPlugins } = guardSeoAssets(digests)
  const setup = workerPlugins()[0]?.configResolved
  const start = plugin.buildApp
  if (typeof setup !== "function" || !start || typeof start === "function") {
    throw new Error("missing build hooks")
  }
  let read = false
  const resolveAlias: (source: string) => Promise<string> = async () => `${ROOT}/seo/en.json`
  const css = {
    async handler() {
      await config.createResolver()("@probe")
      read = true
    },
  }
  const config = {
    root: ROOT,
    createResolver: () => resolveAlias,
    plugins: [
      { name: "vite:asset-import-meta-url", transform: { handler: () => undefined } },
      { name: "vite:css", transform: css },
    ],
  }
  setup.call(
    {} as ThisParameterType<typeof setup>,
    config as unknown as Parameters<typeof setup>[0]
  )

  const builder = {
    async build() {
      try {
        await css.handler()
      } catch (error) {
        throw new Error("decorated worker error", { cause: error })
      }
      return { output: [] }
    },
  } as unknown as Parameters<typeof start.handler>[0]
  await start.handler.call({} as ThisParameterType<typeof start.handler>, builder)
  const environment = { name: "client" } as Parameters<typeof builder.build>[0]
  await expect(builder.build(environment)).rejects.toMatchObject({
    message: "SEO texts are only for the generation of the pages: en.json",
    stack: "",
  })
  expect(read).toBe(false)
})

// The proofs of the images of the web, on invented texts, files and answers (Spec 005, CA-48).
import assert from "node:assert/strict"
import { rmSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { experienceItem, projectItem } from "../../../../apps/web/src/test/content.ts"
import { DISCOVERY_FILES, discoveryFile } from "../../../../apps/web/src/site/discovery-files.ts"
import { jsonForScript } from "../../../../apps/web/src/site/seo.ts"
import { TEST_SEO_SENTINEL } from "../../../../apps/web/src/site/seo-origin.ts"
import { inventedSeo, seoFilesOf, withSpareBits } from "../../../../apps/web/src/test/seo.ts"
import {
  appOf,
  directory,
  distOf,
  FIELDS,
  homeOf,
  HOSTILE,
  hostile,
  inAttribute,
  inText,
  LOCALES,
  long,
  MISSING,
  originOf,
  PAGES,
  save,
  SITE,
  tar,
  write,
} from "../helpers/invented-web.mts"
import { type Answer, readAnswer, statusProblems } from "../helpers/web-answer.mts"
import {
  answerProblems,
  buildProblems,
  expectedOf,
  htmlTextPlaces,
  pageTextProblems,
  pathsOfPages,
  type Route,
} from "../helpers/web-build.mts"
import { imageTextProblems } from "../helpers/web-layers.mts"
import {
  commonTexts,
  contentTexts,
  MARKS,
  type Origin,
  placesIn,
  readOrigin,
  seoTexts,
  soughtOf,
} from "../helpers/web-texts.mts"

const ROOT = resolve(import.meta.dirname, "../../../..")
const COMMON = ["Skip to content"]
const [REAL, INVENTED] = [originOf("site"), originOf("test")]
const PAIRS = [
  [REAL, INVENTED],
  [INVENTED, REAL],
  [hostile(REAL), hostile(INVENTED)],
  [hostile(INVENTED), hostile(REAL)],
] as const

// The files of an origin whose headings are the addresses of its homes, which its heads also have.
const withAddresses = (origin: Origin, site: string) => {
  const addresses = { en: `${site}/`, "pt-BR": `${site}/pt-br` }
  const seoOf = <Locale extends "en" | "pt-BR">(locale: Locale) => ({
    locale,
    home: { ...origin.seo[locale].home, heading: addresses[locale] },
  })
  const own: Origin = { ...origin, seo: { en: seoOf("en"), "pt-BR": seoOf("pt-BR") } }
  const pageOf = (locale: "en" | "pt-BR") =>
    homeOf(own, locale, "", site).replace(
      "</head>",
      [
        `<link rel="alternate" hreflang="en" href="${addresses.en}">`,
        `<link rel="alternate" hreflang="pt-BR" href="${addresses["pt-BR"]}">`,
        `<link rel="alternate" hreflang="x-default" href="${addresses.en}">`,
        `<meta property="og:url" content="${addresses[locale]}"></head>`,
      ].join("")
    )
  const files: Record<string, string | Buffer> = {
    ...distOf(own),
    "client/index.html": pageOf("en"),
    "client/pt-br/index.html": pageOf("pt-BR"),
  }
  return { own, addresses, files }
}

// The files of discovery of an image, which only has the homes.
const discoveryOf = (site: string): Record<string, string> => {
  const pages = {
    home: { en: "/", "pt-BR": "/pt-br" },
    ...{ about: {}, experience: {}, projects: {}, blog: {}, contact: {} },
  }
  return Object.fromEntries(
    DISCOVERY_FILES.map((name) => [`client/${name}`, discoveryFile(name, site, pages) ?? ""])
  )
}

// No problem may have a word of a text, however it is written.
const isClosed = (problems: readonly string[], origins: readonly Origin[]) => {
  const said = problems.join("\n")
  const texts = origins.flatMap((origin) => [...seoTexts(origin), ...contentTexts(origin)])
  assert.deepEqual(placesIn(said, soughtOf(texts, []).sought), [])
  assert.equal(said.includes("Invented"), false)
}

describe("forms of a text in the files of an image (CA-48)", () => {
  it("are the ones that each writer gives it", () => {
    const json = JSON.stringify(HOSTILE)
    const ascii = (text: string) =>
      text.replaceAll(
        /[^\0-\x7f]/g,
        (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`
      )
    const written: Record<string, string> = {
      "as it is": HOSTILE,
      "a text of Astro": inText(HOSTILE),
      "an attribute of Astro": inAttribute(HOSTILE),
      "an attribute with another escape": HOSTILE.replaceAll("&", "&amp;").replaceAll('"', "&#34;"),
      "a text of React": inText(HOSTILE).replaceAll("&#39;", "&#x27;"),
      "a data script": jsonForScript({ a: HOSTILE }),
      "a string of a script": `const a = ${json}`,
      "a string between single quotes": `const a = '${HOSTILE.replaceAll("'", "\\'")}'`,
      "a script that is only ASCII": ascii(json),
      "a script that is only ASCII, in capitals": ascii(json).replaceAll(
        /\\u([0-9a-f]{4})/g,
        (_, code: string) => `\\u${code.toUpperCase()}`
      ),
      "a script with short escapes": json
        .replaceAll("ç", "\\xe7")
        .replaceAll("ã", "\\xe3")
        .replaceAll("\u{1F600}", "\\u{1f600}"),
      "the props of an island": inText(JSON.stringify({ a: [0, HOSTILE] })),
      "a source map": JSON.stringify({ sourcesContent: [`const a = ${json}`] }),
      "an address": encodeURIComponent(HOSTILE),
      "a query": new URLSearchParams({ a: HOSTILE }).toString().replaceAll("%27", "'"),
      ...Object.fromEntries(
        ["", "a", "ab", "abc"].flatMap((before) => [
          [
            `Base64 after ${before.length}`,
            Buffer.from(`${before}${HOSTILE} and more`).toString("base64"),
          ],
          // The letters before it are of the same alphabet.
          [
            `Base64 beside ${before.length}`,
            `;${before}${Buffer.from(HOSTILE).toString("base64")}`,
          ],
        ])
      ),
    }
    const { sought } = soughtOf([{ place: "it", text: HOSTILE }], [])
    for (const [name, form] of Object.entries(written)) {
      assert.deepEqual(placesIn(Buffer.from(`before ${form} after`), sought), ["it"], name)
      // The same forms of another text are not it.
      const other = form.replaceAll("simples", "simpres")
      if (other !== form) assert.deepEqual(placesIn(other, sought), [], name)
    }
    // A page inside a map inside a script: each depth has its own escapes.
    const page = `<div data-a="${inText(JSON.stringify([HOSTILE]))}">`
    const map = JSON.stringify({ sourcesContent: [`const a = ${JSON.stringify(page)}`] })
    assert.deepEqual(placesIn(map, sought), ["it"])
    assert.deepEqual(placesIn(`a,${Buffer.from(map).toString("base64")}`, sought), ["it"])
  })

  it("finds foreign fields and marks through indexed maps, inline maps and JSON URLs", () => {
    const value = "Another distinctive café heading"
    const { sought } = soughtOf(
      [{ place: "foreign heading", key: "heading", text: value }, ...MARKS],
      []
    )
    const encoded = (text: string) => Buffer.from(text).toString("base64")
    const json = JSON.stringify({ heading: value, description: MARKS[1]?.text })
    const leaf = {
      version: 3,
      sourcesContent: [`const url = "data:application/json;base64,${encoded(json)}"`],
    }
    const indexed = (map: unknown) => ({ version: 3, sections: [{ map }] })
    const inner = `/*# sourceMappingURL=data:application/json,${encodeURIComponent(JSON.stringify(indexed(leaf)))} */`
    const outer = JSON.stringify(indexed({ version: 3, sourcesContent: [inner] }))
    assert.deepEqual(placesIn(outer, sought), ["foreign heading", "the mark of the test SEO"])
    assert.deepEqual(placesIn(`ordinary\0${outer}\0more`, sought), [
      "foreign heading",
      "the mark of the test SEO",
    ])
    assert.deepEqual(
      placesIn(`//# sourceMappingURL=data:application/json;base64,${encoded(outer)}`, sought),
      ["foreign heading", "the mark of the test SEO"]
    )
    assert.deepEqual(
      placesIn(JSON.stringify(indexed({ ...leaf, sourcesContent: ["ordinary"] })), sought),
      []
    )
  })

  it("reports malformed and oversized maps without returning their contents", () => {
    const mapUrl = `//# sourceMappingURL=data:application/json,${encodeURIComponent("{SENTINEL invalid")}`
    assert.deepEqual(placesIn(mapUrl, []), ["Source maps could not be safely checked"])
    const map = JSON.stringify({ version: 3, sourcesContent: Array<null>(4096).fill(null) })
    assert.deepEqual(placesIn(`${map}\0${map}`, []), ["Source maps could not be safely checked"])
  })

  it("finds each metadata text of a map without sources, and only takes a map for one", () => {
    const phrase = "Distinct synthetic data value"
    const { sought } = soughtOf([{ place: "synthetic place", text: phrase }], [])
    const refusal = "Source maps could not be safely checked"
    const base64 = (text: string) => Buffer.from(text).toString("base64")
    const map = { version: 3, sources: [null, "ordinary.ts"], names: [], mappings: "" }
    const surfaces = (value: object) => {
      const json = JSON.stringify(value)
      const script = `//# sourceMappingURL=data:application/json;base64,${base64(json)}`
      return [
        placesIn(json, sought),
        placesIn(`ordinary\0${script}\0more`, sought),
        htmlTextPlaces(`<script>${script}</script>`, sought),
      ]
    }
    const escaped = String.raw`\u0044${phrase.slice(1)}`
    for (const text of [phrase, escaped, encodeURIComponent(phrase)]) {
      for (const leaking of [
        { ...map, sources: [text] },
        { ...map, sourceRoot: text },
        { ...map, file: text },
        { ...map, names: [null, text] },
        { version: 3, sections: [{ url: text }] },
        { version: 3, sections: [{ map: { ...map, file: text } }] },
      ]) {
        for (const places of surfaces(leaking)) assert.deepEqual(places, ["synthetic place"])
      }
    }
    const [start, end] = [phrase.slice(0, 18), phrase.slice(18)]
    for (const places of surfaces({ ...map, file: start, sourceRoot: end, names: [start, end] })) {
      assert.deepEqual(places, [])
    }

    // The budget tells which JSON was read as a map.
    const names = Array<null>(8192).fill(null)
    assert.deepEqual(placesIn(JSON.stringify({ ...map, names }), sought), [refusal])
    for (const other of [
      { version: 3, file: "a.js", names },
      { version: 3, mappings: "", names },
      { version: 2, sources: [], mappings: "", names },
      { sources: [], mappings: "", names },
      { version: 3, sources: [], mappings: {}, names },
    ]) {
      assert.deepEqual(placesIn(JSON.stringify(other), sought), [])
    }
    const wide = JSON.stringify({ ...map, names: [phrase, ...names] })
    assert.deepEqual(placesIn(wide, sought), ["synthetic place", refusal])
    const next = JSON.stringify({ ...map, sources: [`data:text/plain;base64,${base64(phrase)}`] })
    const refused = JSON.stringify({ ...map, names })
    assert.deepEqual(placesIn(`${refused}\0${next}`, sought), ["synthetic place", refusal])
  })

  it("takes a map for one however JSON writes its keys and its version, in the same budget", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "synthetic place", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const refusal = "Source maps could not be safely checked"
    const base64 = (text: string) => Buffer.from(text).toString("base64")
    const inNumbers = (key: string) =>
      [...key].map((one) => `\\u00${one.charCodeAt(0).toString(16).toUpperCase()}`).join("")
    const written = (json: string) => [
      json,
      json.replace('"mappings"', '"mapp\\u0069ngs"').replace('"sections"', '"sect\\u0069ons"'),
      json.replace('"version":3', '"versi\\u006fn" : 3e0').replace('"names"', '"n\\u0061mes"'),
      ...["3.0", "30e-1", "0.3E1", "3E+0"].map((version) =>
        json.replace('"version":3', `"version":${version}`)
      ),
      json.replaceAll(
        /"(version|sources|names|mappings|sections|map|sourcesContent)":/g,
        (_, key: string) => `"${inNumbers(key)}":`
      ),
    ]
    const nulls = (length: number) => Array<null>(length).fill(null)
    const bare = { version: 3, sources: [], names: nulls(8191), mappings: "" }
    const withSources = { version: 3, sourcesContent: nulls(8191) }
    // The map itself is the last of the 8192 entries.
    for (const map of [bare, withSources]) {
      for (const json of written(JSON.stringify(map))) assert.deepEqual(placesIn(json, sought), [])
    }
    for (const map of [
      { ...bare, names: nulls(8192) },
      { ...withSources, sourcesContent: nulls(8192) },
      { version: 3, sections: nulls(8192) },
    ]) {
      for (const json of written(JSON.stringify(map))) {
        assert.deepEqual(placesIn(json, sought), [refusal])
        assert.deepEqual(placesIn(`ordinary\0${json}\0${base64(beside)}`, sought), [
          "beside it",
          refusal,
        ])
      }
    }
    // Two maps share the entries.
    const half = written(JSON.stringify({ ...bare, names: nulls(4096) }))
    assert.deepEqual(placesIn(half.slice(0, 2).join("\0"), sought), [refusal])

    const nested = (levels: number): object =>
      levels === 1
        ? { ...bare, names: [] }
        : { version: 3, sections: [{ map: nested(levels - 1) }] }
    for (const json of written(JSON.stringify(nested(12))))
      assert.deepEqual(placesIn(json, sought), [])
    for (const json of written(JSON.stringify(nested(13)))) {
      assert.deepEqual(placesIn(json, sought), [refusal])
    }

    // What is not a map spends nothing, whatever it has and however often it is there.
    const names = nulls(8192)
    for (const other of [
      { version: 3, file: "a.js", names },
      { version: 2, sources: [], names, mappings: "" },
      { version: "3", sources: [], names, mappings: "" },
      { version: 3, sources: {}, names, mappings: "" },
      { version: 1, sections: names },
      { a: { version: 3, sources: [], names, mappings: "" } },
    ]) {
      for (const json of written(JSON.stringify(other))) {
        const around = [json, json, JSON.stringify(bare), base64(beside)].join("\0")
        assert.deepEqual(placesIn(around, sought), ["beside it"])
      }
    }
    for (const version of ["3.5", "3e1", "-3", "30"]) {
      const json = JSON.stringify({ ...bare, names }).replace('"version":3', `"version":${version}`)
      assert.deepEqual(placesIn(json, sought), [])
    }

    // The sources of a refused map stay closed. One that has no sources hides nothing in its bytes.
    const url = `data:text/plain;base64,${base64(phrase)}`
    const refused = { version: 3, sourcesContent: [`//# sourceMappingURL=${url}`] }
    for (const json of written(JSON.stringify(refused))) {
      assert.deepEqual(placesIn(json, sought), [refusal])
      assert.deepEqual(placesIn(`${json}\0${json}`, sought), [refusal])
    }
    const wide = JSON.stringify({ ...bare, names })
    for (const json of written(JSON.stringify({ ...bare, sources: [url], names: [] }))) {
      assert.deepEqual(placesIn(`${wide}\0${json}`, sought), ["synthetic place", refusal])
    }
  })

  it("separates literal URLs from the directives checked in files, decoded sources and HTML", () => {
    const phrase = "Distinct synthetic data value"
    const { sought } = soughtOf([{ place: "synthetic place", text: phrase }], [])
    const marker = "//# sourceMappingURL=data:application/json;base64,"
    const literal = `console.log("${marker}")`
    const payload = Buffer.from(phrase).toString("base64")
    const wrong = `${marker}${payload}`
    const ordinaryUrl = `console.log("${wrong}")`
    const nested = Buffer.from(JSON.stringify({ sourcesContent: [phrase] })).toString("base64")
    const source = `${literal}; ${marker}${nested}`
    const refusal = "Source maps could not be safely checked"
    assert.deepEqual(placesIn(literal, sought), [])
    assert.deepEqual(placesIn(ordinaryUrl, sought), ["synthetic place"])
    assert.deepEqual(placesIn(`${wrong}\n${ordinaryUrl}`, sought), ["synthetic place", refusal])
    assert.deepEqual(placesIn(JSON.stringify({ sourcesContent: [source] }), sought), [
      "synthetic place",
    ])
    assert.deepEqual(htmlTextPlaces(`<script>${literal}</script>`, sought), [])
    assert.deepEqual(htmlTextPlaces(`<script>${literal}; ${wrong}</script>`, sought), [refusal])
    const encodedScheme = wrong.replace("data:", "d&#97;ta:")
    const attribute = `<div data-map="${encodedScheme}"></div>`
    assert.deepEqual(htmlTextPlaces(attribute, sought), [refusal])
    const frame = `<iframe srcdoc="${inAttribute(attribute)}"></iframe>`
    assert.deepEqual(htmlTextPlaces(frame, sought), [refusal])
    assert.deepEqual(
      htmlTextPlaces(`<script>${wrong}</script><script>${ordinaryUrl}</script>`, sought),
      ["synthetic place", refusal]
    )
  })

  it("checks maps after single-line CSS URLs and JS block and division boundaries", () => {
    const { sought } = soughtOf(MARKS, [])
    const data = (...sourcesContent: string[]) => {
      const payload = Buffer.from(JSON.stringify({ sourcesContent })).toString("base64")
      return `data:application/json;base64,${payload}`
    }
    const escaped = String.raw`\u0066${TEST_SEO_SENTINEL.slice(1)}en-title`
    const map = data(`//# sourceMappingURL=${data(`const title = "${escaped}"`)}`)
    const script = (url: string) => `if (ok) {} /['\`]/.test(x); //# sourceMappingURL=${url}`
    const css = (url: string) =>
      `a{background:url(//example.invalid/a)}/*# sourceMappingURL=${url}*/`
    const cssImport = (url: string) =>
      `@import url(//example.invalid/a);/*# sourceMappingURL=${url}*/`
    const division = (url: string) => "`${{} / 2 //# sourceMappingURL=" + url + "\n}`"
    const minified = (url: string) => `x.replace(/\`/g,"");//# sourceMappingURL=${url}`
    const nextLine = (url: string) => `x.replace(/\`/g,"")\n//# sourceMappingURL=${url}`
    const declared = (url: string) => `function f(){}/\`/.test(x)\n//# sourceMappingURL=${url}`
    const updated = (url: string) => `n++ / 2; //# sourceMappingURL=${url}`
    const operators = [
      'const x = "" + /`/.source;',
      "const kind = typeof /[`]/;",
      "a++ + /`/.source;",
      "for (const a of /`/.source) b(a);",
      "obj.typeof / 2;",
      "of / 2;",
    ].flatMap((before) =>
      ["", "\n"].map((space) => (url: string) => `${before}${space}//# sourceMappingURL=${url}`)
    )
    const percentage = (url: string) => `a{font:100%/1.5 serif}/*# sourceMappingURL=${url}*/`
    for (const code of [
      ...[script, css, cssImport, division],
      ...[minified, nextLine, declared, updated],
      ...[...operators, percentage],
    ]) {
      assert.deepEqual(placesIn(code(map), sought), ["the mark of the test SEO"])
      assert.deepEqual(placesIn(code("data:application/json,%7B"), sought), [
        "Source maps could not be safely checked",
      ])
    }
    const literal = `const n = {} / 2; console.log("//# sourceMappingURL=${map}");`
    assert.deepEqual(placesIn(literal, sought), [])
    const afterPattern = `x.replace(/\`/g, "//# sourceMappingURL=data:application/json,%7B")`
    assert.deepEqual(placesIn(afterPattern, sought), [])
  })

  it("keeps map failures and independent matches when combining HTML and byte searches", () => {
    const unsafe = "//# sourceMappingURL=data:application/json,%7BSENTINEL"
    const { sought } = soughtOf(
      [{ place: "foreign field", text: "Distinct synthetic heading" }],
      []
    )
    const html = `<!-- Distinct synthetic heading --><script>${unsafe}</script>`
    const viaAttribute = `<!-- Distinct synthetic heading --><div data-src="&#47;${unsafe.slice(1)}"></div>`
    const expected = ["foreign field", "Source maps could not be safely checked"]
    assert.deepEqual(placesIn(html, sought), expected)
    assert.deepEqual(htmlTextPlaces(Buffer.from(html), sought), expected)
    assert.deepEqual(htmlTextPlaces(viaAttribute, sought), expected)
    const encoded = Buffer.from("Distinct synthetic heading").toString("base64")
    assert.deepEqual(placesIn(`${unsafe}\n${encoded}`, sought), expected)
  })

  it("finds short Base64 blocks in explicit URLs, and keeps NUL-delimited files separate", () => {
    const phrase = "Distinct synthetic data value"
    const { sought } = soughtOf([{ place: "synthetic place", text: phrase }], [])
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const prefix = "data:text/plain;base64,"
    const pieces = base64(phrase).match(/.{1,4}/g) ?? []
    assert.deepEqual(placesIn(prefix + pieces.join("%20%09%0A%0C%0D"), sought), ["synthetic place"])
    const map = JSON.stringify({ sourcesContent: [`"${prefix}${pieces.join(" ")}"`] })
    assert.deepEqual(placesIn(`//# sourceMappingURL=${prefix}${base64(map)}`, sought), [
      "synthetic place",
    ])
    const html = `<div data-probe="${prefix}${pieces.join("&#32;")}"></div>`
    assert.deepEqual(htmlTextPlaces(html, sought), ["synthetic place"])
    const invalidCss = `<div style="background:url(d&#97;ta:text/plain;base64,${base64(phrase)}%29)"></div>`
    assert.deepEqual(htmlTextPlaces(invalidCss, sought), [])
    assert.deepEqual(
      placesIn(`"${prefix}${pieces.slice(0, 4).join(" ")}\0${pieces.slice(4).join(" ")}"`, sought),
      []
    )
    for (const invalid of ["%2E", "%C2%A0", "%0B", "\u00a0", "-", "_"]) {
      assert.deepEqual(placesIn(`"${prefix}${base64(phrase)}${invalid}"`, sought), [])
    }
    assert.deepEqual(placesIn(base64(phrase), sought), ["synthetic place"])
    const url = prefix + base64(phrase)
    const rejectedMap = `//# sourceMappingURL=${url}`
    assert.deepEqual(placesIn(rejectedMap, sought), ["Source maps could not be safely checked"])
    const attribute = `<div data-probe="&#47;${rejectedMap.slice(1).replace("=", "&#61;")}"></div>`
    assert.deepEqual(htmlTextPlaces(attribute, sought), ["Source maps could not be safely checked"])
    assert.deepEqual(placesIn(`${rejectedMap}\n"${url}"`, sought), [
      "synthetic place",
      "Source maps could not be safely checked",
    ])
  })

  it("does not read again a refused URL that is written with escapes, only what is around it", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const [own, other] = [base64(phrase), base64(beside)]
    const inCss = (payload: string) =>
      `<div style="background:url(d&#97;ta:text/plain;base64,${payload})"></div>`
    const inHref = (payload: string) =>
      `<a href="d&#x61;ta&#58;text/plain;base64&#44;${payload}">a</a>`
    const inScript = (payload: string) =>
      String.raw`const a = "d\x61ta:text\/plain;base64,${payload}";`
    const inUnits = (payload: string) =>
      String.raw`const a = '\u0064ata:text/plain;base64,${payload}';`
    const search = {
      css: (text: string) => htmlTextPlaces(text, sought),
      href: (text: string) => htmlTextPlaces(text, sought),
      script: (text: string) => placesIn(text, sought),
      units: (text: string) => htmlTextPlaces(`<script>${text}</script>`, sought),
    }
    // Each of these has another length once it is read, and moves the places of what follows.
    const html = "<p>&amp;&lt;&#128512;&#233;</p>"
    const script = 'const b = "\\n\\u0026\\u{1f600}\\\n\\x26";'
    for (const [name, write, before] of [
      ["css", inCss, html],
      ["href", inHref, html],
      ["script", inScript, script],
      ["units", inUnits, script],
    ] as const) {
      const find = search[name]
      for (const invalid of [`${own}%29`, `${own}=`, `${own}%23`, `${own}-`]) {
        const refused = write(invalid)
        assert.deepEqual(find(refused), [], name)
        assert.deepEqual(find(before + refused + before + refused), [], name)
        // The same Base64, or another one, by itself and on any side of it.
        for (const [alone, place] of [
          [own, "in the URL"],
          [other, "beside it"],
        ] as const) {
          for (const text of [
            `${before} ${alone} ${refused}`,
            `${before}${refused} ${alone} ${before}`,
            `${refused}${before} ${alone} ${refused}`,
          ]) {
            assert.deepEqual(find(text), [place], name)
          }
        }
        assert.deepEqual(find(`${refused} ${beside}`), ["beside it"], name)
      }
      // A right URL is read by its own rules, also in blocks that the general search does not see.
      const blocks = (own.match(/.{1,4}/g) ?? []).join("%20")
      for (const right of [own, `${own}#preview`, withSpareBits(own), blocks]) {
        assert.deepEqual(find(before + write(right)), ["in the URL"], name)
      }
    }

    // NUL ends a file, and a URL that no quote or space ends.
    const open = String.raw`d\x61ta:text/plain;base64,${own}%29`
    assert.deepEqual(placesIn(`${inScript(`${own}%29`)}\0${other}`, sought), ["beside it"])
    assert.deepEqual(placesIn(`${open}\0${other}`, sought), ["beside it"])
    assert.deepEqual(placesIn(`${other}\0${open}`, sought), ["beside it"])
    assert.deepEqual(placesIn(`${open}\0${own}`, sought), ["in the URL"])
  })

  it("reads a URL with and without its escapes before the general search loses it", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const [own, other] = [base64(phrase), base64(beside)]
    const head = "data:text/plain;base64,"
    const script = (url: string) => `const a = "${url}";`
    const link = (url: string) => `<a href="${url}">a</a>`
    const inFile = (text: string) => placesIn(text, sought)
    const inPage = (text: string) => htmlTextPlaces(text, sought)
    const inPageScript = (text: string) => inPage(`<script>${text}</script>`)
    const inMap = (text: string) => inFile(JSON.stringify({ sourcesContent: [text] }))

    for (const url of [
      `${head}${own}#preview`,
      `${head}${own}\\x23preview`,
      `${head}${own}\\u0023preview`,
      `d\\x61ta:text\\/plain;base64,${own}\\x23preview`,
      `${head}${own.replace("=", "\\x3d")}`,
      `${head}${own.slice(0, 20)}\\n${own.slice(20)}`,
    ]) {
      for (const find of [inFile, inPageScript, inMap]) {
        assert.deepEqual(find(script(url)), ["in the URL"], url)
        assert.deepEqual(find(`${script(url)} "${other}"`), ["in the URL", "beside it"], url)
      }
    }
    for (const url of [
      `data&colon;text/plain;base64,${own}`,
      `data&colon;text/plain;base64,${own}&num;preview`,
      `data&colon;text&sol;plain&semi;base64&comma;${own.replace("=", "&equals;")}`,
    ]) {
      assert.deepEqual(inPage(link(url)), ["in the URL"], url)
    }

    // A refused one, in any spelling, is not a loose Base64. The same one out of it still is.
    const invalid = [
      ...["%23preview", "%29", "\\x2523preview", "\\x29"].map(
        (end) => [script(`${head}${own}${end}`), [inFile, inPageScript, inMap]] as const
      ),
      ...["%23preview", "%29", "&percnt;29", "&rpar;"].map(
        (end) => [link(`data&colon;text/plain;base64,${own}${end}`), [inPage]] as const
      ),
      // What a fragment says is not what the URL has.
      [script(`${head}${base64("ordinary")}\\x23${own}`), [inFile, inPageScript, inMap]] as const,
      [link(`data&colon;text/plain;base64,${base64("ordinary")}&num;${own}`), [inPage]] as const,
    ]
    for (const [text, finds] of invalid) {
      for (const find of finds) {
        assert.deepEqual(find(text), [], text)
        assert.deepEqual(find(`${text} ${other} ${text}`), ["beside it"], text)
        assert.deepEqual(find(`${own} ${text}`), ["in the URL"], text)
      }
    }
    assert.deepEqual(inFile(`${script(`${head}${own}\\x29`)}\0${other}`), ["beside it"])

    // Each place is one URL, by its own spelling, and the last one is over the count.
    const many = (length: number) =>
      Array.from({ length }, (_, index) => `"${head}YQ==\\x23${index}"`).join(" ")
    const last = `"${head}${own}\\x23last"`
    assert.deepEqual(inFile(`${many(8191)} ${last}`), ["in the URL"])
    assert.deepEqual(inFile(`${many(8192)} ${last} ${other}`), [
      "beside it",
      "Data URLs could not be safely checked",
    ])
    // A refused map stays closed for the two readings.
    const directive = `//# sourceMappingURL=${head}${own}#preview`
    assert.deepEqual(
      inPage(`<div data-map="${directive.replace("data:", "data&colon;")}"></div>`),
      ["Source maps could not be safely checked"]
    )
  })

  it("reads the url() of a style with the escapes of CSS, and only what is in it", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const [own, other] = [base64(phrase), base64(beside)]
    const head = "data:text/plain;base64,"
    const inFile = (text: string) => placesIn(text, sought)
    const finds = [
      inFile,
      (css: string) => inFile(`const css = ${JSON.stringify(css)}`),
      (css: string) => inFile(JSON.stringify({ sourcesContent: [css] })),
      (css: string) => htmlTextPlaces(`<style>${css}</style>`, sought),
      (css: string) =>
        htmlTextPlaces(`<p style="${css.replaceAll("data:", "data&colon;")}"></p>`, sought),
    ]
    const style = (value: string) => `background:url(${value});`
    for (const find of finds) {
      for (const value of [
        `${head}${own}\\23 preview`,
        `${head}${own}\\000023preview`,
        `'${head}${own}\\23 preview'`,
        `\\64 ata:text/plain;base64,${own}`,
        `${head}${own.replace("=", "\\3d ")}`,
      ]) {
        assert.deepEqual(find(style(value)), ["in the URL"], value)
        assert.deepEqual(find(`${style(value)} ${other}`), ["in the URL", "beside it"], value)
      }
      for (const value of [
        ...["%23preview", "%29", "\\25 23preview", "\\29 ", "\\22 "].map(
          (end) => `${head}${own}${end}`
        ),
        // A fragment is not what the URL has.
        `${head}${base64("ordinary")}\\23 ${own}`,
        `'${head}${base64("ordinary")}\\000023 ${own}'`,
      ]) {
        const refused = style(value)
        assert.deepEqual(find(refused), [], value)
        assert.deepEqual(find(`${refused} ${other} ${refused}`), ["beside it"], value)
        assert.deepEqual(find(`${own} ${refused}`), ["in the URL"], value)
      }
    }
    assert.deepEqual(inFile(`${style(`${head}${own}\\29 `)}\0${other}`), ["beside it"])

    // The values of a page and the bytes that wrote them share the count, and the last one is over it.
    const links = (length: number) =>
      Array.from({ length }, (_, index) => `<a href="data&colon;,${index}"></a>`).join("")
    const last = `<p style="${style(`data&colon;text/plain;base64,${own}\\23 last`)}"></p>`
    assert.deepEqual(htmlTextPlaces(links(8191) + last, sought), ["in the URL"])
    assert.deepEqual(htmlTextPlaces(`${links(8192)}${last}<p>${other}</p>`, sought), [
      "beside it",
      "Data URLs could not be safely checked",
    ])
  })

  it("tells a line directive from a block one in files, sources and pages", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const refusal = "Source maps could not be safely checked"
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const [own, other] = [base64(phrase), base64(beside)]
    const right = `data:application/json;base64,${base64('{"version":3}')}#preview`
    const wrong = `data:text/plain;base64,${own}#preview`
    const inFile = (text: string) => placesIn(text, sought)
    const inPage = (text: string) => htmlTextPlaces(text, sought)
    const inMap = (code: string) => inFile(JSON.stringify({ sourcesContent: [code] }))
    const finds = [
      ...[inFile, inMap],
      (code: string) => inPage(`<script>${code}</script>`),
      (code: string) => inPage(`<p data-a="${code.replaceAll("data:", "data&colon;")}"></p>`),
    ]
    const line = (url: string) => `//# sourceMappingURL=${url}`
    const block = (url: string) => `/*# sourceMappingURL=${url}*/`
    for (const find of finds) {
      // The Base64 in the sources of a refused map stays closed.
      const refusedWith = (place: string) => (find === inMap ? [refusal] : [place, refusal])
      // The rest of a line URL is a part of its fragment, until the line ends.
      assert.deepEqual(find(`${line(right)}*/${other}`), [])
      assert.deepEqual(find(`${line(right)}*/${own}\n${other}`), ["beside it"])
      assert.deepEqual(find(`${line(wrong)}*/${own}`), [refusal])
      const twice = `${line(wrong)}*/a\n${line(wrong)}*/a\n`
      assert.deepEqual(find(twice + other), refusedWith("beside it"))
      // The fragment is still a text of the file, also of a map that is refused.
      for (const write of [line, block]) {
        const text = encodeURIComponent(beside)
        assert.deepEqual(find(write(right + text)), ["beside it"])
        assert.deepEqual(find(write(wrong + text)), ["beside it", refusal])
        for (const closed of [other, `data:text/plain;base64,${other}`]) {
          assert.deepEqual(find(write(right + closed)), [])
          assert.deepEqual(find(write(wrong + closed)), [refusal])
        }
      }
      // So are its header and its whole JSON, once the map was inspected.
      for (const write of [line, block]) {
        const inBase64 = (json: string) => `data:application/json;base64,${base64(json)}`
        const inPercents = (json: string) => `data:application/json,${encodeURIComponent(json)}`
        const note = `data:application/json;note=${encodeURIComponent(beside)}`
        assert.deepEqual(find(write(`${note};base64,${base64("{}")}`)), ["beside it"])
        assert.deepEqual(find(write(`${note},%7B`)), ["beside it", refusal])
        for (const encode of [inBase64, inPercents]) {
          for (const value of [
            { version: 3, x_note: beside },
            { version: 3, mappings: encodeURIComponent(beside) },
            { x_more: [{ [String.raw`\u0041${beside.slice(1)}`]: null }] },
          ]) {
            assert.deepEqual(find(write(encode(JSON.stringify(value)))), ["beside it"])
          }
          const ordinary = {
            x_note: [other, `data:text/plain;base64,${other}`],
            x_parts: [beside.slice(0, 19), beside.slice(19)],
            x_code: line("data:application/json,%7B"),
          }
          assert.deepEqual(find(write(encode(JSON.stringify(ordinary)))), [])
          assert.deepEqual(find(write(encode(`{"x_note":"${beside}"`))), [refusal])
        }
      }
      // What follows a block is another text.
      assert.deepEqual(find(`${block(right)}${other}`), ["beside it"])
      assert.deepEqual(find(`${block(wrong)}b{}`), [refusal])
      assert.deepEqual(find(`${block(wrong)}${other}`), refusedWith("beside it"))
      const joined = block(wrong).replace("# ", "#")
      assert.deepEqual(find(`${joined}b{}${joined}c{}`), [refusal])
      // A literal has no directive, also beside one with the same URL.
      assert.deepEqual(find(`f('${line(wrong)}*/a')`), ["in the URL"])
      const both = `f('${line(wrong)}*/a')\n${line(wrong)}*/a`
      assert.deepEqual(find(both), refusedWith("in the URL"))

      const css = "a{background:url(data:image/png;base64,AA//BB\\23 p)}"
      assert.deepEqual(find(css + block(wrong)), [refusal])
      assert.deepEqual(find(`${css}${block(right)}${other}`), ["beside it"])
    }
    assert.deepEqual(inFile(`${line(right)}*/${own}\0${other}`), ["beside it"])
    assert.deepEqual(inFile(`${line(wrong)}*/a\0${block(right)}${other}`), ["beside it", refusal])
    for (const write of [line, block]) {
      const later = write(right + encodeURIComponent(beside))
      assert.deepEqual(inFile(`${line(wrong)}\0${later}`), ["beside it", refusal])
      assert.deepEqual(inPage(`<script>${line(wrong)}</script><script>${later}</script>`), [
        "beside it",
        refusal,
      ])
    }
  })

  it("does not search what follows an escaped quote in a URL as a loose Base64", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const [own, other] = [base64(phrase), base64(beside)]
    const head = "data:text/plain;base64,"
    const inFile = (text: string) => placesIn(text, sought)
    const inPage = (text: string) => htmlTextPlaces(text, sought)
    const inMap = (text: string) => inFile(JSON.stringify({ sourcesContent: [text] }))
    const script = (url: string) => `f("${url}");`
    const link = (url: string) => `<a href="${url}">a</a>`
    for (const [write, finds, quotes, scheme, hash] of [
      [
        script,
        [inFile, inMap, (text: string) => inPage(`<script>${text}</script>`)],
        ['\\"', "\\x22", "\\u0022", "\\u{22}"],
        "d\\x61ta:",
        "\\x23",
      ],
      [link, [inPage], ["&quot;", "&#34;", "&#x22;"], "data&colon;", "&num;"],
    ] as const) {
      for (const find of finds) {
        for (const quote of quotes) {
          // The bytes of a map have the scheme with two levels of escapes.
          const starts = find === inMap ? [head] : [head, head.replace("data:", scheme)]
          for (const start of starts) {
            for (const url of [
              `${start}${own}${quote}`,
              `${start}YQ==${quote}${own}`,
              `${start}YQ==#preview${quote}${own}`,
              `${start}YQ==${hash}preview${quote}${own}`,
            ]) {
              const text = write(url)
              assert.deepEqual(find(text), [], text)
              // The carrier ends, and what is out of it is another text.
              assert.deepEqual(find(`${text} ${other} ${text}`), ["beside it"], text)
              assert.deepEqual(find(`${text} ${own}`), ["in the URL"], text)
            }
            const right = write(`${start}${own}#preview${quote}${other}`)
            assert.deepEqual(find(right), ["in the URL"], right)
          }
        }
      }
    }
    assert.deepEqual(inFile(`${script(`${head}YQ==#\\x22${own}`)}\0${other}`), ["beside it"])
    const css = `a{background:url("${head}YQ==#\\"${own}")}`
    assert.deepEqual(inFile(css), [])
    assert.deepEqual(inFile(`${css} /* ${other} */`), ["beside it"])
  })

  it("does not open a refused map or a URL over the budget from the bytes that wrote it", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const url = (text: string) => `d&#97;ta:text/plain;base64,${base64(text)}`
    const map = `<div data-map="&#47;/# sourceMappingURL&#61;${url(phrase)}"></div>`
    assert.deepEqual(htmlTextPlaces(`${map}<p>${base64(beside)}</p>`, sought), [
      "beside it",
      "Source maps could not be safely checked",
    ])
    const ordinary = Array.from({ length: 8192 }, (_, index) => `"${url(`ordinary ${index}`)}"`)
    const over = [...ordinary, `"${url(phrase)}"`].join(" ")
    assert.deepEqual(placesIn(over, sought), ["Data URLs could not be safely checked"])
    assert.deepEqual(placesIn(`${over} ${base64(beside)}`, sought), [
      "beside it",
      "Data URLs could not be safely checked",
    ])
  })

  it("does not open what the fragment of a URL or a directive nearby only seems to have", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const url = `data:text/plain;base64,${base64(phrase)}`
    const other = `data:text/plain;base64,${base64(beside)}`
    const inFile = (text: string) => placesIn(text, sought)
    const inPage = (text: string) => htmlTextPlaces(text, sought)
    const script = (value: string) => `f("${value}", "${other}")`
    const link = (value: string) => `<a href="${value}" title="${other}">a</a>`
    const style = (value: string) => `a{b:url("${value}");c:url(${other})}`
    for (const [write, finds, quote, hash] of [
      [script, [inFile, (text: string) => inPage(`<script>${text}</script>`)], '\\"', "#"],
      [script, [inFile, (text: string) => inPage(`<script>${text}</script>`)], "\\x22", "\\x23"],
      [style, [inFile, (text: string) => inPage(`<style>${text}</style>`)], '\\"', "\\23 "],
      [link, [inPage], "&quot;", "#"],
      [link, [inPage], "&#34;", "&num;"],
    ] as const) {
      const before = `data:,a${hash}f${quote}x${quote}`
      for (const find of finds) {
        for (const value of [url, base64(phrase)]) {
          assert.deepEqual(find(write(`${before}${value}${quote}`)), ["beside it"], before)
        }
        assert.deepEqual(find(write(`${before}${phrase}${quote}`)), ["in the URL", "beside it"])
      }
    }
    const json = `<p data-a="[&quot;see data:,a#f&quot;,&quot;${url}&quot;]"></p>`
    assert.deepEqual(inPage(json), ["in the URL"])

    // The directive leaves, and the escapes around it stay. A refused one is not opened again.
    const refusal = "Source maps could not be safely checked"
    const map = (value: string) => `<i data-map="&#47;/# sourceMappingURL&#61;${value}"></i>\r\n`
    const right = `data&colon;application/json;base64,${base64('{"version":3}')}`
    const wrong = url.replace("data:", "data&colon;")
    for (const [directive, found] of [
      [map(right), []],
      [map(wrong), [refusal]],
      [`<iframe srcdoc="${inAttribute(map(right))}"></iframe>`, []],
      [`<iframe srcdoc="${inAttribute(map(wrong))}"></iframe>`, [refusal]],
    ] as const) {
      const quoted = `<a href="${url}&quot;">a</a>`
      assert.deepEqual(inPage(directive + quoted), found)
      assert.deepEqual(inPage(quoted + directive), found)
      assert.deepEqual(inPage(`${quoted}${directive}<a href="${other}">a</a>`), [
        "beside it",
        ...found,
      ])
      assert.deepEqual(inPage(`${directive}<a href="${url}">a</a>`), ["in the URL", ...found])
    }
  })

  it("opens a URL of a drawing beside an attribute that ends with a backslash", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const url = `data:text/plain;base64,${base64(phrase)}`
    const draw = (attributes: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg"><a ${attributes} class="c"/><p>${base64(beside)}</p></svg>`
    for (const [attributes, found] of [
      [`title="data:,a#f\\" xlink:href='${url}'`, ["in the URL", "beside it"]],
      [`xlink:href='${url}' title="data:,a#f\\"`, ["in the URL", "beside it"]],
      [`title='data:,a#f\\' xlink:href="${url}" b='c'`, ["in the URL", "beside it"]],
      [`title="data:,a#f\\"\r\nhref = '${url.replace(":", "&#58;")}'`, ["in the URL", "beside it"]],
      [`a\u00b7b="data:,a#f\\" href='${url}'`, ["in the URL", "beside it"]],
      [`href='${url}' data-cafe\u0301="data:,a#f\\"`, ["in the URL", "beside it"]],
      [`title="data:,a#f\\" \u{10000}:b='&#32;${url}'`, ["in the URL", "beside it"]],
      [`title='see "data:,a#preview' href=' ${url}'`, ["in the URL", "beside it"]],
      [`b="c"/><!-- "data:,a#preview --><a href=' ${url}'`, ["in the URL", "beside it"]],
      [`b="c"/><!-- "data:,a#preview --><a href='${url}'`, ["in the URL", "beside it"]],
      [`b="c"/><![CDATA[ "data:,a#preview ]]><a href=' ${url}'`, ["in the URL", "beside it"]],
      [`b="c"/><text>"data:,a#preview</text><a href='${url}'`, ["in the URL", "beside it"]],
      [
        `b="c"/><text>"data:,a#preview</text><a href='${url}'/><text>"</text><a`,
        ["in the URL", "beside it"],
      ],
      [
        `b="c"/><text>&quot;data:,a#preview</text><text>${url}</text><text>&quot;</text><a`,
        ["in the URL", "beside it"],
      ],
      [`href=&#32;data:,a#f&quot;x&quot; title='${url}'`, ["in the URL", "beside it"]],
      [`href=&#32;data:,a#f&quot;x&quot;${url}&quot;`, ["beside it"]],
      [`href=&Tab;&NewLine;data&colon;,a#f&quot;x&quot;${url}&quot;`, ["beside it"]],
      [`href=" &#32;data:,a#f&quot;x&quot;${url}&quot;"`, ["beside it"]],
      // A fragment and a refused URL are not opened again as a loose Base64.
      [`title="data:,a#f&quot;x&quot;${url}&quot;\\"`, ["beside it"]],
      [`title="data:,a#${base64(phrase)}\\" href='b'`, ["beside it"]],
      [`title="${url}\\" href='b'`, ["beside it"]],
      [`class="${"b > ".repeat(200)}" href=data:,a#f&quot;${url}&quot;`, ["beside it"]],
    ] as const) {
      assert.deepEqual(placesIn(draw(attributes), sought), found, attributes)
      assert.deepEqual(placesIn(`a<b\0${draw(attributes)}\0c>d`, sought), found, attributes)
    }
  })

  it("explains what a page shows by its bytes before it counts any URL", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const refusal = "Data URLs could not be safely checked"
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const link = (url: string) => `<a href="${url}"></a>`
    const links = (length: number) =>
      Array.from({ length }, (_, index) => link(`data:,f${index}`)).join("")
    const inPage = (html: string) => htmlTextPlaces(html, sought)
    const [attribute, script] = [link("data:,a&amp;b"), `<script>f("data:,a&amp;b")</script>`]
    const framed = `<iframe srcdoc="<a href='data:,a&#13;b'></a>"></iframe>`
    const inFrames = (html: string) =>
      `<iframe srcdoc="${inAttribute(`<iframe srcdoc="${inAttribute(html)}"></iframe>`)}"></iframe>`
    for (const [markup, cost] of [
      [attribute + script, 1],
      [script + attribute, 1],
      [framed + framed, 1],
      [`<iframe srcdoc="${inAttribute(framed)}"></iframe>`.repeat(2), 1],
      [attribute + link("data:,a&#38;b") + script, 2],
      [`<iframe srcdoc="<a href=' data:text/plain;base64,Y Q=='></a>"></iframe>`.repeat(2), 1],
      [
        '<iframe srcdoc="&lt;a href=&quot; data:text/plain;base64,Y&#13;Q==&quot;&gt;&lt;/a&gt;"></iframe>'.repeat(
          2
        ),
        1,
      ],
      [inFrames(link("data:text/plain;base64,Y Q==")).repeat(2), 1],
      [inFrames(link("data:,a#preview data:text/plain;base64,YQ== end")), 1],
      [`<a href=" data:,a#f/*# sourceMappingURL=data:,x*/"></a>`, 1],
      ["<p>data:,<b>c</b></p>", 2],
      [`${attribute}\0${attribute}${script}`, 1],
      [`<p>data:,<b>a&amp;b</b></p>\0${attribute}`, 3],
    ] as const) {
      const fillers = 8192 - cost
      const loose = `<p>${base64(beside)}</p>`
      assert.deepEqual(inPage(links(fillers) + markup + loose), ["beside it"], markup)
      assert.deepEqual(inPage(markup + links(fillers + 1) + loose), ["beside it", refusal], markup)
    }
    const url = `data:text/plain;base64,${base64(phrase)}`
    assert.deepEqual(inPage(links(8192) + link(url)), [refusal])
    assert.deepEqual(inPage(link(url) + links(8192)), ["in the URL", refusal])

    // The maps of the whole page come first, so none of its bytes opens one of them again.
    const map = `<i data-map="&#47;/# sourceMappingURL&#61;${url.replace(":", "&colon;")}"></i>`
    const inFrame = `<iframe srcdoc="${inAttribute(map)}"></iframe>`
    for (const html of [
      link("data:,a") + map,
      map + link("data:,a"),
      inFrame,
      script + inFrame + map,
    ]) {
      assert.deepEqual(inPage(html), ["Source maps could not be safely checked"], html)
    }
  })

  it("tells the directives of a page from the fragments of its URLs, also with references", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const refusal = "Source maps could not be safely checked"
    const dataOf = (value: string) =>
      `data:text/plain;base64,${Buffer.from(value).toString("base64")}`
    const [url, other] = [dataOf(phrase), dataOf(beside)]
    const inPage = (html: string) => htmlTextPlaces(html, sought)
    for (const reference of ["&#128;", "&#x80;", "&#0000000150;", "&#xD800;", "&#129;"]) {
      const map = `<i data-map="//# sourceMappingURL=${url}#${reference}"></i>`
      assert.deepEqual(inPage(map), [refusal], reference)
      assert.deepEqual(
        inPage(`${map}<a href="${other}#${reference}">a</a>`),
        ["beside it", refusal],
        reference
      )
    }
    const inFragment = `<a href=" data:,a#f/*# sourceMappingURL=data:,x*/">a</a>`
    assert.deepEqual(inPage(inFragment), [])
    assert.deepEqual(inPage(`${inFragment}<style>/*# sourceMappingURL=data:,x*/</style>`), [
      refusal,
    ])
    const inData = `<a href="data:text/css,a{}/*@ sourceMappingURL=data:,x*/">a</a>`
    assert.deepEqual(inPage(inData), [refusal])
    const inFrames = (html: string) =>
      `<iframe srcdoc="${inAttribute(`<iframe srcdoc="${inAttribute(html)}"></iframe>`)}"></iframe>`
    for (const scheme of ["data:", "data&colon;"]) {
      const deep = `<a href="${scheme},a#preview ${url} end"`
      assert.deepEqual(inPage(inFrames(`${deep}></a>`)), [])
      assert.deepEqual(inPage(inFrames(`${deep} title='${other}'></a>`)), ["beside it"])
      const link = `<a href=${scheme},a#f\\x22x\\x22${url}\\x22`
      assert.deepEqual(inPage(`${link}>a</a>`), [])
      assert.deepEqual(inPage(`${link} title='${other}'>a</a>`), ["beside it"])
    }
  })

  it("knows a directive again in the bytes of a page, however many spaces it has", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const refusal = "Source maps could not be safely checked"
    const base64 = (value: string) => Buffer.from(value).toString("base64")
    const dataOf = (value: string) => `data:application/json;base64,${base64(value)}`
    const inPage = (html: string) => htmlTextPlaces(html, sought)
    const spaces = " \t".repeat(150)
    const names = Array<null>(8193).fill(null)
    for (const write of [
      (url: string) => `<script>a()\n//# sourceMappingURL=${spaces}${url}</script>`,
      (url: string) => `<style>a{}/*#${spaces}sourceMappingURL${spaces}=${url}*/</style>`,
      (url: string) =>
        `<i data-map="&#47;/# sourceMappingURL&#61;${spaces}${url.replace(":", "&colon;")}"></i>`,
    ]) {
      for (const url of [
        dataOf(phrase),
        dataOf(JSON.stringify({ version: 3, names, sourcesContent: [phrase] })),
      ]) {
        assert.deepEqual(inPage(write(url)), [refusal])
        assert.deepEqual(inPage(`${write(url)}<p>${base64(beside)}</p>`), ["beside it", refusal])
        assert.deepEqual(inPage(`${write(url)}<a href="${dataOf(beside)}">a</a>`), [
          "beside it",
          refusal,
        ])
      }
      const pageWith = (length: number) =>
        Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("") +
        write(dataOf('{"version":3}'))
      assert.deepEqual(inPage(pageWith(8192)), [])
      assert.deepEqual(inPage(pageWith(8193)), ["Data URLs could not be safely checked"])
    }
  })

  it("does not open a URL in the string of a script, whose end is its own", () => {
    const [phrase, beside] = ["Distinct synthetic data value", "Another independent sentence here"]
    const { sought } = soughtOf(
      [
        { place: "in the URL", text: phrase },
        { place: "beside it", text: beside },
      ],
      []
    )
    const dataOf = (value: string) =>
      `data:text/plain;base64,${Buffer.from(value).toString("base64")}`
    const [url, other] = [dataOf(phrase), dataOf(beside)]
    for (const string of [
      `data:,a#preview </script-example> ${url} end`,
      `data:,a#preview\\" <a href='${url}'>`,
    ]) {
      const code = `const u = "${string}";`
      const page = `<script>${code}</script>`
      for (const text of [code, `<svg>${page}</svg>`]) assert.deepEqual(placesIn(text, sought), [])
      assert.deepEqual(htmlTextPlaces(page, sought), [])
      const drawn = `<svg>${page}<a href='${other}' b="c"/></svg>`
      assert.deepEqual(placesIn(drawn, sought), ["beside it"])
      assert.deepEqual(placesIn(`${code} const v = '<a href="${other}">'`, sought), ["beside it"])
    }
    const folded = url.replace(/[^,]*$/, (data) => (data.match(/.{1,16}/g) ?? []).join(" "))
    for (const scheme of ["d\\x61ta:", "\\u{64}ata:", "data&colon;", " data:"]) {
      const code = `const u = "${folded.replace("data:", scheme)}#<a href='data:,ok'>";`
      assert.deepEqual(placesIn(code, sought), ["in the URL"], scheme)
      assert.deepEqual(htmlTextPlaces(`<script>${code}</script>`, sought), ["in the URL"], scheme)
    }
    for (const end of ["", "#a", "\\23 a"]) {
      const css = `a{b:url(" ${folded}${end}")}`
      assert.deepEqual(placesIn(css, sought), ["in the URL"], end)
      for (const html of [`<style>${css}</style>`, `<p style='${css.slice(2, -1)}'></p>`]) {
        assert.deepEqual(htmlTextPlaces(html, sought), ["in the URL"], html)
      }
    }
    const inFragment = `a{b:url(" data:,a#b ${url} c");d:url(" ${other}")}`
    assert.deepEqual(placesIn(inFragment, sought), ["beside it"])
    const escaped = folded.replace("data:", String.raw`\64 ata:`)
    assert.deepEqual(placesIn(`new URL(\` ${folded}\`)`, sought), ["in the URL"])
    assert.deepEqual(placesIn(`a{b:url(" ${escaped}" /* image */)}`, sought), ["in the URL"])
    const continued = " \\\n"
    assert.deepEqual(placesIn(`a{b:url("${continued}${folded}")}`, sought), ["in the URL"])
    assert.deepEqual(placesIn(`a{b:url("${continued}${folded} !");c:url("${other}")}`, sought), [
      "beside it",
    ])
    for (const line of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
      const code = `const u = \`d\\${line}${folded.slice(1)}\`;`
      assert.deepEqual(placesIn(code, sought), ["in the URL"])
      assert.deepEqual(htmlTextPlaces(`<script>${code}</script>`, sought), ["in the URL"])
    }
    const withComment = (value: string) =>
      `a{b:url(" ${value} " /* example: <img src='data:,ok'> */);c:url("${other}")}`
    for (const [value, expected] of [
      [folded, ["in the URL", "beside it"]],
      [escaped, ["in the URL", "beside it"]],
      [`${folded} !`, ["beside it"]],
      [`data:,a#b ${folded} c`, ["beside it"]],
    ] as const) {
      const css = withComment(value)
      assert.deepEqual(placesIn(css, sought), expected)
      assert.deepEqual(htmlTextPlaces(`<style>${css}</style>`, sought), expected)
    }
    // A page and its bytes have the same one, up to the same count.
    const links = (length: number) =>
      Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
    const styled = `<p style="a:url(&quot;${continued}data:,a b&quot; /* image */)"></p>`
    assert.deepEqual(htmlTextPlaces(links(8191) + styled, sought), [])
    assert.deepEqual(htmlTextPlaces(links(8192) + styled, sought), [
      "Data URLs could not be safely checked",
    ])
    const encodedQuotes = (value: string) =>
      `a:url(&quot; ${value}&quot; /* <img alt='exemplo'> */)`
    const counted = `<p style="${encodedQuotes("data:text/plain;base64,Y Q==")}"></p>`
    assert.deepEqual(htmlTextPlaces(links(8191) + counted, sought), [])
    assert.deepEqual(htmlTextPlaces(links(8192) + counted, sought), [
      "Data URLs could not be safely checked",
    ])
    assert.deepEqual(
      placesIn(encodedQuotes(`${url} !`).replace("alt='exemplo'", "src='data:,ok'"), sought),
      []
    )
    const scriptStyle = (value: string) =>
      String.raw`f("a{b:url(\x22 ${value}\x22 /* <img src='${other}'> */)}")`
    assert.deepEqual(placesIn(scriptStyle(folded), sought), ["in the URL", "beside it"])
    assert.deepEqual(placesIn(scriptStyle(`${url} !`), sought), ["beside it"])
    const scriptCounted = `<script>${scriptStyle("data:text/plain;base64,Y Q==").replace(
      other,
      "data:,comment"
    )}</script>`
    assert.deepEqual(htmlTextPlaces(links(8190) + scriptCounted, sought), [])
    assert.deepEqual(htmlTextPlaces(links(8191) + scriptCounted, sought), [
      "Data URLs could not be safely checked",
    ])
    const competing = `a{b:url(" ${url}\\x22 /* note " /* end */);c:url("${other}")}`
    assert.deepEqual(placesIn(competing, sought), ["beside it"])
    assert.deepEqual(placesIn(`const css = \`${competing}\`;`, sought), ["in the URL", "beside it"])
    const body = `const css = \`${competing}\`;`
    const dataScript = `<script type=text/plain>${body}</script>`
    const moduleScript = `<script type=module>${body}</script>`
    const escapeAttribute = (text: string) =>
      text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
    const frame = (text: string) => `<iframe srcdoc="${escapeAttribute(text)}"></iframe>`
    for (const html of [
      dataScript,
      `<script src=/other.js>${body}</script>`,
      `<p data-example="${escapeAttribute(body)}"></p>`,
      `<p>${escapeAttribute(body)}</p>`,
      frame(dataScript),
      `<textarea>${moduleScript}</textarea>`,
      `<title>${moduleScript}</title>`,
      `<p>a</p><!-- ${moduleScript}`,
    ]) {
      assert.deepEqual(htmlTextPlaces(html, sought), ["beside it"], html)
    }
    // Without the packages, the bytes alone tell the same.
    assert.deepEqual(placesIn(`<textarea>${moduleScript}</textarea>`, sought), ["beside it"])
    for (const html of [
      moduleScript,
      frame(moduleScript),
      `<textarea><script></textarea>${moduleScript}`,
      `<svg><title>a</title></svg>${moduleScript}`,
    ]) {
      assert.deepEqual(htmlTextPlaces(html, sought), ["in the URL", "beside it"], html)
    }
    const child = `<script type=module>const css = \`a{b:url(' ${url}\\x27 /* note ' /* end */)}\`;</script>`
    assert.deepEqual(htmlTextPlaces(`<p data-example="${escapeAttribute(child)}"></p>`, sought), [])
    assert.deepEqual(htmlTextPlaces(frame(child), sought), ["in the URL"])
    // A quote that a text has open hides no page after it, and its URL has a single cost.
    for (const afterText of [
      `<title>a <b c='</title>${frame(child)}`,
      `<select><title></select>${child}`,
    ]) {
      assert.deepEqual(placesIn(afterText, sought), ["in the URL"])
      assert.deepEqual(htmlTextPlaces(links(8191) + afterText, sought), ["in the URL"])
      assert.deepEqual(htmlTextPlaces(links(8192) + afterText, sought), [
        "Data URLs could not be safely checked",
      ])
    }
    const entity = `<p style="a:url(' ${url}&apos; /* note */) /* rest ') /* end */"></p>`
    const inData = `<script type="text/plain">${entity}</script>`
    for (const find of [placesIn, htmlTextPlaces]) {
      assert.deepEqual(find(entity, sought), ["in the URL"])
      assert.deepEqual(find(inData, sought), [])
      assert.deepEqual(find(`${inData}<a href=" ${other}">a</a>`, sought), ["beside it"])
    }
    const inText = `<p>a:url(' ${url}&apos; /* note */) /* rest ') /* end */</p>`
    for (const html of [entity, inText, frame(entity), frame(inText), frame(frame(entity))]) {
      assert.deepEqual(placesIn(html, sought), ["in the URL"], html)
      assert.deepEqual(htmlTextPlaces(links(8191) + html, sought), ["in the URL"], html)
      assert.deepEqual(
        htmlTextPlaces(links(8192) + html, sought),
        ["Data URLs could not be safely checked"],
        html
      )
    }
    // An entity that the page decodes is a letter of the first URL, and the other one has its own cost.
    for (const text of [
      `<p>data:,a&#100; ${url}</p>`,
      `<p>data:,a&#x64; ${url}</p>`,
      `<p>data:text/plain;x=a&amp;b,ok&#100; ${url}</p>`,
      // In a frame, all of it is also the value of an attribute that starts as a URL.
      `data:,a#f <p title='${url}'></p>`,
      `data:,a <p title='${url}'></p>`,
    ]) {
      for (const html of [text, frame(text), frame(frame(frame(text)))]) {
        assert.deepEqual(htmlTextPlaces(links(8190) + html, sought), ["in the URL"], html)
        assert.deepEqual(
          htmlTextPlaces(links(8191) + html, sought),
          ["Data URLs could not be safely checked"],
          html
        )
      }
    }
    // Here only the value has a first URL. The bytes come before it, so the other one is still inside the ceiling.
    const onlyInValue = `<p>data:text/plain&amp;comma;ok&amp;#100; ${url}</p>`
    for (const html of [onlyInValue, frame(onlyInValue), frame(frame(frame(onlyInValue)))]) {
      const refused = "Data URLs could not be safely checked"
      assert.deepEqual(htmlTextPlaces(links(8190) + html, sought), ["in the URL"], html)
      assert.deepEqual(htmlTextPlaces(links(8191) + html, sought), ["in the URL", refused], html)
      assert.deepEqual(htmlTextPlaces(links(8192) + html, sought), [refused], html)
    }
    // The page in an attribute that starts as a URL has its maps read as maps, and never again as URLs.
    const mapOf = (text: string) =>
      `data:application/json;base64,${Buffer.from(text).toString("base64")}`
    const validMap = mapOf(JSON.stringify({ version: 3, sources: [], mappings: "" }))
    for (const [map, problems] of [
      [validMap, []],
      [mapOf(`"${url}"`), ["Source maps could not be safely checked"]],
    ] as const) {
      for (const text of [
        `data:,a#f <script>//# sourceMappingURL=${map}\n</script>`,
        `data:,a#f <style>/*# sourceMappingURL=${map} */</style>`,
        `data:,a <script>//# sourceMappingURL=${map}\n</script>`,
      ]) {
        for (const html of [frame(text), frame(frame(text)), frame(frame(frame(text)))]) {
          assert.deepEqual(htmlTextPlaces(links(8191) + html, sought), problems, html)
          assert.deepEqual(
            htmlTextPlaces(links(8192) + html, sought),
            [...problems, "Data URLs could not be safely checked"],
            html
          )
        }
      }
      // In a comment, the same letters are another URL, before or after the real directive.
      const directive = `/*# sourceMappingURL=${map} */`
      for (const text of [
        `data:,a#f <!-- ${directive} --><style>${directive}</style>`,
        `data:,a#f <style>${directive}</style><!-- ${directive} -->`,
      ]) {
        for (const html of [frame(text), frame(frame(text)), frame(frame(frame(text)))]) {
          assert.deepEqual(htmlTextPlaces(links(8190) + html, sought), problems, html)
          assert.deepEqual(
            htmlTextPlaces(links(8191) + html, sought),
            [...problems, "Data URLs could not be safely checked"],
            html
          )
        }
      }
      // The loose quotes of a text keep no real directive, and its URL is still read and charged.
      for (const text of [
        `" data:,a#f <style>${directive}</style>"`,
        `<p>" data:,a#f</p><style>${directive}</style><p>"</p>`,
        `"data:,a#f" " <style>${directive}</style>"`,
      ]) {
        for (const write of [
          (others: string) => `x ${others}${text}`,
          (others: string) => others + frame(`x ${text}`),
          (others: string) => others + frame(frame(`x ${text}`)),
          (others: string) => others + frame(frame(frame(`x ${text}`))),
        ]) {
          assert.deepEqual(htmlTextPlaces(write(links(8191)), sought), problems, text)
          assert.deepEqual(
            htmlTextPlaces(write(links(8192)), sought),
            [...problems, "Data URLs could not be safely checked"],
            text
          )
        }
      }
      for (const copies of [
        `<!-- ${directive} --><style>${directive}</style>`,
        `<style>${directive}</style><!-- ${directive} -->`,
      ]) {
        // A page is a page also when it starts as the JSON of a map, or has all of its form.
        for (const [start, end] of [
          ["x ", ""],
          ['{"sourcesContent": ', ""],
          ['{"sections": ', ""],
          ['{"sourcesContent":["', '"]}'],
        ] as const) {
          const text = start + copies + end
          for (const write of [
            (others: string) => start + others + copies + end,
            (others: string) => others + frame(text),
            (others: string) => others + frame(frame(text)),
            (others: string) => others + frame(frame(frame(text))),
          ]) {
            assert.deepEqual(htmlTextPlaces(write(links(8191)), sought), problems, text)
            assert.deepEqual(
              htmlTextPlaces(write(links(8192)), sought),
              [...problems, "Data URLs could not be safely checked"],
              text
            )
          }
        }
      }
    }
    // A refused map stays closed, and its copy in a comment is read as the URL that it is.
    const refusedStyle = `<style>/*# sourceMappingURL=${mapOf(`no map: ${phrase}`)} */</style>`
    const copied = `<!-- ${refusedStyle} -->`
    for (const text of [
      `x " data:,a#f ${refusedStyle}"`,
      `x <p>" data:,a#f</p>${refusedStyle}<p>"</p>`,
    ]) {
      for (const html of [text, frame(text), frame(frame(text)), frame(frame(frame(text)))]) {
        assert.deepEqual(
          htmlTextPlaces(html, sought),
          ["Source maps could not be safely checked"],
          html
        )
      }
    }
    for (const [copies, found] of [
      [refusedStyle, []],
      [copied + refusedStyle, ["in the URL"]],
      [refusedStyle + copied, ["in the URL"]],
    ] as const) {
      const json = JSON.stringify({ version: 3, sourcesContent: [copies] })
      for (const start of ["x ", '{"sourcesContent": ', '{"sections": ', '{"sourcesContent":["']) {
        const text = start + copies
        for (const html of [text, frame(text), frame(frame(text)), frame(frame(frame(text)))]) {
          assert.deepEqual(
            htmlTextPlaces(html, sought),
            [...found, "Source maps could not be safely checked"],
            html
          )
        }
      }
      // In a file, the same letters are a map, which stays closed, also when it is broken after a refusal.
      for (const file of [json, `${json}\0${json.slice(0, -1)}`]) {
        assert.deepEqual(placesIn(file, sought), ["Source maps could not be safely checked"], file)
      }
    }
    // In a map, both readings of a place have one entry, after the ones of the map and of its source.
    for (const [length, isRefused] of [
      [8189, false],
      [8190, true],
    ] as const) {
      const others = Array.from({ length }, (_, index) => `"data:,f${index}"`).join(" ")
      const map = JSON.stringify({ version: 3, sourcesContent: [`${others} "\\data:,a"`] })
      const problems = placesIn(map, sought)
      assert.equal(problems.includes("Source maps could not be safely checked"), isRefused)
    }
    // The quote is data in the bytes, and the end in what the page shows: one place, with the cost of its bytes.
    const onlyLiteral = `a:url(' ${url}&apos; ')`
    for (const html of [
      `<p>${folded}</p>`,
      `<style>${folded}</style>`,
      frame(`<p>${folded}</p>`),
      frame(frame(frame(`<p>${folded}</p>`))),
      `<p>\\${url}</p>`,
      `<p title="\\${url}"></p>`,
      `<p>&#92;${url}</p>`,
      frame(frame(frame(`<p>\\${url}</p>`))),
      `<p>${url}#f data:,b</p>`,
      `<p>data:,a#f ${url}</p>`,
      frame(`<p>data:,a#f ${url}</p>`),
      `<p>data:,a&#f ${url}</p>`,
      `<p>data:,a&amp;#f ${url}</p>`,
      frame(`<p>data:,a&#f ${url}</p>`),
      frame(frame(frame(`<p>data:,a&amp;#f ${url}</p>`))),
      `<p>data:,a&amp;#100; ${url}</p>`,
      `<p>data:,a&amp;#x64 ${url}</p>`,
      `<style>data:,a&#100; ${url}</style>`,
      frame(`<p>data:,a&amp;#100; ${url}</p>`),
      frame(frame(frame(`<p>data:,a&amp;#x64; ${url}</p>`))),
      frame(`<style>data:,a&#100; ${url}</style>`),
      `<p>data:text/plain;x=a&amp;b,ok&amp;#100; ${url}</p>`,
      `<style>data:text/plain;x=a&b,ok&#100; ${url}</style>`,
      frame(`<p>data:text/plain;x=a&amp;b,ok&amp;#100; ${url}</p>`),
      frame(frame(frame(`<p>data:text/plain;x=a&amp;b,ok&amp;#100; ${url}</p>`))),
      frame(frame(frame(`<p>${url}#f data:,b</p>`))),
      `<p>${onlyLiteral}</p>`,
      `<p style="${onlyLiteral}"></p>`,
      `<p>' ${url}&apos; b'</p>`,
      frame(`<p>${onlyLiteral}</p>`),
      frame(frame(`<p style="${onlyLiteral}"></p>`)),
    ]) {
      assert.deepEqual(htmlTextPlaces(links(8191) + html, sought), ["in the URL"], html)
      assert.deepEqual(
        htmlTextPlaces(links(8192) + html, sought),
        ["Data URLs could not be safely checked"],
        html
      )
    }
    assert.deepEqual(htmlTextPlaces(links(8191) + inData, sought), [])
    assert.deepEqual(htmlTextPlaces(links(8192) + inData, sought), [
      "Data URLs could not be safely checked",
    ])
    const section = `<script><![CDATA[const u = "data:,a#preview </script> ${url} end";]]></script>`
    for (const find of [placesIn, htmlTextPlaces]) {
      assert.deepEqual(find(`<svg>${section}</svg>`, sought), [])
      assert.deepEqual(find(`<svg>${section}<a href='${other}' b="c"/></svg>`, sought), [
        "beside it",
      ])
      assert.deepEqual(find(section, sought), ["in the URL"])
    }
  })

  it("counts a line break of a page and the one of its bytes as the same URL", () => {
    const beside = "Another independent sentence here"
    const { sought } = soughtOf([{ place: "beside it", text: beside }], [])
    for (const written of ["Y\r\nQ==", "Y\rQ==", "Y&#13;Q=="]) {
      const pageWith = (length: number) => {
        const links = Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join(
          ""
        )
        return `${links}<a href="data:text/plain;base64,${written}"></a><p>${beside}</p>`
      }
      assert.deepEqual(htmlTextPlaces(pageWith(8191), sought), ["beside it"])
      assert.deepEqual(htmlTextPlaces(pageWith(8192), sought), [
        "beside it",
        "Data URLs could not be safely checked",
      ])
    }
  })

  it("charges two independent spellings of a URL in layers and pages, with one count for all", () => {
    const beside = "Another independent sentence here"
    const { sought } = soughtOf([{ place: "beside it", text: beside }], [])
    const refused = ["beside it", "Data URLs could not be safely checked"]
    const link = (url: string) => `<a href="${url}"></a>`
    const range = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) => `data:,f${from + index}`)
    const links = (from: number, to: number) => range(from, to).map(link).join("")
    const frame = (page: string) => `<iframe srcdoc="${inAttribute(page)}"></iframe>`
    const inPage = (html: string) => htmlTextPlaces(`${html}<p>${beside}</p>`, sought)
    for (const [first, second] of [
      ["data:,a", "data&colon;,a"],
      ["data&colon;,a", "data:,a"],
    ] as const) {
      for (const [fillers, found] of [
        [8190, ["beside it"]],
        [8191, refused],
      ] as const) {
        const quoted = [...range(0, fillers), first].map((url) => `"${url}"`).join()
        for (const separator of [",", "\0"]) {
          const batch = `${quoted}${separator}"${second}"\0${beside}`
          assert.deepEqual(placesIn(batch, sought), found)
        }
        const all = links(0, fillers)
        for (const html of [
          all + link(first) + link(second),
          link(first) + all + link(second),
          `${all}${link(first)}\0${link(second)}`,
          frame(all + link(first) + link(second)),
        ]) {
          assert.deepEqual(inPage(html), found)
        }
      }
    }
    for (const write of [link, (url: string) => frame(link(url))]) {
      assert.deepEqual(inPage(links(0, 8191) + write("data&colon;,a")), ["beside it"])
      assert.deepEqual(inPage(links(0, 8192) + write("data&colon;,a")), refused)
    }
    assert.deepEqual(inPage(frame(links(0, 4096)) + frame(links(4096, 8192))), ["beside it"])
    assert.deepEqual(inPage(frame(links(0, 4096)) + frame(links(4096, 8193))), refused)
    const joined = (fillers: number) =>
      `${links(0, fillers)}<p>data:,<b>a</b></p>\0${link("data&colon;,a")}`
    assert.deepEqual(inPage(joined(8189)), ["beside it"])
    assert.deepEqual(inPage(joined(8190)), refused)
  })

  it("finds the bytes that a browser reads when the last Base64 sign has spare bits", () => {
    const phrase = "Distinct synthetic data value"
    const { sought } = soughtOf([{ place: "synthetic place", text: phrase }, ...MARKS], [])
    const data = (text: string) =>
      `data:text/plain;base64,${withSpareBits(Buffer.from(text).toString("base64"))}`
    const html = (url: string) => `<a href="${url}">Ordinary</a>`
    for (const [text, place] of [
      [phrase, "synthetic place"],
      [`${phrase} a`, "synthetic place"],
      [`${TEST_SEO_SENTINEL}en-title`, "the mark of the test SEO"],
      [`${TEST_SEO_SENTINEL}en-name`, "the mark of the test SEO"],
    ] as const) {
      const url = data(text)
      for (const address of [url, `${url}#preview`, url.replace(/=+$/, "")]) {
        assert.deepEqual(placesIn(`const a = "${address}"`, sought), [place])
        assert.deepEqual(htmlTextPlaces(html(address), sought), [place])
      }
      for (const invalid of [`${url}=`, `${url}%23preview`, `${url}?preview`]) {
        assert.deepEqual(placesIn(`const a = "${invalid}"`, sought), [])
        assert.deepEqual(htmlTextPlaces(html(invalid), sought), [])
      }
    }
    const source = JSON.stringify({ sourcesContent: [`"${data(phrase)}"`] })
    const map = source + " ".repeat((4 - (Buffer.byteLength(source) % 3)) % 3)
    assert.deepEqual(placesIn(`//# sourceMappingURL=${data(map)}`, sought), ["synthetic place"])
  })

  it("finds data payloads in image documents and inline maps without reading their fragments as payloads", () => {
    const phrase = "Distinct synthetic data value"
    const { sought } = soughtOf([{ place: "synthetic place", text: phrase }], [])
    const data = (text: string) => `data:text/plain;base64,${Buffer.from(text).toString("base64")}`
    const url = data(phrase)
    const html = `<a href="${url}&#35;PRIVATE-FRAGMENT%ZZ">Ordinary download</a>`
    assert.deepEqual(htmlTextPlaces(html, sought), ["synthetic place"])
    assert.deepEqual(placesIn(`const a = "${url}#preview"`, sought), ["synthetic place"])
    const fragmentOnly = `${data("ordinary")}#${url}`
    assert.deepEqual(placesIn(`"${fragmentOnly}"`, sought), [])
    const map = data(JSON.stringify({ sourcesContent: [phrase] }))
    assert.deepEqual(placesIn(`//# sourceMappingURL=${map}#PRIVATE-FRAGMENT%ZZ`, sought), [
      "synthetic place",
    ])
    const missing = `//# sourceMappingURL=data:text/plain;base64#PRIVATE-FRAGMENT,${map}`
    assert.deepEqual(placesIn(missing, sought), ["Source maps could not be safely checked"])
  })

  it("retains both refusal diagnostics and independent findings in the HTML image check", () => {
    const phrase = "Distinct synthetic data value"
    const { sought } = soughtOf([{ place: "synthetic place", text: phrase }], [])
    const urls = Array.from(
      { length: 8193 },
      (_, index) => `data:text/plain;base64,${Buffer.from(`ordinary ${index}`).toString("base64")}`
    )
    const html =
      `<script>//# sourceMappingURL=data:application/json,%7B</script><p>${phrase}</p>` +
      urls.map((url) => `<span data-probe="${url.replace("data:", "d&#97;ta:")}"></span>`).join("")
    assert.deepEqual(htmlTextPlaces(html, sought), [
      "synthetic place",
      "Source maps could not be safely checked",
      "Data URLs could not be safely checked",
    ])
  })
})

describe("texts that tell whose an image is (CA-48)", () => {
  it("are told by origin, language and field, and by the position in a list", () => {
    assert.deepEqual(
      seoTexts(REAL).map(({ place }) => place),
      LOCALES.flatMap((locale) => FIELDS.map((field) => `site SEO ${locale} ${field}`))
    )
    const experience = [
      experienceItem({ technologies: ["PostgreSQL", "Some tool"] }),
      experienceItem({ id: "b", technologies: ["TypeScript"] }),
    ]
    const projects = [projectItem({ stack: ["SQLite", "Another tool"] })]
    const origin = originOf("test", { experience, projects })
    const places = contentTexts(origin).map(({ place }) => place)
    assert.ok(places.includes("test content experience item 2 text en summary"))
    assert.ok(places.includes("test content experience item 1 text en results item 1"))
    assert.deepEqual(
      places.filter((place) => /technologies|stack/.test(place)),
      [
        "test content experience item 1 technologies item 2",
        "test content projects item 1 stack item 2",
      ]
    )
    assert.ok(places.every((place) => !/start|\bid\b/.test(place)))
  })

  it("do not reserve a text that another one may have as well", () => {
    const text = (place: string, value: string, key?: string) => ({
      ...{ place, text: value },
      ...(key ? { key } : {}),
    })
    const { sought, free } = soughtOf(
      [
        text("whole", "An invented sentence"),
        text("shared", "Invented and shared", "title"),
        text("part", "to content"),
        text("one word", "Portfolio", "heading"),
        text("short", "A b"),
        text("address", "https://example.com/invented"),
        text("address of the site", SITE, "url"),
        ...MARKS,
      ],
      ["More: Invented and shared.", ...COMMON, `${SITE}/pt-br`]
    )
    assert.deepEqual(free, ["part", "short"])
    const [content, seo] = MARKS.map(({ place }) => place)
    const words = `An invented sentence, Invented and shared, https://example.com/invented, Portfolio ${SITE}`
    assert.deepEqual(placesIn(words, sought), ["whole", "address"])
    assert.deepEqual(placesIn(MARKS.map(({ text: mark }) => mark).join(), sought), [content, seo])
    // As the value of their field, in each way in which a file may have it.
    for (const said of [
      `{"title":"Invented and shared"}`,
      `{ "title" : "Invented and shared" }`,
      "const a = { title: 'Invented and shared' }",
      "a={b:1,title:`Invented and shared`}",
      inText(JSON.stringify({ title: [0, "Invented and shared"] })),
      JSON.stringify({ sourcesContent: [`{"title":"Invented and shared"}`] }),
      Buffer.from(`{"a":1,"title":"Invented and shared"}`).toString("base64"),
    ]) {
      assert.deepEqual(placesIn(said, sought), ["shared"], said)
    }
    for (const said of [
      `{"subtitle":"Invented and shared"}`,
      `a={subtitle:"Invented and shared"}`,
      `{"title":"Invented and shared more"}`,
      `{"label":"Invented and shared"}`,
      `{"heading":"Portfolios"}`,
    ]) {
      assert.deepEqual(placesIn(said, sought), [], said)
    }
  })

  it("are also told by a short sentence, but not by a part of other words or one of the interface", () => {
    const text = (place: string, value: string, key?: string) => ({
      ...{ place, text: value },
      ...(key ? { key } : {}),
    })
    const { sought, free } = soughtOf(
      [
        text("sentence", "Rá Ix", "heading"),
        text("item", "Zó, Uq"),
        text("of the interface", "Go to", "title"),
        text("part of a word of the interface", "me Ab"),
        text("one word", "Quokka", "heading"),
        text("too short", "A b"),
      ],
      ["Go to content", "Home Abbey"]
    )
    assert.deepEqual(free, ["too short"])
    for (const said of [
      "Rá Ix",
      "<h2>Rá Ix</h2>",
      "<!--Rá Ix-->",
      "a_Rá Ix, and more",
      "DeRá Ixion, Rá Ix",
      `const a = "R\\u00e1 Ix"`,
      `{"a":"b\\nRá Ix"}`,
      "R&#225; Ix",
      "/?a=R%C3%A1%20Ix&b",
      "/?a=R%C3%A1+Ix",
      "a::after{content:'R\\e1  Ix'}",
      Buffer.from("something before, Rá Ix and after").toString("base64"),
    ]) {
      assert.deepEqual(placesIn(said, sought), ["sentence"], said)
    }
    assert.deepEqual(placesIn("<li>Zó, Uq</li>", sought), ["item"])
    assert.deepEqual(placesIn("some me Ab", sought), ["part of a word of the interface"])
    for (const said of [
      "DeRá Ix",
      "Rá Ixion",
      "Rá Ix\u0301",
      "Rá Ix9",
      "Rá",
      "Ix",
      "Rá-Ix",
      "rá ix",
      "Go to content",
      "Quokka",
      "A b",
    ]) {
      assert.deepEqual(placesIn(said, sought), [], said)
    }
    assert.deepEqual(placesIn(`{"title":"Go to"}`, sought), ["of the interface"])
  })

  it("are read of the two contents of the checkout, and each one tells the invented one", () => {
    const [site, test] = [readOrigin(ROOT, "site"), readOrigin(ROOT, "test")]
    const common = commonTexts(ROOT)
    const real = expectedOf(site, test, common, SITE)
    const invented = expectedOf(test, site, common, SITE)
    // Only places and counts: a failure here must not write a text of the site.
    const seo = [...seoTexts(site), ...seoTexts(test)].map(({ place }) => place)
    for (const { sought, free } of [real, invented]) {
      const places = sought.map(({ place }) => place)
      for (const place of seo) assert.ok(places.includes(place), place)
      assert.ok(places.includes(MARKS[1]?.place ?? ""))
      assert.deepEqual(
        free.filter((place) => / SEO /.test(place)),
        []
      )
    }
    const places = real.sought.map(({ place }) => place)
    // Every text of the invented content that tells something, and not one of each item.
    const all = contentTexts(test).map(({ place }) => place)
    const left = all.filter((place) => !places.includes(place) && !real.free.includes(place))
    assert.deepEqual(left, [])
    assert.ok(all.filter((place) => places.includes(place)).length > all.length * 0.9)
    assert.ok(places.includes(MARKS[0]?.place ?? ""))
    assert.deepEqual(real.marks, MARKS)
    assert.deepEqual(invented.marks, [])
  })

  it("refuse a content that is not UTF-8 or is not there by its file alone", (t) => {
    const secret = "SENTINEL-7d20c1"
    const root = directory(t)
    const files = { profile: "x", experience: "[]", projects: "[]", site: "{}" }
    const base = join(root, "apps/web")
    for (const [name, text] of Object.entries(files))
      write(base, { [`content/${name}.json`]: text })
    const seo = seoFilesOf(inventedSeo())
    write(base, { "seo/en.json": seo.en, "seo/pt-BR.json": seo["pt-BR"] })
    const refusal = (): string => {
      try {
        readOrigin(root, "site")
      } catch (error) {
        assert.ok(error instanceof Error)
        assert.equal(error.cause, undefined)
        assert.equal(String(error.stack).includes(secret), false)
        return error.message
      }
      return "accepted"
    }
    const broken = Buffer.concat([Buffer.from(`"${secret}`), Buffer.from([0xff, 0x22])])
    write(base, { "content/projects.json": broken })
    assert.equal(refusal(), "the site content cannot be read: projects.json")
    rmSync(join(base, "content/experience.json"))
    assert.equal(refusal(), "the site content cannot be read: experience.json")
    write(base, {
      "content/experience.json": `{ "${secret}": "${secret}" }`,
      "content/projects.json": "[]",
    })
    const said = refusal()
    assert.match(said, /^Invalid site content in apps\/web\/content:/)
    assert.equal(said.includes(secret), false)
  })
})

describe("files that the build of each image wrote (CA-48)", () => {
  it("checks semantic metas and inline text groups, and exempts only the Home WebSite field", () => {
    const caption = "Ordinary interface caption"
    const own = {
      ...REAL,
      seo: {
        ...REAL.seo,
        en: {
          ...REAL.seo.en,
          home: { ...REAL.seo.en.home, title: caption, description: "WebSite" },
        },
      },
    }
    const expected = expectedOf(own, INVENTED, [...COMMON, caption], SITE)
    const page = (body = "") => homeOf(own, "en", body)
    const find = (html: string) => pageTextProblems(Buffer.from(html), expected, "en")
    const meta = `<meta property="og:title" content="${caption}">`
    assert.deepEqual(find(page(`<p>${caption}</p><svg><title>${caption}</title></svg>`)), [])
    assert.deepEqual(find(page(meta)), ["the title in og:title"])
    const doubled = page().replace(meta, meta.replace("property=", 'name="og:title" property='))
    assert.deepEqual(find(doubled), ["the title in og:title"])
    const [first = "", ...words] = own.seo.en.home.heading.split(" ")
    const tail = words.join(" ")
    assert.deepEqual(find(page(`<p>${first} <span><em>${tail}</em></span></p>`)), [
      "site SEO en heading, out of its places",
    ])
    assert.deepEqual(find(page(`<p>${first} </p><p>${tail}</p><style>${tail}</style>`)), [])
    for (const html of [
      page().replace('"inLanguage":"en"', '"inLanguage":"en","slogan":"WebSite"'),
      page('<script type="application/json">{"@type":"WebSite"}</script>'),
    ]) {
      assert.deepEqual(find(html), ["site SEO en description, out of its places"])
    }
  })

  it("have one WebSite, whose context may be the heading, and no other in a list of types", (t) => {
    const context = "https://schema.org"
    const own = {
      ...REAL,
      seo: {
        ...REAL.seo,
        en: { ...REAL.seo.en, home: { ...REAL.seo.en.home, heading: context } },
      },
    }
    const expected = expectedOf(own, INVENTED, COMMON, SITE)
    const problemsOf = (en: string) =>
      buildProblems(write(directory(t), { ...distOf(own), "client/index.html": en }), expected)
    const page = homeOf(own, "en")
    assert.deepEqual(problemsOf(page), [])
    const script = (json: string) => `<script type="application/ld+json">${json}</script>`
    const beside = (json: string) => page.replace("</head>", `${script(json)}</head>`)
    const extra = (json: string) => page.replace('"inLanguage":"en"', `"inLanguage":"en",${json}`)
    const [place, title, heading] = [
      "client/index.html: the title in WebSite",
      "client/index.html: site SEO en title, out of its places",
      "client/index.html: site SEO en heading, out of its places",
    ]
    for (const html of [
      beside('{"@type":["Organization","Person"],"additionalType":"WebSite"}'),
      extra('"about":{"@type":["Organization"],"name":"WebSite"}'),
    ]) {
      assert.notEqual(html, page)
      assert.deepEqual(problemsOf(html), [])
    }
    for (const html of [
      beside(`{"@context":"${context}","@type":"Person"}`),
      extra(`"about":{"@context":"${context}"}`),
      extra(`"description":"${context}"`),
    ]) {
      assert.notEqual(html, page)
      assert.deepEqual(problemsOf(html), [heading])
    }
    for (const html of [
      beside('{"@type":["Organization","WebSite"]}'),
      beside('{"@graph":[{"\\u0040type":["Web\\u0053ite","Thing"]}]}'),
      beside('{"@type":"Person","@type":"WebSite"}'),
      beside('{"@type":"WebSite","@type":"Person"}'),
      beside('{"@type":"Person","about":{"name":"a","n\\u0061me":"b"}}'),
      beside('{"@type":"Person"'),
      extra('"about":{"@type":["Thing","WebSite"]}'),
      page.replace('"@type":"WebSite"', '"@type":["WebSite"]'),
      page.replace('"inLanguage":"en"', '"inLanguage":"und"'),
    ]) {
      assert.notEqual(html, page)
      const problems = problemsOf(html)
      assert.deepEqual(problems.toSorted(), [place, title, heading].toSorted())
      isClosed(problems, [REAL, INVENTED])
    }
  })

  it("may have a heading that is an address of the head of both homes, and only there", (t) => {
    for (const site of [SITE, "http://127.0.0.1:4321"]) {
      const { own, addresses, files } = withAddresses(REAL, site)
      const expected = expectedOf(own, INVENTED, COMMON, site)
      const problemsWith = (changed: Record<string, string | Buffer>) =>
        buildProblems(write(directory(t), { ...files, ...changed }), expected)
      assert.deepEqual(problemsWith({}), [])
      for (const [file, locale] of [
        ["client/index.html", "en"],
        ["client/pt-br/index.html", "pt-BR"],
      ] as const) {
        const html = String(files[file])
        const url = `<meta property="og:url" content="${addresses[locale]}">`
        const found = `${file}: site SEO ${locale} heading, out of its places`
        for (const changed of [
          html.replace(url, url + url),
          html.replace("<main>", `<main>${url}`),
          html.replace("</main>", `<!-- ${addresses[locale]} --></main>`),
        ]) {
          assert.notEqual(changed, html)
          assert.ok(problemsWith({ [file]: changed }).includes(found))
        }
      }
      const script = `const a = "${addresses.en}"`
      assert.deepEqual(problemsWith({ "client/_astro/a.js": script }), [
        "browser script 1: site SEO en heading",
      ])
      const missing = MISSING.replace(
        "</head>",
        `<link rel="canonical" href="${addresses.en}"></head>`
      )
      assert.ok(
        problemsWith({ "client/404.html": missing }).includes(
          "client/404.html: site SEO en heading"
        )
      )
    }
  })

  it("may have a heading that is an address of the files of discovery, and only in their bytes", (t) => {
    for (const site of [SITE, "http://127.0.0.1:4321"]) {
      const { own, addresses, files } = withAddresses(REAL, site)
      const expected = expectedOf(own, INVENTED, COMMON, site)
      const discovery = discoveryOf(site)
      const problemsWith = (changed: Record<string, string | Buffer>) =>
        buildProblems(write(directory(t), { ...files, ...discovery, ...changed }), expected)
      assert.deepEqual(problemsWith({}), [])
      const xml = discovery["client/sitemap-0.xml"] ?? ""
      assert.ok(xml.includes(`<loc>${addresses.en}</loc>`))
      const places = LOCALES.map((locale) => `site SEO ${locale} heading`)
      const changes: Record<string, string>[] = [
        { "client/sitemap-0.xml": `${xml}\n` },
        { "client/sitemap-0.xml": xml.replace("</urlset>", `<!-- ${addresses.en} --></urlset>`) },
        { "client/robots.txt": xml },
        { "client/copy/sitemap-0.xml": xml },
        { "client/sitemap-1.xml": xml },
        { "server/sitemap-0.xml": xml },
      ]
      for (const changed of changes) {
        const problems = problemsWith(changed)
        assert.equal(problems.length, 2)
        for (const place of places) assert.ok(problems.some((one) => one.endsWith(`: ${place}`)))
        isClosed(problems, [REAL, INVENTED])
      }
      // The right file of another origin is not the one of this image.
      const other = discoveryOf("https://other.invalid")["client/sitemap-0.xml"] ?? ""
      const home = { ...REAL.seo.en.home, heading: "https://other.invalid/" }
      const strange = { ...REAL, seo: { ...REAL.seo, en: { ...REAL.seo.en, home } } }
      const dist = write(directory(t), { ...distOf(strange), "client/sitemap-0.xml": other })
      const problems = buildProblems(dist, expectedOf(strange, INVENTED, COMMON, SITE))
      assert.equal(problems.length, 1)
      assert.ok(problems[0]?.endsWith(": site SEO en heading"))
    }
  })

  it("have no loose copy of a home address, also with the common texts of the checkout", (t) => {
    const { own, addresses, files } = withAddresses(REAL, SITE)
    const common = commonTexts(ROOT)
    assert.ok(common.includes(addresses["pt-BR"]))
    const expected = expectedOf(own, INVENTED, common, SITE)
    const right = { ...files, ...discoveryOf(SITE) }
    const problemsWith = (changed: Record<string, string>) =>
      buildProblems(write(directory(t), { ...right, ...changed }), expected)
    assert.deepEqual(problemsWith({}), [])
    for (const locale of LOCALES) {
      const address = addresses[locale]
      const place = `site SEO ${locale} heading`
      for (const text of [`const a = "${address}"`, `const a = { heading: "${address}" }`]) {
        assert.deepEqual(problemsWith({ "client/_astro/a.js": text }), [
          `browser script 1: ${place}`,
        ])
      }
      const page = String(files["client/index.html"])
      const copied = page.replace("</main>", `<p>${address}</p></main>`)
      assert.deepEqual(problemsWith({ "client/index.html": copied }), [
        `client/index.html: ${place}, out of its places`,
      ])
      // A longer address may start with it.
      const longer = `const a = "${address.replace(/\/$/, "")}/another"`
      assert.deepEqual(problemsWith({ "client/_astro/a.js": longer }), [])
    }
    const source = 'const a = "https://github.com/alfredo-petri/portfolio"'
    assert.deepEqual(problemsWith({ "client/_astro/a.js": source }), [])
  })

  it("have no home address as the whole value of a Sitemap line, in another robots.txt", (t) => {
    for (const [site, common] of [
      [SITE, commonTexts(ROOT)],
      ["http://127.0.0.1:4321", COMMON],
    ] as const) {
      const { own, addresses, files } = withAddresses(REAL, site)
      const expected = expectedOf(own, INVENTED, common, site)
      const discovery = discoveryOf(site)
      const right = discovery["client/robots.txt"] ?? ""
      const problemsWith = (robots: string) =>
        buildProblems(
          write(directory(t), { ...files, ...discovery, "client/robots.txt": robots }),
          expected
        )
      assert.deepEqual(problemsWith(right), [])
      for (const locale of LOCALES) {
        const address = addresses[locale]
        const found = [`other file 2: site SEO ${locale} heading`]
        for (const robots of [
          right.replace(`${site}/sitemap-index.xml`, address),
          `User-agent: *\r\nAllow: /\r\n\r\nsitemap:\t${address} # a note\r\n`,
          `${right}Sitemap: ${address}\nSitemap: ${site}/another.xml\n`,
          `Allow: /\0Sitemap: ${address}\0`,
          // The address may have escapes, but only after the line has its limits.
          `${right}Sitemap: ${encodeURIComponent(address)} # a note\r\nSitemap: ${address}%23a\n`,
          `Sitemap: ${address}%23a\nSitemap: ${address.replaceAll("/", "%2F")}`,
        ]) {
          assert.deepEqual(problemsWith(robots), found, robots)
        }
        for (const robots of [
          `${right}Sitemap: ${address.replace(/\/$/, "")}/another.xml\n`,
          `${right}Allow: ${address}\n`,
          `${right}# Sitemap: ${address}\n`,
          ...["%23index.xml", "%20", "%09a", "%0A", "%0D", "%00", "+", "&#35;a", "\\x23a"].map(
            (end) => `Sitemap: ${address}${end}\n${right}Sitemap: ${address}${end} # a note\n`
          ),
          `Allow: /%0ASitemap: ${address}\n`,
        ]) {
          assert.deepEqual(problemsWith(robots), [], robots)
        }
        // Each text that a page shows or that a data URL has is read by its own lines.
        const place = `site SEO ${locale} heading`
        const inPage = (html: string) => htmlTextPlaces(html, expected.sought)
        assert.deepEqual(inPage(`<pre>Allow: /\nSitemap: ${address}</pre>`), [place])
        assert.deepEqual(inPage(`<pre>Allow: /\nSitemap: ${address}&#37;23a</pre>`), [])
        const inFile = (text: string) => placesIn(text, expected.sought)
        assert.deepEqual(inFile(`f("data:text/plain,Sitemap%3A%20${address}")`), [place])
        assert.deepEqual(inFile(`f("data:text/plain,Sitemap%3A%20${address}%2523a")`), [])
        assert.deepEqual(inFile(`const a = "Allow: /\\nSitemap: ${address}\\n"`), [])
      }
    }
  })

  it("checks the image's configured origin even when canonical and WebSite agree with each other", (t) => {
    const site = "http://127.0.0.1:4321"
    const expected = expectedOf(REAL, INVENTED, COMMON, site)
    const dist = write(directory(t), {
      ...distOf(REAL),
      "client/index.html": homeOf(REAL, "en", "", site),
      "client/pt-br/index.html": homeOf(REAL, "pt-BR", "", site),
    })
    assert.deepEqual(buildProblems(dist, expected), [])
    write(dist, { "client/pt-br/index.html": homeOf(REAL, "pt-BR", "", "https://wrong.invalid") })
    const problems = buildProblems(dist, expected)
    assert.deepEqual(problems, [
      "client/pt-br/index.html: the title in WebSite",
      "client/pt-br/index.html: site SEO pt-BR title, out of its places",
      "client/pt-br/index.html: link href: not published",
      "client/pt-br/index.html: data url: not published",
    ])
    assert.ok(!problems.join("\n").includes("wrong.invalid"))
    isClosed(problems, [REAL, INVENTED])
  })

  it("are approved in both directions, with texts that need every escape", (t) => {
    for (const [own, other] of PAIRS) {
      const dist = write(directory(t), distOf(own))
      assert.deepEqual(buildProblems(dist, expectedOf(own, other, COMMON, SITE)), [])
    }
  })

  it("are refused by the place of each text of the other content or language", (t) => {
    for (const [own, other] of PAIRS) {
      const expected = expectedOf(own, other, COMMON, SITE)
      for (const locale of LOCALES) {
        const page = locale === "en" ? "client/index.html" : "client/pt-br/index.html"
        const language = locale === "en" ? "pt-BR" : "en"
        for (const field of FIELDS) {
          const strange = other.seo[locale].home[field]
          const translated = own.seo[language].home[field]
          // Where a page would have it if somebody only looked at its places.
          for (const [text, place] of [
            [strange, `${other.source} SEO ${locale} ${field}`],
            [translated, `${own.source} SEO ${language} ${field}`],
          ] as const) {
            const props = `<div data-props="${inText(JSON.stringify({ a: text }))}"></div>`
            const dist = write(directory(t), { ...distOf(own), [page]: homeOf(own, locale, props) })
            const problems = buildProblems(dist, expected)
            assert.deepEqual(problems, [`${page}: ${place}, out of its places`])
            isClosed(problems, [own, other])
          }
        }
      }
      // The whole page of the other content: every place is wrong, and every text is strange.
      const swapped = write(directory(t), {
        ...distOf(own),
        "client/index.html": homeOf(other, "en"),
      })
      const problems = buildProblems(swapped, expected)
      assert.equal(problems.filter((one) => / in | the footer/.test(one)).length, 10)
      for (const field of FIELDS) {
        const place = `${other.source} SEO en ${field}, out of its places`
        assert.ok(problems.includes(`client/index.html: ${place}`), field)
      }
      isClosed(problems, [own, other])
    }
  })

  it("have no text of any content but in the homes, told by the kind of the file", (t) => {
    for (const [own, other] of PAIRS) {
      const expected = expectedOf(own, other, COMMON, SITE)
      for (const origin of [own, other]) {
        const { title } = origin.seo.en.home
        const place = `${origin.source} SEO en title`
        const json = JSON.stringify(title)
        const map = JSON.stringify({ version: 3, sourcesContent: [`const a = ${json}`] })
        const inline = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString("base64")}`
        const named = JSON.stringify({ version: 3, sources: [], names: [title], mappings: "" })
        const inlineNamed = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(named).toString("base64")}`
        for (const [file, content, problem] of [
          ["client/_astro/b.js", inlineNamed, "browser script 2"],
          ["client/_astro/b.js.map", named, "source map 1"],
          ["client/_astro/a.js", `const a = ${json}`, "browser script 1"],
          ["client/_astro/b.js", inline, "browser script 2"],
          ["server/main.js", `const a = ${json}`, "server script 2"],
          ["client/_astro/a.css", `a::after{content:${json}}`, "style 1"],
          ["client/_astro/a.js.map", map, "source map 1"],
          ["server/some.json", `{"a":${json}}`, "other file 2"],
          [
            "client/404.html",
            MISSING.replace("</body>", `<!-- ${title} --></body>`),
            "client/404.html",
          ],
        ] as const) {
          const dist = write(directory(t), { ...distOf(own), [file]: content })
          const problems = buildProblems(dist, expected)
          assert.deepEqual(problems, [`${problem}: ${place}`], file)
          isClosed(problems, [own, other])
        }
      }
    }
  })

  it("have no invented text of the other files either, nor their marks", (t) => {
    const projects = [projectItem()]
    const own = originOf("site")
    const other = originOf("test", { projects })
    const expected = expectedOf(own, other, COMMON, SITE)
    const [text] = contentTexts(other).filter(({ place }) => place.endsWith("en description"))
    assert.ok(text)
    for (const { place, text: value } of [text, ...MARKS]) {
      const dist = write(directory(t), { ...distOf(own), "server/entry.mjs": `// ${value}` })
      assert.deepEqual(buildProblems(dist, expected), [`server script 1: ${place}`])
    }
    // Its own content is not a problem, and the one of the site is one of the invented image.
    const site = originOf("site", { projects })
    const files = (origin: Origin) => ({ ...distOf(origin), "server/entry.mjs": `// ${text.text}` })
    const approved = write(directory(t), files(site))
    assert.deepEqual(buildProblems(approved, expectedOf(site, INVENTED, COMMON, SITE)), [])
    const refused = write(directory(t), files(INVENTED))
    assert.deepEqual(buildProblems(refused, expectedOf(INVENTED, site, COMMON, SITE)), [
      "server script 1: site content projects item 1 text en description",
    ])
  })

  it("finds protected relative file paths even when the bytes of the files are neutral", (t) => {
    const phrase = "Distinct café heading"
    const caption = "Shared interface caption"
    const site = originOf("site")
    const own = {
      ...site,
      seo: {
        en: { ...site.seo.en, home: { heading: phrase, title: caption, description: "json" } },
        "pt-BR": {
          ...site.seo["pt-BR"],
          home: { ...site.seo["pt-BR"].home, title: "ThemeToggle" },
        },
      },
    }
    const expected = expectedOf(own, INVENTED, [...COMMON, caption], SITE)
    const dist = join(directory(t), phrase, "dist")
    const files = {
      ...distOf(own),
      "client/_astro/ThemeToggle.Kp2g.js": "0",
      "client/_astro/ThemeToggle.js": "0",
      [`client/_astro/${Buffer.from(phrase).toString("base64url")}.js`]: "0",
      "client/Distinct.txt": "0",
      [`client/${caption}.txt`]: "0",
      [`client/title:"${caption}".json`]: "0",
    }
    assert.deepEqual(buildProblems(write(dist, files), expected), [])

    const mark = MARKS[1]
    assert.ok(mark)
    write(dist, {
      [`client/${phrase}.png`]: "0",
      [`server/${encodeURIComponent(phrase)}/entry.mjs`]: "0",
      [`server/z-${mark.text}name.mjs`]: "0",
    })
    const problems = buildProblems(dist, expected)
    assert.deepEqual(problems, [
      "other file 1: site SEO en heading, in the file path",
      "server script 1: site SEO en heading, in the file path",
      "server script 4: the mark of the test SEO, in the file path",
    ])
    isClosed(problems, [own, INVENTED])
  })

  it("may have the same text in both contents, and then only its place counts", (t) => {
    const title = "Shared title of both"
    const same = (origin: Origin): Origin => ({
      ...origin,
      seo: {
        en: { locale: "en", home: { ...origin.seo.en.home, title } },
        "pt-BR": { locale: "pt-BR", home: { ...origin.seo["pt-BR"].home, title } },
      },
    })
    const [own, other] = [same(REAL), same(INVENTED)]
    const expected = expectedOf(own, other, COMMON, SITE)
    const files = distOf(own)
    assert.deepEqual(buildProblems(write(directory(t), files), expected), [])
    const wrong = {
      ...own,
      seo: {
        ...own.seo,
        en: { ...own.seo.en, home: { ...own.seo.en.home, title: "Another title" } },
      },
    }
    const dist = write(directory(t), { ...files, "client/index.html": homeOf(wrong, "en") })
    // The place is still of its own content: the other one has the same text, and it is wrong here.
    assert.equal(buildProblems(dist, expected).length, 6)
    const script = write(directory(t), { ...files, "client/_astro/a.js": `const a = "${title}"` })
    assert.deepEqual(
      buildProblems(script, expected),
      ["site", "test"].flatMap((source) =>
        LOCALES.map((locale) => `browser script 1: ${source} SEO ${locale} title`)
      )
    )
  })

  it("are refused when one is missing, is not a file or leads to a page that is not there", (t) => {
    const expected = expectedOf(REAL, INVENTED, COMMON, SITE)
    const files = distOf(REAL)
    const without = (...names: string[]) =>
      Object.fromEntries(Object.entries(files).filter(([name]) => !names.includes(name)))
    const cases: [Record<string, string | Buffer>, string[]][] = [
      [without("client/404.html"), ["client/404.html: is not there"]],
      [without("client/pt-br/index.html"), ["client/pt-br/index.html: is not there"]],
      [without("server/pages.json"), ["list of pages: is not the one of the build"]],
      [
        {
          ...files,
          "server/pages.json": PAGES.replace('"about": {}', '"about": { "en": "/about" }'),
        },
        ["list of pages: is not the one of the build"],
      ],
      [without("server/main.js", "server/entry.mjs"), ["server script: there is none"]],
      [{ ...files, "client/about/index.html": "<h1>a</h1>" }, ["other page 1: not published"]],
      [
        { ...files, "client/index.html": homeOf(REAL, "en", '<a href="/blog">a</a>') },
        ["client/index.html: a href: not published"],
      ],
      [
        { ...files, "client/404.html": "<h1>a</h1>" },
        [
          "client/404.html: the title of the interface",
          "client/404.html: the headings of the interface",
        ],
      ],
    ]
    for (const [changed, problems] of cases) {
      assert.deepEqual(buildProblems(write(directory(t), changed), expected), problems)
    }
    const linked = write(directory(t), files)
    symlinkSync("/dev/null", join(linked, "client/link.js"))
    assert.deepEqual(buildProblems(linked, expected), ["something that is not a file"])
  })
})

describe("answers of the web of each image (CA-48)", () => {
  const VERSION = "1.2.3"
  const answersOf = (files: Readonly<Record<string, string | Buffer>>, indexed = false) => {
    const page = (name: string, status = 200): Answer => ({
      status,
      headers: { "content-type": "text/html", ...(indexed ? {} : { "x-robots-tag": "noindex" }) },
      body: Buffer.from(files[name] ?? ""),
    })
    const health = (): Answer => ({
      status: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ status: "ok", version: VERSION })),
    })
    return {
      "/": page("client/index.html"),
      "/pt-br": page("client/pt-br/index.html"),
      "/missing": page("client/404.html", 404),
      "/health/ready": health(),
      "/health/live": health(),
    } satisfies Record<Route, Answer>
  }

  it("are the pages of its files and the exact health, in both directions", (t) => {
    for (const [own, other] of PAIRS) {
      const files = distOf(own)
      const dist = write(directory(t), files)
      const expected = expectedOf(own, other, COMMON, SITE)
      for (const indexed of [true, false]) {
        const answers = answersOf(files, indexed)
        assert.deepEqual(answerProblems(answers, dist, expected, { version: VERSION, indexed }), [])
      }
    }
  })

  it("may have a heading that is an address of their own head", (t) => {
    for (const site of [SITE, "http://127.0.0.1:4321"]) {
      const { own, files } = withAddresses(REAL, site)
      const dist = write(directory(t), files)
      const expected = expectedOf(own, INVENTED, COMMON, site)
      const version = { version: VERSION, indexed: false }
      assert.deepEqual(answerProblems(answersOf(files), dist, expected, version), [])
    }
  })

  it("are refused by the route and what is wrong, never by what they say", (t) => {
    for (const [own, other] of PAIRS) {
      const files = distOf(own)
      const dist = write(directory(t), files)
      const expected = expectedOf(own, other, COMMON, SITE)
      const { title } = other.seo.en.home
      const good = answersOf(files)
      const problemsWith = (route: Route, change: Partial<Answer>) => {
        const answers = { ...good, [route]: { ...good[route], ...change } }
        const problems = answerProblems(answers, dist, expected, {
          version: VERSION,
          indexed: false,
        })
        isClosed(problems, [own, other])
        return problems
      }
      const place = `${other.source} SEO en title`
      const notIt = "is not the page of the image"
      const body = Buffer.from(MISSING.replace("</body>", `<p>${inText(title)}</p></body>`))
      assert.deepEqual(problemsWith("/missing", { body }), [
        `/missing: ${notIt}`,
        `/missing: ${place}`,
      ])
      assert.deepEqual(problemsWith("/", { status: 500 }), ["/: status 500 instead of 200"])
      assert.deepEqual(problemsWith("/", { headers: {} }), ["/: another x-robots-tag"])
      assert.deepEqual(
        problemsWith("/pt-br", {
          headers: { "x-robots-tag": "noindex", "x-title": encodeURIComponent(title) },
        }),
        [`/pt-br: ${place}, in a header`]
      )
      const swapped = problemsWith("/pt-br", { body: good["/"].body })
      assert.ok(swapped.includes(`/pt-br: ${notIt}`))
      assert.ok(swapped.includes("/pt-br: the heading in h1"))
      for (const said of [title, `{"status":"${title}"`, "", "null"]) {
        assert.deepEqual(problemsWith("/health/ready", { body: Buffer.from(said) }), [
          "/health/ready: is not the expected health",
        ])
      }
      const more = JSON.stringify({ status: "ok", version: VERSION, title })
      assert.deepEqual(problemsWith("/health/live", { body: Buffer.from(more) }), [
        "/health/live: is not the expected health",
      ])
    }
  })

  it("are not repeated when the command that asks for them fails or says something else", () => {
    const secret = "SENTINEL-7d20c1"
    const refusal = (status: number | null, stdout: string): string => {
      try {
        readAnswer("GET /", { status, stdout })
      } catch (error) {
        assert.ok(error instanceof Error)
        assert.equal(error.cause, undefined)
        return error.message
      }
      return "accepted"
    }
    const answer = { status: 200, headers: { a: "b" }, bodyBase64: "YQ==" }
    assert.deepEqual(readAnswer("GET /", { status: 0, stdout: JSON.stringify(answer) }), {
      ...{ status: 200, headers: { a: "b" }, body: Buffer.from("a") },
    })
    assert.equal(refusal(1, secret), "GET /: the web did not answer")
    assert.equal(refusal(null, secret), "GET /: the web did not answer")
    const form = "GET /: the answer has another form"
    for (const stdout of [
      ...[secret, "", "null", `{"status":200,"headers":{},"bodyBase64":"${secret}`],
      JSON.stringify({ ...answer, status: secret }),
      JSON.stringify({ ...answer, bodyBase64: [secret] }),
      JSON.stringify({ ...answer, headers: null }),
    ]) {
      assert.equal(refusal(0, stdout), form)
    }

    const paths = ["/", "/a", "/b"]
    const said = (stdout: string, status = 0) => statusProblems(paths, { status, stdout })
    assert.deepEqual(said("[200,200,200]"), [])
    assert.deepEqual(said(`[200,404,"${secret}"]`), [
      "destination 2 of 3: status 404",
      "destination 3 of 3: no status",
    ])
    for (const [stdout, status] of [
      ["[200,200]", 0],
      [secret, 0],
      ["[200,200,200]", 1],
    ] as const) {
      assert.deepEqual(said(stdout, status), ["the destinations of the pages did not answer"])
    }
  })

  it("lead to every address that the pages have, each once", (t) => {
    const dist = write(directory(t), distOf(REAL))
    assert.deepEqual(pathsOfPages(dist, SITE), ["/", "/_astro/a.css", "/_astro/a.js", "/pt-br"])
  })
})

describe("layers and configuration of each image (CA-48)", () => {
  // Without any known original, everything is read.
  const originals = { base: [], candidates: () => [] }
  const problemsOf = (
    t: TestContext,
    [own, other]: readonly [Origin, Origin],
    layers: readonly Buffer[],
    labels?: object
  ) => {
    const { root, id } = save(t, layers, labels)
    const problems = imageTextProblems(root, id, expectedOf(own, other, COMMON, SITE), originals)
    isClosed(problems, [own, other])
    return problems
  }
  const SYSTEM = tar({ name: "usr/bin/node", content: "node" })
  const PAGE_OF = { en: "client/index.html", "pt-BR": "client/pt-br/index.html" }

  it("have every text of their own content and none of the other one, in both directions", (t) => {
    for (const pair of PAIRS) {
      const [own, other] = pair
      assert.deepEqual(problemsOf(t, pair, [SYSTEM, tar(...appOf(own))]), [])
      // The control: the other image has everything wrong, by origin, language and field.
      const problems = problemsOf(t, pair, [SYSTEM, tar(...appOf(other))])
      const where = "in layer 2 of 2"
      for (const locale of LOCALES) {
        const page = PAGE_OF[locale]
        for (const field of FIELDS) {
          const place = `${other.source} SEO ${locale} ${field}`
          assert.ok(problems.includes(`${page}: ${place}, out of its places: ${where}`), place)
        }
        const places = problems.filter((one) => one.startsWith(`${page}: the `))
        assert.equal(places.length, 10, page)
        assert.ok(problems.includes(`${page}: right in no layer`), page)
      }
      assert.equal(problems.length, 2 * (3 + 10 + 1))
      // Without its pages, none of its texts is proven.
      assert.deepEqual(
        problemsOf(t, pair, [SYSTEM]),
        LOCALES.map((locale) => `${PAGE_OF[locale]}: right in no layer`)
      )
    }
  })

  it("are refused by one text, also escaped, hidden by a later layer or in the configuration", (t) => {
    for (const pair of PAIRS) {
      const [own, other] = pair
      const app = tar(...appOf(own))
      for (const origin of [own, other]) {
        for (const locale of LOCALES) {
          for (const field of FIELDS) {
            const text = origin.seo[locale].home[field]
            const place = `${origin.source} SEO ${locale} ${field}`
            for (const content of [
              text,
              inText(text),
              jsonForScript(text),
              Buffer.from(`..${text}..`).toString("base64"),
            ]) {
              const hidden = tar({ name: "src/apps/web/seo/en.json", content })
              const gone = tar({ name: "src/.wh.apps", content: "" })
              assert.deepEqual(problemsOf(t, pair, [SYSTEM, hidden, gone, app]), [
                `${place}: in layer 2 of 4`,
              ])
            }
            assert.deepEqual(problemsOf(t, pair, [SYSTEM, app], { a: text }), [
              `${place}: in the configuration`,
            ])
          }
        }
      }
    }
  })

  it("have no page of the other content that a later layer replaced", (t) => {
    for (const pair of PAIRS) {
      const [own, other] = pair
      const problems = problemsOf(t, pair, [SYSTEM, tar(...appOf(other)), tar(...appOf(own))])
      assert.equal(problems.length, 2 * (3 + 10))
      assert.ok(problems.every((problem) => problem.endsWith(": in layer 2 of 3")))
    }
  })

  it("rejects an earlier Home with the right name and wrong origin in both places", (t) => {
    const path = PAGE_OF.en
    const wrong = homeOf(REAL, "en", "", "https://wrong.invalid")
    const problems = problemsOf(
      t,
      [REAL, INVENTED],
      [SYSTEM, tar({ name: `app/dist/${path}`, content: wrong }), tar(...appOf(REAL))]
    )
    assert.deepEqual(problems, [
      `${path}: the title in WebSite: in layer 2 of 3`,
      `${path}: site SEO en title, out of its places: in layer 2 of 3`,
    ])
  })

  it("rejects an earlier Home with a second WebSite, or with a data script that cannot be read", (t) => {
    const path = PAGE_OF.en
    for (const json of [
      '{"@type":["Thing","WebSite"]}',
      '{"@type":"WebSite","@type":"Person"}',
      '{"@type":"Person"',
    ]) {
      const second = `<script type="application/ld+json">${json}</script>`
      const content = homeOf(REAL, "en").replace("</head>", `${second}</head>`)
      const problems = problemsOf(
        t,
        [REAL, INVENTED],
        [SYSTEM, tar({ name: `app/dist/${path}`, content }), tar(...appOf(REAL))]
      )
      assert.deepEqual(problems, [
        `${path}: the title in WebSite: in layer 2 of 3`,
        `${path}: site SEO en title, out of its places: in layer 2 of 3`,
      ])
    }
  })

  it("accepts a heading that is the context of the WebSite, in every layer", (t) => {
    const home = { ...REAL.seo.en.home, heading: "https://schema.org" }
    const own = { ...REAL, seo: { ...REAL.seo, en: { ...REAL.seo.en, home } } }
    assert.deepEqual(problemsOf(t, [own, INVENTED], [SYSTEM, tar(...appOf(own))]), [])
  })

  it("accepts headings that are the addresses of the head, and finds them in an earlier file", (t) => {
    const { own, addresses, files } = withAddresses(REAL, SITE)
    const app = tar(
      ...Object.entries(files).map(([name, content]) => ({
        name: `app/dist/${name}`,
        content: content.toString(),
      }))
    )
    assert.deepEqual(problemsOf(t, [own, INVENTED], [SYSTEM, app]), [])
    const discovery = discoveryOf(SITE)
    const layerOf = (written: Record<string, string>, root = "app/dist") =>
      tar(
        ...Object.entries(written).map(([name, content]) => ({ name: `${root}/${name}`, content }))
      )
    assert.deepEqual(problemsOf(t, [own, INVENTED], [SYSTEM, layerOf(discovery), app]), [])
    // Changed or in another folder, it is found also when a later layer has the right one.
    const places = LOCALES.map((locale) => `site SEO ${locale} heading: in layer 2 of 4`)
    const changed = { "client/sitemap-0.xml": `${discovery["client/sitemap-0.xml"]}\n` }
    for (const earlier of [layerOf(changed), layerOf(discovery, "old/dist")]) {
      const layers = [SYSTEM, earlier, layerOf(discovery), app]
      assert.deepEqual(problemsOf(t, [own, INVENTED], layers), places)
    }
    // The common texts of the checkout change nothing: the configuration has the address of the source.
    const labels = {
      "org.opencontainers.image.source": "https://github.com/alfredo-petri/portfolio",
    }
    const loose = tar({ name: "old/b.js", content: `const a = "${addresses["pt-BR"]}"` })
    for (const [layers, found] of [
      [[SYSTEM, layerOf(discovery), app], []],
      [[SYSTEM, loose, layerOf(discovery), app], ["site SEO pt-BR heading: in layer 2 of 4"]],
    ] as const) {
      const { root, id } = save(t, layers, labels)
      const expected = expectedOf(own, INVENTED, commonTexts(ROOT), SITE)
      assert.deepEqual(imageTextProblems(root, id, expected, originals), found)
    }
    const old = tar({ name: "old/a.js", content: `const a = "${addresses.en}"` })
    assert.deepEqual(problemsOf(t, [own, INVENTED], [SYSTEM, old, app]), [
      "site SEO en heading: in layer 2 of 3",
    ])
  })

  it("have no home address in a Sitemap line that a later layer replaced", (t) => {
    for (const [site, common] of [
      [SITE, commonTexts(ROOT)],
      ["http://127.0.0.1:4321", COMMON],
    ] as const) {
      const { own, addresses, files } = withAddresses(REAL, site)
      const expected = expectedOf(own, INVENTED, common, site)
      const discovery = discoveryOf(site)
      const right = discovery["client/robots.txt"] ?? ""
      const app = tar(
        ...Object.entries({ ...files, ...discovery }).map(([name, content]) => ({
          name: `app/dist/${name}`,
          content: content.toString(),
        }))
      )
      const problemsIn = (name: string, robots: string) => {
        // Its neighbours are searched together with it.
        const earlier = tar(
          { name: "old/a.txt", content: "Allow: /" },
          { name, content: robots },
          { name: "old/b.txt", content: "Allow: /" }
        )
        const { root, id } = save(t, [SYSTEM, earlier, app])
        return imageTextProblems(root, id, expected, originals)
      }
      for (const name of ["app/dist/client/robots.txt", "old/robots.txt"]) {
        assert.deepEqual(problemsIn(name, right), [])
        for (const locale of LOCALES) {
          const address = addresses[locale]
          const found = [`site SEO ${locale} heading: in layer 2 of 3`]
          for (const robots of [
            `Sitemap: ${address}`,
            right.replace(`${site}/sitemap-index.xml`, address),
            `Allow: /\r\nsitemap : ${address} # a note\r\n`,
            `Sitemap: ${address}%23a\nSitemap: ${encodeURIComponent(address)}`,
          ]) {
            assert.deepEqual(problemsIn(name, robots), found, robots)
          }
          for (const end of ["%23index.xml", "%00", "+"]) {
            assert.deepEqual(problemsIn(name, `Sitemap: ${address}${end}`), [], end)
          }
          const longer = `${right}Sitemap: ${address.replace(/\/$/, "")}/another.xml\n`
          assert.deepEqual(problemsIn(name, longer), [])
        }
      }
    }
  })

  it("may have the origin of the site in its own label, and nowhere else", (t) => {
    const label = "io.portfolio.public-origin"
    const elsewhere = "https://other.invalid"
    for (const [site, common] of [
      [SITE, commonTexts(ROOT)],
      ["http://127.0.0.1:4321", COMMON],
    ] as const) {
      const ownWith = (heading: string): Origin => {
        const seoOf = <Locale extends "en" | "pt-BR">(locale: Locale) => ({
          locale,
          home: { ...REAL.seo[locale].home, heading },
        })
        return { ...REAL, seo: { en: seoOf("en"), "pt-BR": seoOf("pt-BR") } }
      }
      const problemsWith = (
        rewrite?: (config: string) => string,
        {
          heading = site,
          origin = site,
          earlier = [],
        }: { heading?: string; origin?: string; earlier?: Buffer[] } = {}
      ) => {
        const own = ownWith(heading)
        const files = {
          ...distOf(own),
          "client/index.html": homeOf(own, "en", "", site),
          "client/pt-br/index.html": homeOf(own, "pt-BR", "", site),
        }
        const app = tar(
          ...Object.entries(files).map(([name, content]) => ({
            name: `app/dist/${name}`,
            content: content.toString(),
          }))
        )
        const labels = {
          "org.opencontainers.image.source": "https://github.com/alfredo-petri/portfolio",
          [label]: origin,
          "org.opencontainers.image.version": "1.0.0",
        }
        const { root, id } = save(t, [SYSTEM, ...earlier, app], labels, rewrite)
        const problems = imageTextProblems(
          root,
          id,
          expectedOf(own, INVENTED, common, site),
          originals
        )
        isClosed(problems, [own, INVENTED])
        assert.equal(problems.join("\n").includes(heading), false)
        return problems
      }
      const places = LOCALES.map((locale) => `site SEO ${locale} heading: in the configuration`)
      const entry = `"${label}":"${site}"`
      const change = (from: string, to: string) => (config: string) => {
        assert.equal(config.split(from).length, 2)
        return config.replace(from, to)
      }

      assert.deepEqual(problemsWith(), [])
      assert.deepEqual(
        problemsWith((config) => JSON.stringify(JSON.parse(config), null, 2)),
        []
      )
      assert.deepEqual(problemsWith(change(label, "io.portfolio.public\\u002dorigin")), [])
      for (const rewrite of [
        // Another value, with the right label in its place.
        change('"Labels":{', `"Labels":{"a":"${site}",`),
        change(entry, `${entry},"a":"${site}"`),
        change('"Labels":{', `"Labels":{"${site}":"a",`),
        change('"config":{', `"config":{"Env":["${site}"],`),
        change('"config":{', `"config":{"Env":["A='${site}'"],`),
        change('"rootfs":', `"history":[{"created_by":"${site}"}],"rootfs":`),
        change('"rootfs":', `"history":[{"created_by":"LABEL a=\\"${site}\\""}],"rootfs":`),
        change('"rootfs":', `"history":[{"comment":"${site.replaceAll("/", "\\/")}"}],"rootfs":`),
        // The same name at another level.
        change('{"config":', `{${entry},"config":`),
        change('{"config":', `{"Labels":{${entry}},"config":`),
        change('{"config":', `{"container_config":{"Labels":{${entry}}},"config":`),
        change('"config":{', `"config":{${entry},`),
        change('"Labels":{', `"Labels":{"a":{${entry}},`),
        // The label with an escape in its value is not the bytes that the build writes.
        change(`"${site}"`, `"${site.replaceAll("/", "\\/")}"`),
        change(`"${site}"`, `"${site.replace(":", "\\u003a")}"`),
        // A repeated key, whichever of them a reader takes.
        change(entry, `${entry},${entry}`),
        change(entry, `"${label}":"${elsewhere}",${entry}`),
        change(entry, `${entry},"${label}":"${elsewhere}"`),
        change(entry, `"io.portfolio.public\\u002dorigin":"${elsewhere}",${entry}`),
        change(entry, `${entry},"io.portfolio.public\\u002dorigin":"${elsewhere}"`),
        change('"Labels":{', '"Labels":{},"Labels":{'),
        change('"Labels":{', '"L\\u0061bels":{},"Labels":{'),
        change('{"config":', '{"config":{},"config":'),
        change('"rootfs":', '"history":[{"a":1,"\\u0061":2}],"rootfs":'),
      ]) {
        assert.deepEqual(problemsWith(rewrite), places)
      }
      // The origin of another site is not the one of this image, also in the right place.
      const strange = { heading: elsewhere, origin: elsewhere }
      assert.deepEqual(problemsWith(undefined, strange), places)
      // Everything else of the configuration is still searched.
      const { title } = INVENTED.seo.en.home
      assert.deepEqual(problemsWith(change(entry, `${entry},"a":${JSON.stringify(title)}`)), [
        "test SEO en title: in the configuration",
      ])
      // A file of a layer with the same words is not the configuration.
      const copied = tar({ name: "old/a.json", content: `{"config":{"Labels":{${entry}}}}` })
      assert.deepEqual(
        problemsWith(undefined, { earlier: [copied] }),
        LOCALES.map((locale) => `site SEO ${locale} heading: in layer 2 of 3`)
      )
    }
  })

  it("does not reopen a refused map from the HTML bytes of another layer member", (t) => {
    const payload = Buffer.from(INVENTED.seo.en.home.title).toString("base64")
    const url = `d&#97;ta:application/json;base64,${payload}`
    const html = `<div data-map="&#47;/# sourceMappingURL&#61;${url}"></div>`
    const problems = problemsOf(
      t,
      [REAL, INVENTED],
      [SYSTEM, tar({ name: "old/page.html", content: html }), tar(...appOf(REAL))]
    )
    assert.deepEqual(problems, ["Source maps could not be safely checked: in layer 2 of 3"])
  })

  it("have no foreign text in a Base64 that only a browser's rules can read", (t) => {
    const encoded = Buffer.from(INVENTED.seo.en.home.title).toString("base64")
    const content = `const a = "data:text/plain;base64,${withSpareBits(encoded)}#preview"`
    const layers = [SYSTEM, tar({ name: "old/a.js", content }), tar(...appOf(REAL))]
    assert.deepEqual(problemsOf(t, [REAL, INVENTED], layers), [
      "test SEO en title: in layer 2 of 3",
    ])
    const dist = write(directory(t), { ...distOf(REAL), "client/_astro/b.js": content })
    assert.deepEqual(buildProblems(dist, expectedOf(REAL, INVENTED, COMMON, SITE)), [
      "browser script 2: test SEO en title",
    ])
  })

  it("have no foreign text in the metadata of a map that a later layer hides", (t) => {
    const { title } = INVENTED.seo.en.home
    const map = { version: 3, sources: [], names: [], mappings: "" }
    for (const leaking of [
      { ...map, sources: [title] },
      { ...map, file: encodeURIComponent(title) },
      { version: 3, sections: [{ url: title }] },
    ]) {
      const json = JSON.stringify(leaking)
      const url = `data:application/json;base64,${Buffer.from(json).toString("base64")}`
      for (const [name, content] of [
        ["old/a.js.map", json],
        ["old/a.js", `//# sourceMappingURL=${url}`],
      ] as const) {
        const layers = [SYSTEM, tar({ name, content }), tar(...appOf(REAL))]
        assert.deepEqual(problemsOf(t, [REAL, INVENTED], layers), [
          "test SEO en title: in layer 2 of 3",
        ])
      }
    }
  })

  it("may have a long name, which is the one that counts", (t) => {
    const { title } = INVENTED.seo.en.home
    const [home, ...others] = appOf(REAL)
    assert.ok(home)
    // The short one says that it is a page, and the long one that it is not.
    const path = `src/${"a/".repeat(60)}b.html`
    const layer = tar(...long(path, home.content, "app/dist/client/index.html"), home, ...others)
    const problems = problemsOf(t, [REAL, INVENTED], [SYSTEM, layer])
    assert.deepEqual(
      problems,
      FIELDS.map((field) => `site SEO en ${field}: in layer 2 of 2`)
    )
    const named = tar({ name: `tmp/${title}.bin`, content: "0" }, home, ...others)
    assert.deepEqual(problemsOf(t, [REAL, INVENTED], [SYSTEM, named]), [
      "test SEO en title: in layer 2 of 2",
    ])
    const longName = `app/dist/client/${"a/".repeat(55)}${encodeURIComponent(title)}.bin`
    const longNamed = tar(...long(longName, "0", "tmp/a"), home, ...others)
    assert.deepEqual(problemsOf(t, [REAL, INVENTED], [SYSTEM, longNamed]), [
      "test SEO en title: in layer 2 of 2",
    ])
  })
})

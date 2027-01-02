import { describe, expect, it } from "vitest"

import {
  headingsOf,
  inventedSeo,
  isNotFoundPage,
  seoResidue,
  withoutParts,
  withoutSeo,
} from "./seo.ts"

const SITE = "https://example.invalid"

/** The parts of a home that have its texts, as the build writes them. */
const pageOf = (source: string, locale: "en" | "pt-BR" = "en", more = "") => {
  const { heading, title, description } = inventedSeo(source)[locale].home
  const canonical = `${SITE}${locale === "en" ? "/" : "/pt-br"}`
  return [
    `<head><title>${title}</title><meta name="description" content="${description}">`,
    `<meta property="og:site_name" content="${title}"><meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    `<link rel="canonical" href="${canonical}">`,
    `<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite",`,
    `"name":"${title}","url":"${canonical}","inLanguage":"${locale}"}</script></head>`,
    `<main><h1 class="a">${heading}</h1>${more}</main><footer><p>${title}</p></footer>`,
  ].join("")
}

describe("comparison of the home of the site and the invented one (CA-48)", () => {
  it("finds them equal when only the texts of the SEO are others", () => {
    for (const locale of ["en", "pt-BR"] as const) {
      const [site, test] = ["site", "test"].map((source) =>
        withoutSeo(pageOf(source, locale), inventedSeo(source)[locale])
      )
      expect(site).toBe(test)
      expect(site).not.toContain("Invented")
    }
  })

  it("keeps any other difference, however small", () => {
    const { en } = inventedSeo("site")
    const page = withoutSeo(pageOf("site"), en)
    for (const more of [" ", "<b></b>", "<!-- -->", inventedSeo("test").en.home.title]) {
      expect(withoutSeo(pageOf("site", "en", more), en)).not.toBe(page)
    }
  })

  it("refuses a text that was left in another place, or that is missing in one of its own", () => {
    const { en } = inventedSeo("site")
    for (const [field, text] of Object.entries(en.home)) {
      for (const residue of [`<!-- ${text} -->`, `<astro-island props="${text}">`, text]) {
        expect(() => withoutSeo(pageOf("site", "en", residue), en)).toThrow(
          `the ${field} is in another place too`
        )
      }
      const parts = pageOf("site").split(text)
      for (const index of parts.slice(1).keys()) {
        const less = parts.reduce((html, part, at) => html + (at === index + 1 ? "" : text) + part)
        expect(() => withoutSeo(less, en), `${field} ${index}`).toThrow(/is 0 times in/)
        // One in the place of another, as a title that is the heading.
        const other = parts.reduce(
          (html, part, at) => html + (at === index + 1 ? "x" : text) + part
        )
        expect(() => withoutSeo(other, en), `${field} ${index}`).toThrow(/is 0 times in/)
      }
    }
    expect(() => withoutSeo(pageOf("site") + pageOf("site"), en)).toThrow(/is 2 times in/)
    // Neither says the text.
    expect(() => withoutSeo(pageOf("test"), en)).not.toThrow(/Invented/)
  })
})

describe("headings of a page, without their text (CA-48)", () => {
  const OWN = `Invented "heading" & 'more' <b>`
  const ESCAPED = "Invented &quot;heading&quot; &amp; &#39;more&#39; &lt;b&gt;"
  const page = (body: string, head = "") => `<html><head>${head}</head><body>${body}</body></html>`

  it("are the ones that a browser reads, however they are written", () => {
    for (const text of [
      ESCAPED,
      `Invented "heading" &amp; 'more' &lt;b>`,
      "Invented &#34;heading&#x22; &#38; &apos;more&apos; &#x3C;b&#62;",
    ]) {
      expect(headingsOf(page(`<h1 class="a">${text}</h1>`), OWN)).toEqual(["its own"])
      expect(headingsOf(page(`<H1 title="a > b">${text}</H1 >`), OWN)).toEqual(["its own"])
    }
    expect(headingsOf(page("<h1>a\r\nb</h1>"), "a\r\nb")).toEqual(["its own"])
  })

  it("are not the same words where they are no heading", () => {
    const words = `<h1>${ESCAPED}</h1>`
    for (const [head, body] of [
      [`<meta name="description" content="<h1>Invented</h1>">`, ""],
      [`<title>${words}</title>`, ""],
      [`<script type="application/ld+json">{"a":"${words}"}</script>`, ""],
      ["", `<!-- ${words} -->`],
      ["", `<template>${words}</template>`],
      ["", `<div hidden>${words}</div>`],
    ] as const) {
      expect(headingsOf(page(body, head), OWN), head + body).toEqual([])
      expect(headingsOf(page(body + words, head), OWN), head + body).toEqual(["its own"])
    }
  })

  it("say each one that is another, or twice, and never what it says", () => {
    const body = `<h1>${ESCAPED}</h1><h1>Secret</h1><h1>${ESCAPED}</h1>`
    expect(headingsOf(page(body), OWN)).toEqual(["its own", "another one", "its own"])
    // Its own is exact: a space or a part of it in another element is a difference.
    for (const other of [` ${ESCAPED}`, `${ESCAPED}<b></b>`, `<b>${ESCAPED}</b>`, ""]) {
      expect(headingsOf(page(`<h1>${other}</h1>`), OWN), other).toEqual(["another one"])
    }
  })
})

describe("page that is not found, by the titles of the interface", () => {
  const TITLES = ["Not here", "Não está aqui"]
  const TITLE = `<title>${TITLES.join(" · ")}</title>`
  const HEADINGS = TITLES.map((title) => `<section><h1>\n  ${title}\n</h1></section>`)
  const page = (head: string, body: string) =>
    `<html><head>${head}</head><body>${body}</body></html>`

  it("is told without the heading of any home, also when a home has the same words", () => {
    expect(isNotFoundPage(page(TITLE, HEADINGS.join("")), TITLES)).toBe(true)
    const [same = ""] = TITLES
    const missing = page(TITLE, TITLES.map((title) => `<h1>${title}</h1>`).join(""))
    expect(isNotFoundPage(missing, TITLES)).toBe(true)
    // Its first heading is then the one of the home too, and says nothing of which page it is.
    expect(headingsOf(missing, same)).toEqual(["its own", "another one"])
    const home = page(`<title>${same}</title>`, `<h1>${same}</h1>`)
    expect(headingsOf(home, same)).toEqual(["its own"])
    expect(isNotFoundPage(home, TITLES)).toBe(false)
  })

  it("is not another page, nor one with a part of it wrong", () => {
    const [first = "", second = ""] = HEADINGS
    for (const [name, html] of Object.entries({
      nothing: "",
      "only one language": page(TITLE, first),
      "the other order": page(TITLE, second + first),
      "a heading more": page(TITLE, `${first}${second}<h1>More</h1>`),
      "another heading": page(TITLE, `${first}<h1>More</h1>`),
      "a hidden heading": page(TITLE, first + second.replace("<section>", "<section hidden>")),
      "a heading in parts": page(TITLE, first + second.replace("aqui", "<b>aqui</b>")),
      "no title": page("", first + second),
      "the title of a home": page("<title>Home</title>", first + second),
      "two titles": page(TITLE + TITLE, first + second),
      "the title of one language": page("<title>Not here</title>", first + second),
    })) {
      expect(isNotFoundPage(html, TITLES), name).toBe(false)
    }
  })
})

describe("home without what is rightly in its places (CA-48)", () => {
  const { en } = inventedSeo("site")
  const texts = Object.values(en.home)

  it("has no text of its own, and every other byte", () => {
    const page = pageOf("site").replace(
      "}</script>",
      ',"image":"https://images.invalid/site.png","sameAs":"https://schema.org",' +
        '"extra":{"@context":"https://schema.org","@type":"Person","name":"Independent"}} </script>'
    )
    const rest = seoResidue(page, en, "home", SITE)
    for (const text of texts) expect(rest).not.toContain(text)
    // What is left is the page with nothing in the ten places, nor in what the WebSite and the canonical have to be.
    const empty = texts.reduce(
      (html, text) => html.replaceAll(` content="${text}"`, " ").replaceAll(text, ""),
      page
        .replace(
          '{"@context":"https://schema.org","@type":"WebSite","name":',
          '{"@context":"","@type":"","name":'
        )
        .replace(`"url":"${SITE}/"`, '"url":""')
        .replace(`href="${SITE}/"`, "")
    )
    expect(rest).toBe(empty)
  })

  it("has no address of its own in the head of each language, and every other byte", () => {
    const seo = inventedSeo("site")
    for (const site of [SITE, "http://127.0.0.1:4321"]) {
      for (const locale of ["en", "pt-BR"] as const) {
        const [english, portuguese] = [`${site}/`, `${site}/pt-br`]
        const own = locale === "en" ? english : portuguese
        const links = (written: (address: string) => string) =>
          [
            `<link rel="alternate" hreflang="en" ${written(english)}>`,
            `<link rel="alternate" hreflang="pt-BR" ${written(portuguese)} title="${own}">`,
            `<link ${written(english)} hreflang="x-default" rel="alternate">`,
            `<link rel="alternate" type="application/rss+xml" href="${own}">`,
          ].join("")
        const before = pageOf("site", locale).replaceAll(SITE, site)
        const page = (left: boolean) =>
          before.replace(
            "</head>",
            `${links((address) => (left ? "" : `href="${address}"`))}` +
              `<meta property="og:url" ${left ? "" : `content="${own}"`}></head>`
          )
        const plain = seoResidue(before, seo[locale], "home", site)
        const rest = seoResidue(page(false), seo[locale], "home", site)
        expect(plain).not.toContain(own)
        expect(rest).toBe(seoResidue(page(true), seo[locale], "home", site))
        // Only a home has these, and only from the origin that the build was given.
        expect(seoResidue(page(false), seo[locale], "about", site)).toContain(`content="${own}"`)
        const strange = seoResidue(page(false), seo[locale], "home", "https://untrusted.invalid")
        for (const address of [`canonical" href="${own}"`, `content="${own}"`, `"url":"${own}"`]) {
          expect(strange).toContain(address)
        }
      }
    }
  })

  it("leaves the three WebSite values searchable when the page does not prove the position", () => {
    const original = pageOf("site")
    const second = '<script type="application/ld+json">{"@type":["Thing","WebSite"]}</script>'
    for (const changed of [
      original.replaceAll(SITE, "https://untrusted.invalid"),
      original.replace('"inLanguage":"en"', '"inLanguage":"und"'),
      original.replace("</head>", `${second}</head>`),
    ]) {
      expect(changed).not.toBe(original)
      expect(seoResidue(changed, en, "home", SITE)).toContain(
        `{"@context":"https://schema.org","@type":"WebSite","name":"${en.home.title}"`
      )
    }
  })

  it("keeps every byte of the WebSite and of a data script beside it that cannot be read", () => {
    const original = pageOf("site")
    const [block = ""] = /<script[^>]*>.*?<\/script>/.exec(original) ?? []
    expect(block).toContain("WebSite")
    for (const json of [
      '{"@type":"Person","@type":"WebSite"}',
      '{"@type":"WebSite","@type":"Person"}',
      '{"@type":"Person","about":{"\\u0061":1,"a":2}}',
      '{"@type":"Person"',
    ]) {
      const second = `<script type="application/ld+json">${json}</script>`
      const rest = seoResidue(original.replace(block, block + second), en, "home", SITE)
      // The other nine places and the canonical are still proven, each by itself.
      const empty = texts.reduce(
        (html, text) => html.replaceAll(` content="${text}"`, " ").replaceAll(text, ""),
        original.replace(block, "@@").replace(`href="${SITE}/"`, "")
      )
      expect(rest, json).toBe(empty.replace("@@", block + second))
    }
  })

  it("loses a place that two names share only once, and nothing beside it", () => {
    const { description } = en.home
    const shared = pageOf("site")
      .replace(`<meta property="og:description" content="${description}">`, "")
      .replace('<meta name="description"', '<meta name="description" property="og:description"')
    const end = `property="og:description" content="${description}">`
    expect(shared).toContain(end)
    for (const beside of ["<!--a-->", `<!--${"another text ".repeat(9)}-->`]) {
      const rest = seoResidue(shared.replace(end, end + beside), en, "home", SITE)
      expect(rest).toContain(`property="og:description" >${beside}`)
      expect(rest).toBe(
        seoResidue(shared, en, "home", SITE).replace(
          '"og:description" >',
          `"og:description" >${beside}`
        )
      )
    }
  })

  it("loses each part once, in any order, and refuses the ones that only share a piece", () => {
    const part = (start: number, end: number, left = "") => ({
      at: [start, end] as const,
      left: (written: string) => left && `${left}${written.length}`,
    })
    expect(withoutParts("abcdef", [])).toBe("abcdef")
    expect(withoutParts("abcdef", [part(4, 5), part(1, 2), part(2, 3, "x")])).toBe("ax1df")
    expect(withoutParts("abcdef", [part(1, 3), part(4, 5), part(1, 3)])).toBe("adf")
    for (const parts of [
      [part(1, 3), part(2, 4)],
      [part(1, 5), part(2, 3)],
      [part(1, 3), part(1, 4)],
      [part(1, 4), part(3, 4)],
      [part(3, 1)],
    ]) {
      expect(() => withoutParts("abcdef", parts)).toThrow(/^the places of the SEO overlap$/)
      expect(() => withoutParts("abcdef", parts.toReversed())).toThrow(/overlap$/)
    }
  })
})

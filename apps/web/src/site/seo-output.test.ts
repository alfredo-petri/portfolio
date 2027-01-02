import { describe, expect, it } from "vitest"

import { SITE_ADDRESSES } from "../content/text-matches.ts"
import type { RouteId } from "../i18n/routes.ts"
import { plantedTexts, SPELLED, textsBesideNul } from "../test/planted.ts"
import { inventedSeo, seoFilesOf, withSpareBits } from "../test/seo.ts"
import { finalSeoCheck } from "./seo-final.ts"
import { type SeoDigests, seoDigestsOf, TEST_SEO_SENTINEL } from "./seo-origin.ts"
import { seoProblems as checkSeoProblems } from "./seo-output.ts"
import type { SeoTexts } from "./seo-texts.ts"

type Home = SeoTexts["home"]
const SITE = "https://example.invalid"
const LOOPBACK = "http://127.0.0.1:4321"
const canonicalOf = (locale: SeoTexts["locale"], site = SITE) =>
  `${site}${locale === "en" ? "/" : "/pt-br"}`
const seoProblems = (html: string, seo: SeoTexts, route: RouteId) =>
  checkSeoProblems(html, seo, route, SITE)

const PLACES = {
  heading: ["the heading in h1"],
  title: [
    ...["the title in title", "the title in og:site_name", "the title in og:title"],
    ...["the title in twitter:title", "the title in WebSite", "the title in the footer"],
  ],
  description: [
    ...["the description in description", "the description in og:description"],
    "the description in twitter:description",
  ],
} as const
const EVERY = Object.values(PLACES).flat()

/** A home as the build writes it, where each place may have a text of its own. */
const pageOf = (
  home: Home,
  {
    locale = "en",
    site = SITE,
    places = {},
  }: {
    locale?: SeoTexts["locale"]
    site?: string
    places?: Partial<Record<(typeof EVERY)[number], string>>
  } = {}
): string => {
  const at = (place: (typeof EVERY)[number]) => {
    const [, field = ""] = place.split(" ")
    return places[place] ?? home[field as keyof Home]
  }
  const canonical = canonicalOf(locale, site)
  return [
    `<head><title>${at("the title in title")}</title>`,
    `<meta name="description" content="${at("the description in description")}">`,
    `<meta property="og:site_name" content="${at("the title in og:site_name")}">`,
    `<meta property="og:title" content="${at("the title in og:title")}">`,
    `<meta property="og:description" content="${at("the description in og:description")}">`,
    `<meta name="twitter:title" content="${at("the title in twitter:title")}">`,
    `<meta name="twitter:description" content="${at("the description in twitter:description")}">`,
    `<link rel="canonical" href="${canonical}">`,
    `<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite",`,
    `"name":"${at("the title in WebSite")}","url":"${canonical}","inLanguage":"${locale}"}</script></head><body><main>`,
    `<h1 class="a">${at("the heading in h1")}</h1></main>`,
    `<footer class="b"><p class="c">${at("the title in the footer")}</p></footer></body>`,
  ].join("")
}

const { en, "pt-BR": portuguese } = inventedSeo("site")
const other = inventedSeo("test")

describe("SEO in the final Astro output (CA-48)", () => {
  const caption = "Shared interface caption"
  const texts = {
    en: { ...en, home: { ...en.home, title: caption } },
    "pt-BR": { ...portuguese, home: { ...portuguese.home, title: caption } },
  }
  const copy = seoFilesOf(other)
  const checkFor = (site: string) =>
    finalSeoCheck({
      site,
      texts,
      digests: [seoDigestsOf(seoFilesOf(texts)), seoDigestsOf(copy)],
      common: [caption],
      notFoundTitles: [caption, "Missing page in another language"],
    }).artifactProblems
  const check = checkFor(SITE)
  const home = { kind: "html", route: "home", locale: "en" } as const
  const checkHtml = (html: string) => check(Buffer.from(html), home)
  const phrase = en.home.heading

  it.each([SITE, LOOPBACK])("requires the exact Home WebSite identity for %s", (site) => {
    const final = checkFor(site)
    for (const locale of ["en", "pt-BR"] as const) {
      const canonical = canonicalOf(locale, site)
      const link = `<link rel="canonical" href="${canonical}">`
      const html = pageOf(texts[locale].home, { locale, site })
      const problems = (page: string) => final(Buffer.from(page), { ...home, locale })
      expect(problems(html)).toEqual([])
      expect(
        problems(html.replace("}</script>", ',"image":"https://images.invalid/site.png"}</script>'))
      ).toEqual([])
      for (const changed of [
        html.replace("https://schema.org", "https://PRIVATE-CONTEXT.invalid"),
        html.replace('"@type":"WebSite"', '"@type":"Person"'),
        html.replace(`"inLanguage":"${locale}"`, '"inLanguage":"und"'),
        html.replace(`,"inLanguage":"${locale}"`, ""),
        html.replace(`"url":"${canonical}"`, `"url":"${canonical}#wrong"`),
        html.replaceAll(canonical, canonicalOf(locale === "en" ? "pt-BR" : "en", site)),
        html.replaceAll(canonical, canonicalOf(locale, "https://PRIVATE-ORIGIN.invalid")),
        html.replaceAll(canonical, locale === "en" ? "/" : "/pt-br"),
        html.replace(link, link + link),
        html.replace(link, link.replace("href=", `href="${canonical}" href=`)),
        html.replace("<main>", `<main>${link}`),
        html.replace(link, ""),
      ]) {
        expect(changed).not.toBe(html)
        expect(problems(changed)).toEqual(["the title in WebSite"])
      }
    }
  })

  it("takes a WebSite in a list of types for a second one, wherever the other object is", () => {
    const html = pageOf(texts.en.home)
    const script = (json: string) => `<script type="application/ld+json">${json}</script>`
    const around = (json: string) => [
      html.replace("<head>", `<head>${script(json)}`),
      html.replace("</head>", `${script(json)}</head>`),
      html.replace("</main>", `${script(json)}</main>`),
      html.replace('"inLanguage":"en"', `"inLanguage":"en","about":${json}`),
      html.replace('"inLanguage":"en"', `"inLanguage":"en","about":[{"a":[${json}]}]`),
    ]
    for (const json of [
      '{"@type":"WebSite"}',
      '{"@type":["WebSite"]}',
      '{"@type":["WebSite","Organization"]}',
      '{"@type":["Organization","WebSite"]}',
      '{"@type":["Organization","WebSite","Thing"]}',
      '{"\\u0040type":["Organization","Web\\u0053ite"]}',
      '{"@graph":[{"@type":"Person"},{"@type":["Thing","WebSite"]}]}',
      '[{"@type":["WebSite"]}]',
    ]) {
      for (const changed of around(json)) {
        expect(changed).not.toBe(html)
        expect(checkHtml(changed), json).toEqual(["the title in WebSite"])
      }
    }
    for (const json of [
      '{"@type":["Organization","Person"]}',
      '{"@type":["WebSiteElement","website"]}',
      '{"@type":"Person","additionalType":["WebSite"],"name":"WebSite"}',
      '{"@graph":[{"@type":["Thing"],"types":["WebSite"]}]}',
      '["WebSite",{"@type":[]}]',
    ]) {
      for (const changed of around(json)) expect(checkHtml(changed), json).toEqual([])
    }
    // The one of the page has its type alone: a list is another way to say it, which the build does not write.
    for (const type of ['["WebSite"]', '["WebSite","Organization"]']) {
      const listed = html.replace('"@type":"WebSite"', `"@type":${type}`)
      expect(checkHtml(listed), type).toEqual(["the title in WebSite"])
    }
  })

  it("does not prove the WebSite beside a JSON-LD that cannot be read in a single way", () => {
    const html = pageOf(texts.en.home)
    const script = (json: string, type = "application/ld+json") =>
      `<script type="${type}">${json}</script>`
    const around = (markup: string) => [
      html.replace("<head>", `<head>${markup}`),
      html.replace("</head>", `${markup}</head>`),
      html.replace("</main>", `${markup}</main>`),
    ]
    const unreadable = [
      '{"@type":"Person","@type":"WebSite"}',
      '{"@type":"WebSite","@type":"Person"}',
      '{"@type":"Person","@type":["Thing","WebSite"]}',
      '{"@type":["Thing","WebSite"],"@type":"Person"}',
      '{"@type":"Person","\\u0040type":"Person"}',
      '{"@type":"Person","about":{"name":"a","n\\u0061me":"b"}}',
      '{"@graph":[{"@type":"Person","@type":"Person"}]}',
      '{"@type":"Person"',
      '{"@type":"Person",}',
      "{'@type':'Person'}",
      "Person",
      "",
    ]
    for (const json of unreadable) {
      for (const changed of around(script(json))) {
        expect(checkHtml(changed), json).toEqual(["the title in WebSite"])
      }
      // Another type of script says nothing of the page, and nobody reads the one of a template.
      for (const markup of [
        ...["application/json", "text/plain"].map((type) => script(json, type)),
        `<template>${script(json)}</template>`,
      ]) {
        for (const changed of around(markup)) expect(checkHtml(changed), json).toEqual([])
      }
    }
    for (const json of [
      '{"@context":"https://schema.org","@type":"Person","name":"a","about":{"name":"a"}}',
      '[{"@type":"Person"},{"@type":"Person"}]',
      '\n {"@type":"Organization"} \n',
      "null",
    ]) {
      for (const changed of around(script(json))) expect(checkHtml(changed), json).toEqual([])
    }
  })

  it("lets a heading be the context of the proven WebSite, and only there", () => {
    const context = "https://schema.org"
    const seo = { ...texts, en: { ...texts.en, home: { ...texts.en.home, heading: context } } }
    const { artifactProblems: final } = finalSeoCheck({
      site: SITE,
      texts: seo,
      digests: [],
      common: [caption],
      notFoundTitles: [],
    })
    const problems = (page: string) => final(Buffer.from(page), home)
    const html = pageOf(seo.en.home)
    expect(problems(html)).toEqual([])
    const own = `"@context":"${context}"`
    const escaped = '"\\u0040context":"https:\\/\\/schema.org"'
    expect(problems(html.replace(own, escaped))).toEqual([])
    // The context of the other language is the same one.
    const portugueseHome = pageOf(seo["pt-BR"].home, { locale: "pt-BR" })
    expect(final(Buffer.from(portugueseHome), { ...home, locale: "pt-BR" })).toEqual([])

    const language = '"inLanguage":"en"'
    const script = (json: string) => `<script type="application/ld+json">${json}</script>`
    for (const changed of [
      html.replace(language, `${language},"sameAs":"${context}"`),
      html.replace(language, `${language},"about":{${own}}`),
      html.replace(language, `${language},"about":[{${escaped}}]`),
      html.replace("</head>", `${script(`{${own},"@type":"Person"}`)}</head>`),
      html.replace("</main>", `<p>${context}</p></main>`),
      html.replace("</main>", `<a href="${context}">a</a></main>`),
      html.replace("</main>", `<!-- ${context} --></main>`),
    ]) {
      expect(changed).not.toBe(html)
      expect(problems(changed)).toEqual(["en SEO heading"])
    }
    // Without the whole identity, nothing of the object is in its place.
    for (const changed of [
      html.replace(language, '"inLanguage":"und"'),
      html.replace('"@type":"WebSite"', '"@type":["WebSite"]'),
      html.replace(`"name":"${caption}"`, '"name":"Another"'),
      html.replace("</head>", `${script('{"@type":["Thing","WebSite"]}')}</head>`),
      html.replaceAll(SITE, "https://untrusted.invalid"),
    ]) {
      expect(changed).not.toBe(html)
      expect(problems(changed)).toEqual(["the title in WebSite", "en SEO heading"])
    }
  })

  it.each([SITE, LOOPBACK])(
    "lets a heading be an address that the head of a Home needs in %s",
    (site) => {
      const [english, portuguesePage] = [canonicalOf("en", site), canonicalOf("pt-BR", site)]
      const links = [
        `<link rel="alternate" hreflang="en" href="${english}">`,
        `<link rel="alternate" hreflang="pt-BR" href="${portuguesePage}">`,
        `<link rel="alternate" hreflang="x-default" href="${english}">`,
      ] as const
      const withHeadings = (heading: string, translated = portuguese.home.heading) => {
        const seo = {
          en: { ...texts.en, home: { ...texts.en.home, heading } },
          "pt-BR": { ...texts["pt-BR"], home: { ...texts["pt-BR"].home, heading: translated } },
        }
        const final = finalSeoCheck({
          site,
          texts: seo,
          digests: [],
          common: [caption],
          notFoundTitles: [],
        }).artifactProblems
        const pageIn = (locale: "en" | "pt-BR") => {
          const url = `<meta property="og:url" content="${canonicalOf(locale, site)}">`
          return pageOf(seo[locale].home, { locale, site }).replace(
            "</head>",
            `${links.join("")}${url}</head>`
          )
        }
        const problems = (html: string, locale: "en" | "pt-BR" = "en") =>
          final(Buffer.from(html), { ...home, locale })
        return { final, pageIn, problems }
      }
      for (const [heading, translated] of [
        [english],
        [phrase, portuguesePage],
        [english, portuguesePage],
        [portuguesePage, english],
      ] as const) {
        const { pageIn, problems } = withHeadings(heading, translated)
        for (const locale of ["en", "pt-BR"] as const)
          expect(problems(pageIn(locale), locale)).toEqual([])
      }

      const { final, pageIn, problems } = withHeadings(english)
      const html = pageIn("en")
      const [own, , fallback] = links
      const url = `<meta property="og:url" content="${english}">`
      const canonical = `<link rel="canonical" href="${english}">`
      expect(
        problems(html.replaceAll(`href="${english}"`, `HREF='${english.replace(":", "&#58;")}'`))
      ).toEqual([])
      const inBody = (markup: string) =>
        html.replace(markup, "").replace("<main>", `<main>${markup}`)
      const script = (json: string) => `<script type="application/ld+json">${json}</script></head>`
      for (const changed of [
        // Twice, in the body, or with an attribute that a reader could take in two ways.
        ...[own, fallback, url].flatMap((markup) => [
          html.replace(markup, markup + markup),
          inBody(markup),
          html.replace(markup, markup.replace(/(href|content)=/, '$1="" $1=')),
          html.replace(markup, markup.replace(/ (href|content)=("[^"]*")/, " $1=$2 $1=$2")),
        ]),
        html.replace(own, own + own.replace('"en"', '"EN"')),
        html.replace(own, own.replace('"en"', '"fr"')),
        html.replace(own, own.replace('"alternate"', '"alternate stylesheet"')),
        html.replace(url, url.replace("property=", "name=")),
        html.replace(url, url.replace("property=", 'name="og:url" property=')),
        html.replace(url, url.replace("og:url", "og:image")),
        // The right address in the place of another one.
        html.replace(links[1], links[1].replace(portuguesePage, english)),
        // Beside the right places.
        html.replace(own, own.replace(">", ` title="${english}">`)),
        html.replace("</main>", `<p>${english}</p></main>`),
        html.replace("</main>", `<a href="${english}">a</a></main>`),
        html.replace("</main>", `<!-- ${english} --></main>`),
        html.replace('"inLanguage":"en"', `"inLanguage":"en","sameAs":"${english}"`),
        html.replace('"inLanguage":"en"', `"inLanguage":"en","about":{"url":"${english}"}`),
        html.replace("</head>", script(`{"@type":"Person","url":"${english}"}`)),
      ]) {
        expect(changed).not.toBe(html)
        expect(problems(changed), changed).toEqual(["en SEO heading"])
      }
      for (const changed of [
        html.replace(canonical, canonical + canonical),
        inBody(canonical),
        html.replace(canonical, canonical.replace("href=", `href="${english}" href=`)),
        html.replace(`"name":"${caption}"`, '"name":"Another"'),
        html.replace('"inLanguage":"en"', '"inLanguage":"und"'),
        html.replace("</head>", script('{"@type":["Thing","WebSite"]}')),
      ]) {
        expect(changed).not.toBe(html)
        expect(problems(changed)).toEqual(["the title in WebSite", "en SEO heading"])
      }
      const translated = pageIn("pt-BR")
      expect(problems(translated.replace(fallback, fallback + fallback), "pt-BR")).toEqual([
        "en SEO heading",
      ])

      // Another origin has no right place, and neither has another page or file.
      const strange = withHeadings("https://other.invalid/")
      const foreign = strange
        .pageIn("en")
        .replace(own, own.replace(english, "https://other.invalid/"))
      expect(strange.problems(foreign)).toEqual(["en SEO heading"])
      for (const artifact of [
        { kind: "html", notFound: true },
        { kind: "html", locale: "en", route: "about" },
        { kind: "html" },
      ] as const) {
        expect(final(Buffer.from(html), artifact)).toContain("en SEO heading")
      }
      expect(final(Buffer.from(`const a = "${english}"`), { kind: "file" })).toEqual([
        "en SEO heading",
      ])
    }
  )

  // Written by hand, as @astrojs/sitemap and the route of robots.txt write them.
  const discoveryOf = (site: string, addresses: readonly (readonly string[])[]) => {
    const schemas = "http://www.google.com/schemas"
    const urls = addresses.flatMap((versions) => {
      const links = versions.map(
        (address, index) =>
          `<xhtml:link rel="alternate" hreflang="${index === 0 ? "en" : "pt-BR"}" href="${address}"/>`
      )
      return versions.map((address) => ({
        address,
        entry: `<url><loc>${address}</loc>${links.length > 1 ? links.join("") : ""}</url>`,
      }))
    })
    // The plugin orders every address, and not each page.
    const entries = urls.toSorted((one, two) => (one.address < two.address ? -1 : 1))
    const header = '<?xml version="1.0" encoding="UTF-8"?>'
    return {
      "sitemap-0.xml":
        `${header}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"` +
        ` xmlns:news="${schemas}/sitemap-news/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml"` +
        ` xmlns:image="${schemas}/sitemap-image/1.1" xmlns:video="${schemas}/sitemap-video/1.1">` +
        `${entries.map(({ entry }) => entry).join("")}</urlset>`,
      "sitemap-index.xml":
        `${header}<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
        `<sitemap><loc>${site}/sitemap-0.xml</loc></sitemap></sitemapindex>`,
      "robots.txt": `User-agent: *\nAllow: /\n\nSitemap: ${site}/sitemap-index.xml\n`,
    } as const
  }
  const HOMES = { home: { en: "/", "pt-BR": "/pt-br" } }
  const NO_PAGES = { about: {}, experience: {}, projects: {}, blog: {}, contact: {} }

  it.each([SITE, LOOPBACK])(
    "lets a heading be an address of the files of discovery in %s",
    (site) => {
      const [english, portuguesePage] = [canonicalOf("en", site), canonicalOf("pt-BR", site)]
      const checkOf = (heading: string, translated: string, digests: readonly SeoDigests[] = []) =>
        finalSeoCheck({
          site,
          texts: {
            en: { ...texts.en, home: { ...texts.en.home, heading } },
            "pt-BR": { ...texts["pt-BR"], home: { ...texts["pt-BR"].home, heading: translated } },
          },
          digests,
          common: [caption],
          notFoundTitles: [],
        }).artifactProblems
      const only = { ...NO_PAGES, ...HOMES }
      const more = {
        ...only,
        about: { en: "/about", "pt-BR": "/pt-br/sobre" },
        contact: { en: "/contact" },
      }
      const homes = [english, portuguesePage]
      const files = [
        [only, discoveryOf(site, [homes])],
        [
          more,
          discoveryOf(site, [homes, [`${site}/about`, `${site}/pt-br/sobre`], [`${site}/contact`]]),
        ],
      ] as const
      const names = ["sitemap-0.xml", "sitemap-index.xml", "robots.txt"] as const
      for (const [pages, written] of files) {
        for (const [heading, translated] of [
          [english, portuguese.home.heading],
          [phrase, portuguesePage],
          [english, portuguesePage],
          [`${site}/sitemap-0.xml`, `${site}/sitemap-index.xml`],
        ] as const) {
          const final = checkOf(heading, translated)
          for (const discovery of names) {
            const bytes = Buffer.from(written[discovery])
            expect(final(bytes, { kind: "file", discovery, pages }), discovery).toEqual([])
          }
        }
        // Any other byte, and the file is one like the others.
        const final = checkOf(english, portuguesePage)
        const xml = written["sitemap-0.xml"]
        const both = ["en SEO heading", "pt-BR SEO heading"]
        const artifact = { kind: "file", discovery: "sitemap-0.xml", pages } as const
        const [entry = ""] = /<url>.*?<\/url>/.exec(xml) ?? []
        for (const changed of [
          `${xml}\n`,
          `\uFEFF${xml}`,
          xml.replace("</urlset>", `<!-- ${english} --></urlset>`),
          xml.replace(entry, entry + entry),
          xml.replace(entry, "") + entry,
          xml.replaceAll('hreflang="en"', 'hreflang="x-default"'),
          xml.replace('encoding="UTF-8"', "encoding='UTF-8'"),
        ]) {
          expect(changed).not.toBe(xml)
          expect(final(Buffer.from(changed), artifact), changed).toEqual(both)
        }
        // The name of a file proves nothing, and neither does another list of pages.
        const strange = { ...pages, blog: { en: "/blog" } }
        expect(final(Buffer.from(xml), { ...artifact, pages: strange })).toEqual(both)
        expect(final(Buffer.from(xml), { ...artifact, discovery: "robots.txt" })).toEqual(both)
        expect(final(Buffer.from(xml), { kind: "file" })).toEqual(both)
        const other = discoveryOf("https://other.invalid", [["https://other.invalid/"]])[
          "sitemap-0.xml"
        ]
        expect(checkOf("https://other.invalid/", phrase)(Buffer.from(other), artifact)).toEqual([
          "en SEO heading",
        ])
        // What is independent of the addresses is still searched, also as a whole file.
        const noted = xml.replace("</urlset>", `<!-- ${phrase} --></urlset>`)
        expect(checkOf(phrase, portuguesePage)(Buffer.from(noted), artifact)).toEqual(both)
        const digests = [seoDigestsOf({ en: xml, "pt-BR": "{}" })]
        expect(checkOf(english, portuguesePage, digests)(Buffer.from(xml), artifact)).toEqual([
          "a complete SEO input",
        ])
      }
      // Without the rule of a build that is indexed, there is no address to prove.
      const closed = Buffer.from("User-agent: *\nDisallow: /\n")
      const robots = { kind: "file", discovery: "robots.txt", pages: only } as const
      expect(checkOf(english, portuguesePage)(closed, robots)).toEqual([])
      const extra = `${files[0][1]["robots.txt"]}# ${english} "${english}"\n`
      expect(checkOf(english, phrase)(Buffer.from(extra), robots)).toEqual(["en SEO heading"])
    }
  )

  it("finds a loose copy of a home address, although longer addresses may have it", () => {
    const site = "https://alfredopetri.dev.br"
    const [english, portuguesePage] = [canonicalOf("en", site), canonicalOf("pt-BR", site)]
    const [, repository] = SITE_ADDRESSES
    expect(SITE_ADDRESSES).toContain(portuguesePage)
    // As the configuration lists them: the interface, the content and then the addresses of the structure.
    const checkWith = (said: readonly string[], heading = english) =>
      finalSeoCheck({
        site,
        texts: {
          en: { ...texts.en, home: { ...texts.en.home, heading } },
          "pt-BR": { ...texts["pt-BR"], home: { ...texts["pt-BR"].home, heading: portuguesePage } },
        },
        digests: [],
        common: ["Skip to content", caption, ...said, ...SITE_ADDRESSES],
        notFoundTitles: [],
      }).artifactProblems
    const final = checkWith([])
    const inFile = (text: string, check = final) => check(Buffer.from(text), { kind: "file" })
    const [en, pt] = ["en SEO heading", "pt-BR SEO heading"]
    for (const [text, found] of [
      [`const a = "${english}"`, [en]],
      [`const a = "${portuguesePage}"`, [pt]],
      [portuguesePage, [pt]],
      [`const a = ["${portuguesePage}", '${english}']`, [en, pt]],
      [`const a = { heading: "${portuguesePage}" }`, [pt]],
      [`const a = { heading: "${english}" }`, [en]],
      // A part of a longer address, which the site may have.
      [`const a = "${portuguesePage}/sobre"`, []],
      [`const a = "${english}about"`, []],
      [`const a = "${caption}"; const b = "${repository}"`, []],
    ] as const) {
      expect(inFile(text), text).toEqual(found)
    }
    // What the interface or the content says too is still common, and so is an address that is of no home.
    expect(inFile(`const a = "${portuguesePage}"`, checkWith([portuguesePage]))).toEqual([])
    expect(inFile(`const a = "${english}"`, checkWith([english]))).toEqual([])
    expect(inFile(`const a = "${repository}"`, checkWith([], repository))).toEqual([])

    for (const [locale, heading] of [
      ["en", english],
      ["pt-BR", portuguesePage],
    ] as const) {
      const html = pageOf({ ...texts[locale].home, heading }, { locale, site }).replace(
        "</head>",
        [
          `<link rel="alternate" hreflang="en" href="${english}">`,
          `<link rel="alternate" hreflang="pt-BR" href="${portuguesePage}">`,
          `<link rel="alternate" hreflang="x-default" href="${english}">`,
          `<meta property="og:url" content="${heading}"></head>`,
        ].join("")
      )
      const problems = (page: string) => final(Buffer.from(page), { ...home, locale })
      expect(problems(html)).toEqual([])
      for (const copied of [
        `<p>${portuguesePage}</p>`,
        `<a href="${portuguesePage}">a</a>`,
        `<script>const a = "${portuguesePage}"</script>`,
      ]) {
        expect(problems(html.replace("</main>", `${copied}</main>`)), copied).toEqual([pt])
      }
      expect(
        problems(html.replace("</main>", `<a href="${portuguesePage}/sobre">a</a></main>`))
      ).toEqual([])
    }
    const pages = { ...NO_PAGES, ...HOMES }
    const written = discoveryOf(site, [[english, portuguesePage]])
    for (const discovery of ["sitemap-0.xml", "sitemap-index.xml", "robots.txt"] as const) {
      const bytes = Buffer.from(written[discovery])
      expect(final(bytes, { kind: "file", discovery, pages }), discovery).toEqual([])
    }
    expect(inFile(written["sitemap-0.xml"])).toEqual([en, pt])
  })

  it.each(["https://alfredopetri.dev.br", LOOPBACK])(
    "finds a home address that is the whole value of a Sitemap line in %s",
    (site) => {
      const addresses = { en: canonicalOf("en", site), "pt-BR": canonicalOf("pt-BR", site) }
      const checkOf = (heading: string, translated: string) =>
        finalSeoCheck({
          site,
          texts: {
            en: { ...texts.en, home: { ...texts.en.home, heading } },
            "pt-BR": { ...texts["pt-BR"], home: { ...texts["pt-BR"].home, heading: translated } },
          },
          digests: [],
          common: [caption, ...SITE_ADDRESSES],
          notFoundTitles: [],
        }).artifactProblems
      const final = checkOf(addresses.en, addresses["pt-BR"])
      const pages = { ...NO_PAGES, ...HOMES }
      const robots = { kind: "file", discovery: "robots.txt", pages } as const
      const exact = discoveryOf(site, [[addresses.en, addresses["pt-BR"]]])["robots.txt"]
      for (const locale of ["en", "pt-BR"] as const) {
        const address = addresses[locale]
        const found = [`${locale} SEO heading`]
        for (const text of [
          `Sitemap: ${address}`,
          exact.replace(`${site}/sitemap-index.xml`, address),
          `User-agent: *\r\nAllow: /\r\n\r\nSitemap: ${address}\r\n`,
          `Allow: /\rSitemap: ${address}\rAllow: /a`,
          `Allow: /\n \t sitemap \t:\t ${address} \t\nAllow: /a`,
          `Allow: /\nSITEMAP:${address}\n`,
          `Allow: /\nSitemap:${" ".repeat(300)}${address}${" ".repeat(300)}\nAllow: /a`,
          `\uFEFFSitemap: ${address}\nAllow: /`,
          `Sitemap: ${address} # a note\nAllow: /`,
          `Sitemap: ${address}# a note\nAllow: /`,
          `Sitemap: ${site}/other.xml\nSitemap: ${address}\nSitemap: ${site}/another.xml\n`,
          `Allow: /\0Sitemap: ${address}\0Allow: /`,
          `${exact}Sitemap: ${address}\n`,
        ]) {
          for (const artifact of [robots, { kind: "file" } as const]) {
            expect(final(Buffer.from(text), artifact), text).toEqual(found)
          }
        }
        for (const text of [
          `Sitemap: ${site}/sitemap.xml`,
          `Sitemap: ${site}/pt-br/sobre`,
          `Sitemap: ${address}?a=1`,
          `Sitemap: ${address} b`,
          `Sitemap: see ${address}`,
          `Sitemap:\n${address}\nAllow: /`,
          `# Sitemap: ${address}`,
          `Not-Sitemap: ${address}`,
          `Allow: ${address}`,
          `Host: ${address}`,
          `Site\0map: ${address}\nAllow: /`,
        ]) {
          expect(final(Buffer.from(text), robots), text).toEqual([])
        }
      }
      // The rest of the file is still searched, also with the line that is wrong.
      const noted = `${exact}Sitemap: ${addresses.en}\n# ${portuguese.home.heading}\n`
      expect(checkOf(addresses.en, portuguese.home.heading)(Buffer.from(noted), robots)).toEqual([
        "en SEO heading",
        "pt-BR SEO heading",
      ])
      // Only the exact bytes, in their own place and of this origin, take the address out.
      expect(final(Buffer.from(exact), robots)).toEqual([])
      const index = checkOf(`${site}/sitemap-index.xml`, addresses["pt-BR"])
      expect(index(Buffer.from(exact), robots)).toEqual([])
      expect(index(Buffer.from(`${exact}\n`), robots)).toEqual(["en SEO heading"])
      expect(index(Buffer.from(exact), { kind: "file" })).toEqual(["en SEO heading"])
      const unknown = { ...robots, pages: { ...pages, blog: { en: "/blog" } } }
      const line = `Sitemap: ${addresses.en}\n`
      expect(final(Buffer.from(line), unknown)).toEqual(["en SEO heading"])
      const foreign = discoveryOf("https://other.invalid", [["https://other.invalid/"]])[
        "robots.txt"
      ]
      const ofOther = checkOf("https://other.invalid/sitemap-index.xml", addresses["pt-BR"])
      expect(ofOther(Buffer.from(foreign), robots)).toEqual(["en SEO heading"])
    }
  )

  it.each(["https://alfredopetri.dev.br", LOOPBACK])(
    "ends a Sitemap line before it reads the address that is in it, in %s",
    (site) => {
      const addresses = { en: canonicalOf("en", site), "pt-BR": canonicalOf("pt-BR", site) }
      const checkOf = (heading: string, translated: string) =>
        finalSeoCheck({
          site,
          texts: {
            en: { ...texts.en, home: { ...texts.en.home, heading } },
            "pt-BR": { ...texts["pt-BR"], home: { ...texts["pt-BR"].home, heading: translated } },
          },
          digests: [],
          common: [caption, ...SITE_ADDRESSES],
          notFoundTitles: [],
        }).artifactProblems
      const final = checkOf(addresses.en, addresses["pt-BR"])
      const inFile = (text: string) => final(Buffer.from(text), { kind: "file" })
      const inPage = (html: string) => final(Buffer.from(html), { kind: "html" })
      for (const locale of ["en", "pt-BR"] as const) {
        const address = addresses[locale]
        const found = [`${locale} SEO heading`]
        const longer = `Sitemap: ${address}%23index.xml`
        for (const end of [
          ...["%23index.xml", "%23", "%2523", "%20", "%20a", "%09", "%0A", "%0D", "%0D%0AAllow: /"],
          ...["%00", "+", "+a", "&#35;a", "&#32;", "\\x23a", "\\n", "\\"],
        ]) {
          expect(inFile(`Allow: /\nSitemap: ${address}${end}\nAllow: /a`), end).toEqual([])
          expect(inFile(`Sitemap: ${address}${end} # a note`), end).toEqual([])
          expect(inFile(`${longer}\nSitemap: ${address}${end}\nSitemap: ${address}`), end).toEqual(
            found
          )
        }
        for (const written of [
          address,
          encodeURIComponent(address),
          address.replace("h", "%68"),
          address.replaceAll("/", "%2f"),
        ]) {
          for (const text of [
            `Sitemap: ${written}`,
            `Sitemap:\t ${written} \t# a note\r\n${longer}`,
            `${longer}\r\nSitemap: ${written}#\r\n${longer}`,
            `${longer}\rSitemap: ${written}`,
            `${longer}\0Sitemap: ${written}\0${longer}`,
          ]) {
            expect(inFile(text), text).toEqual(found)
          }
        }
        for (const text of [
          // An escape writes no line of the file, and no field.
          `const a = "Allow: /\\nSitemap: ${address}\\n"`,
          `Allow: /%0ASitemap: ${address}`,
          `Sitemap%3A ${address}`,
          `%53itemap: ${address}`,
          `# a note%0ASitemap: ${address}`,
        ]) {
          expect(inFile(text), text).toEqual([])
        }
        // What a page shows and what a data URL has are texts with lines of their own.
        expect(inPage(`<pre>Allow: /\nSitemap: ${address}</pre>`)).toEqual(found)
        expect(inPage(`<pre>Sitemap&#58; ${address}</pre>`)).toEqual(found)
        expect(inPage(`<pre>Sitemap: ${address}&#37;23a</pre>`)).toEqual([])
        expect(inFile(`f("data:text/plain,Sitemap%3A%20${address}%0A")`)).toEqual(found)
        expect(inFile(`f("data:text/plain,Sitemap%3A%20${address}%2523a")`)).toEqual([])
      }
      // Two fields may have the same address, and the rest of the file has nothing to do with the line.
      const same = checkOf(addresses.en, addresses.en)
      expect(same(Buffer.from(`Sitemap: ${addresses.en}`), { kind: "file" })).toEqual([
        "en SEO heading",
        "pt-BR SEO heading",
      ])
      const words = portuguese.home.heading
      const beside = checkOf(addresses.en, words)
      for (const text of [
        `Sitemap: ${addresses.en}%23a\n# ${words}`,
        `Sitemap: ${addresses.en}%23a # ${encodeURIComponent(words)}`,
      ]) {
        expect(beside(Buffer.from(text), { kind: "file" }), text).toEqual(["pt-BR SEO heading"])
      }
    }
  )

  it("accepts both structural and interface collisions but finds the same field in inline JS", () => {
    const html = pageOf(texts.en.home).replace("<main>", `<main><span>${caption}</span>`)
    expect(checkHtml(html)).toEqual([])
    expect(checkHtml(`${html}<script>const leaked = {title:"${caption}"}</script>`)).toEqual([
      "en SEO title",
      "pt-BR SEO title",
    ])
  })

  it("refuses SEO metas in the body or with the same meaning in both attributes", () => {
    const html = pageOf(texts.en.home)
    const meta = `<meta property="og:title" content="${caption}">`
    const place = "the title in og:title"
    const body = (markup: string) => html.replace("<main>", `<main>${markup}`)
    expect(checkHtml(body(`<p>${caption}</p><svg><title>${caption}</title></svg>`))).toEqual([])
    expect(checkHtml(body(meta))).toEqual([place])
    expect(checkHtml(body(meta.replace("property=", "name=")))).toEqual([place])
    expect(
      checkHtml(html.replace(meta, meta.replace("property=", 'name="og:title" property=')))
    ).toEqual([place])
  })

  it("finds text split by inline markup without joining independent regions or scripts", () => {
    const html = pageOf(texts.en.home)
    const [first = "", ...words] = phrase.split(" ")
    const tail = words.join(" ")
    const body = (markup: string) => html.replace("</main>", `${markup}</main>`)
    expect(checkHtml(body(`<p>${first} <span><em>${tail}</em></span></p>`))).toEqual([
      "en SEO heading",
    ])
    expect(checkHtml(body(`<p>${first} </p><p>${tail}</p>`))).toEqual([])
    for (const tag of ["script", "style"]) {
      expect(checkHtml(body(`<p>${first} <${tag}>${tail}</${tag}></p>`))).toEqual([])
    }
  })

  it("exempts WebSite only in the proven Home JSON-LD field", () => {
    const seo = {
      ...texts,
      en: { ...texts.en, home: { ...texts.en.home, description: "WebSite" } },
    }
    const { artifactProblems: final } = finalSeoCheck({
      site: SITE,
      texts: seo,
      digests: [],
      common: [caption],
      notFoundTitles: [],
    })
    const canonical = canonicalOf("en")
    const html = pageOf(seo.en.home)
    const problems = (page: string) => final(Buffer.from(page), home)
    expect(problems(html)).toEqual([])
    expect(problems(html.replace('"@type":"WebSite"', '"\\u0040type":"Web\\u0053ite"'))).toEqual([])
    for (const changed of [
      html.replace('"inLanguage":"en"', '"inLanguage":"en","slogan":"WebSite"'),
      html.replace('"inLanguage":"en"', '"inLanguage":"en","extra":{"@type":"WebSite"}'),
      `${html}<script type="application/json">{"@type":"WebSite"}</script>`,
      html.replace('"inLanguage":"en"', '"inLanguage":"pt-BR"'),
      html.replace(`"url":"${canonical}"`, '"url":"https://example.invalid/other"'),
      html.replace(`<link rel="canonical" href="${canonical}">`, ""),
    ]) {
      expect(problems(changed)).toContain("en SEO description")
    }
    const [block = ""] = html.match(/<script[^>]*>.*?<\/script>/) ?? []
    expect(block).not.toBe("")
    expect(problems(html.replace(block, "") + block)).toContain("en SEO description")
  })

  it("scans interpreted attributes and the rest of the WebSite data block", () => {
    const html = pageOf(texts.en.home)
    const attribute = `<div data-probe="Invented&#32;site&#32;heading&#32;in&#32;en"></div>`
    expect(checkHtml(`${html}${attribute}`)).toContain("en SEO heading")
    expect(
      checkHtml(html.replace('"inLanguage":"en"', `"inLanguage":"en","title":"${caption}"`))
    ).toContain("en SEO title")
    const duplicate = html.replace(
      'meta name="description"',
      `meta name="description" content="${phrase}"`
    )
    expect(checkHtml(duplicate)).toContain("en SEO heading")
  })

  it("preserves the 404 interface but checks its scripts and extra files", () => {
    const notFound = { kind: "html", notFound: true } as const
    const html = `<title>${caption} · Missing page in another language</title><h1>${caption}</h1><h1>Missing page in another language</h1>`
    expect(check(Buffer.from(html), notFound)).toEqual([])
    expect(check(Buffer.from(`${html}<script>"${phrase}"</script>`), notFound)).toContain(
      "en SEO heading"
    )
    for (const source of [`const x = "${phrase}"`, `a:after{content:"${phrase}"}`]) {
      expect(check(Buffer.from(source), { kind: "file" })).toContain("en SEO heading")
    }
  })

  it("checks exact input bytes, percent and Base64 data URLs, and nested map sources", () => {
    const sources = [
      copy.en,
      `data:application/json,${encodeURIComponent(copy.en)}`,
      `data:application/octet-stream;base64,${Buffer.from(copy.en).toString("base64")}`,
    ]
    for (const source of sources) {
      expect(check(Buffer.from(source), { kind: "file" })).toContain("a complete SEO input")
    }
    const map = JSON.stringify({ version: 3, sections: [{ map: { sourcesContent: [phrase] } }] })
    expect(check(Buffer.from(map), { kind: "map" })).toContain("en SEO heading")
    const url = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString("base64")}`
    expect(check(Buffer.from(url), { kind: "file" })).toContain("en SEO heading")
  })

  it("checks each metadata text of external and inline maps without their sources", () => {
    const map = { version: 3, sources: [null, "ordinary.ts"], names: [], mappings: "" }
    const surfaces = (value: object) => {
      const json = JSON.stringify(value)
      const url = `data:application/json;base64,${Buffer.from(json).toString("base64")}`
      const script = `const a = 1\n//# sourceMappingURL=${url}`
      return [
        check(Buffer.from(json), { kind: "map" }),
        check(Buffer.from(script), { kind: "file" }),
        checkHtml(`${pageOf(texts.en.home)}<script>${script}</script>`),
      ]
    }
    const escaped = String.raw`\u0049${phrase.slice(1)}`
    for (const text of [phrase, escaped, encodeURIComponent(phrase)]) {
      for (const leaking of [
        { ...map, sources: [text] },
        { ...map, sourceRoot: text },
        { ...map, file: text },
        { ...map, names: [null, text] },
        { version: 3, sections: [{ url: text }] },
        { version: 3, sections: [{ map: { ...map, names: [text] } }] },
      ]) {
        for (const problems of surfaces(leaking)) expect(problems).toEqual(["en SEO heading"])
      }
    }
    const [start, end] = [phrase.slice(0, 14), phrase.slice(14)]
    const apart = {
      ...map,
      file: start,
      sourceRoot: end,
      sources: [start, end],
      names: [start, end],
    }
    for (const problems of surfaces(apart)) expect(problems).toEqual([])
    // The refusal of the budget does not hide what the bytes say.
    const wide = { ...map, names: [phrase, ...Array<null>(8192).fill(null)] }
    expect(check(Buffer.from(JSON.stringify(wide)), { kind: "map" })).toEqual([
      "en SEO heading",
      "Source maps could not be safely checked",
    ])
  })

  it("checks folded data URLs in interpreted HTML and in server scripts", () => {
    const split = (text: string, whitespace: string) =>
      Buffer.from(text)
        .toString("base64")
        .match(/.{1,4}/g)
        ?.join(whitespace)
    const html = pageOf(texts.en.home)
    const data = (payload?: string) => `data:application/json;base64,${payload}`
    const edited = `${html}<div data-probe="${data(split(copy.en, "&#32;"))}"></div>`
    expect(checkHtml(edited)).toContain("a complete SEO input")
    const script = `const data = "${data(split(JSON.stringify({ heading: phrase }), "%20%09%0A%0C%0D"))}"`
    expect(check(Buffer.from(script), { kind: "file" })).toContain("en SEO heading")
    expect(
      check(Buffer.from(`"${data(split('{"title":"Ordinary"}', " "))}"`), { kind: "file" })
    ).toEqual([])
  })

  it("checks protected bytes and the mark when the last Base64 sign has spare bits", () => {
    const url = (text: string) =>
      `data:text/plain;base64,${withSpareBits(Buffer.from(text).toString("base64"))}`
    const html = pageOf(texts.en.home)
    const surfaces = (address: string) => [
      checkHtml(`${html}<a href="${address}#preview">Ordinary download</a>`),
      check(Buffer.from(`const data = "${address}"`), { kind: "file" }),
      check(Buffer.from(JSON.stringify({ sourcesContent: [`"${address}"`] })), { kind: "map" }),
    ]
    for (const problems of surfaces(url(copy.en))) {
      expect(problems).toContain("a complete SEO input")
    }
    // The last group of each one has a different number of bytes.
    for (const mark of [`${TEST_SEO_SENTINEL}en-title`, `${TEST_SEO_SENTINEL}en-name`]) {
      for (const problems of surfaces(url(mark))) {
        expect(problems).toEqual(["the mark of the test SEO"])
      }
      for (const problems of surfaces(`${url(mark)}=`)) expect(problems).toEqual([])
    }
  })

  it("reads the data URLs of scripts, pages and map sources before and after their escapes", () => {
    const html = pageOf(texts.en.home)
    const payload = Buffer.from(copy.en).toString("base64")
    const complete = "a complete SEO input"
    for (const written of [
      `data:application/json;base64,${payload}#preview`,
      `data:application/json;base64,${payload}\\x23preview`,
      `data:application/json;base64,${payload}\\u0023preview`,
      `d\\x61ta:application\\/json;base64,${payload.replace("=", "\\x3d")}`,
    ]) {
      const code = `const data = "${written}"`
      const map = JSON.stringify({ sourcesContent: [code] })
      expect(check(Buffer.from(code), { kind: "file" }), written).toContain(complete)
      expect(check(Buffer.from(map), { kind: "map" }), written).toContain(complete)
      expect(checkHtml(`${html}<script>${code}</script>`), written).toContain(complete)
    }
    const link = (end: string) =>
      `${html}<a href="data&colon;application/json;base64,${payload}${end}">a</a>`
    for (const end of ["", "#preview", "&num;preview"]) {
      expect(checkHtml(link(end)), end).toContain(complete)
    }
    for (const end of ["%23preview", "%29", "&percnt;23preview"]) {
      expect(checkHtml(link(end)), end).toEqual([])
      const code = `const data = "data:application/json;base64,${payload}${end}"`
      expect(check(Buffer.from(code), { kind: "file" }), end).toEqual([])
    }

    // The two readings of one place are one URL of the budget.
    const many = (length: number) =>
      Array.from({ length }, (_, index) => `"data:text/plain;base64,YQ==\\x23${index}"`).join()
    expect(check(Buffer.from(many(8192)), { kind: "file" })).toEqual([])
    expect(check(Buffer.from(many(8193)), { kind: "file" })).toEqual([
      "Data URLs could not be safely checked",
    ])
  })

  // It also reaches the real ceiling, with tens of pages.
  it(
    "reads the url() of styles in files, pages and map sources with the escapes of CSS",
    { timeout: 30_000 },
    () => {
      const html = pageOf(texts.en.home)
      const payload = Buffer.from(copy.en).toString("base64")
      const surfaces = (css: string) => [
        check(Buffer.from(css), { kind: "file" }),
        check(Buffer.from(`const css = ${JSON.stringify(css)}`), { kind: "file" }),
        check(Buffer.from(JSON.stringify({ sourcesContent: [css] })), { kind: "map" }),
        checkHtml(`${html}<style>${css}</style>`),
        checkHtml(`${html}<p style="${css.slice(2, -1).replace("data:", "data&colon;")}"></p>`),
      ]
      for (const value of [
        `data:application/json;base64,${payload}\\23 preview`,
        `'data:application/json;base64,${payload}\\000023preview'`,
        `\\64 ata:application/json;base64,${payload.replace("=", "\\3d ")}`,
      ]) {
        for (const problems of surfaces(`a{background:url(${value})}`)) {
          expect(problems, value).toContain("a complete SEO input")
        }
      }
      for (const end of ["%23preview", "\\25 23preview", "%29", "\\29 "]) {
        const css = `a{background:url(data:application/json;base64,${payload}${end})}`
        for (const problems of surfaces(css)) expect(problems, end).toEqual([])
      }

      // A page and its bytes share the count, also when CSS and HTML escape the same URL.
      for (const write of [
        (index: number) => `<a href="data&colon;text/plain;base64,YQ==#${index}"></a>`,
        (index: number) => `<p style="a:url(data&colon;text/plain;base64,YQ==\\23 ${index})"></p>`,
      ]) {
        const many = (length: number) =>
          html + Array.from({ length }, (_, index) => write(index)).join("")
        expect(checkHtml(many(8192))).toEqual([])
        expect(checkHtml(many(8193))).toEqual(["Data URLs could not be safely checked"])
      }
    }
  )

  // Each case has a few thousand URLs, so none of them has more than two searches.
  describe("the count of independent spellings of a URL", () => {
    const refusal = ["Data URLs could not be safely checked"]
    const range = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) => `data:,f${from + index}`)
    const link = (url: string) => `<a href="${url}"></a>`
    const links = (from: number, to: number) => range(from, to).map(link).join("")
    const frame = (page: string) => {
      const written = page
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
      return `<iframe srcdoc="${written}"></iframe>`
    }
    const inFile = (text: string) => check(Buffer.from(text), { kind: "file" })
    const inPage = (html: string) => check(Buffer.from(html), { kind: "html" })
    const quoted = (fillers: number, ...urls: string[]) =>
      [...range(0, fillers), ...urls].map((url) => `"${url}"`).join()

    describe.each([
      { order: "the literal one first", first: "data:,a", second: "data&colon;,a" },
      { order: "the one with an entity first", first: "data&colon;,a", second: "data:,a" },
    ])("has two of them, $order,", ({ first, second }) => {
      it.each([
        {
          place: "in a file",
          problems: (fillers: number) => inFile(quoted(fillers, first, second)),
        },
        {
          place: "in a file, on both sides of a NUL",
          problems: (fillers: number) => inFile(`${quoted(fillers, first)}\0"${second}"`),
        },
        {
          place: "in a page, together",
          problems: (fillers: number) => inPage(links(0, fillers) + link(first) + link(second)),
        },
        {
          place: "in a page, around the other ones",
          problems: (fillers: number) => inPage(link(first) + links(0, fillers) + link(second)),
        },
        {
          place: "in pages, on both sides of a NUL",
          problems: (fillers: number) =>
            inPage(`${links(0, fillers)}${link(first)}\0${link(second)}`),
        },
        {
          place: "in a page of an attribute",
          problems: (fillers: number) =>
            inPage(frame(links(0, fillers) + link(first) + link(second))),
        },
      ])("$place", ({ problems }) => {
        expect(problems(8190)).toEqual([])
        expect(problems(8191)).toEqual(refusal)
      })
    })

    it.each([
      { place: "a page", write: link },
      { place: "a page of an attribute", write: (url: string) => frame(link(url)) },
    ])("has one that is written once in $place", ({ write }) => {
      expect(inPage(links(0, 8191) + write("data&colon;,a"))).toEqual([])
      expect(inPage(links(0, 8192) + write("data&colon;,a"))).toEqual(refusal)
    })

    it("is the same for all the pages in attributes", () => {
      expect(inPage(frame(links(0, 4096)) + frame(links(4096, 8192)))).toEqual([])
      expect(inPage(frame(links(0, 4096)) + frame(links(4096, 8193)))).toEqual(refusal)
    })

    it("does not take the bytes after a NUL for the ones of the page before it", () => {
      const joined = (fillers: number) =>
        `${links(0, fillers)}<p>data:,<b>a</b></p>\0${link("data&colon;,a")}`
      expect(inPage(joined(8189))).toEqual([])
      expect(inPage(joined(8190))).toEqual(refusal)
    })

    const [attribute, script] = [link("data:,a&amp;b"), `<script>f("data:,a&amp;b")</script>`]
    const framed = frame("<a href='data:,a&#13;b'></a>").replace("&amp;#13;", "&#13;")
    const nested = `<iframe srcdoc="${framed.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`
    it.each([
      {
        name: "a spelling of an attribute and then of a script",
        markup: attribute + script,
        cost: 1,
      },
      {
        name: "a spelling of a script and then of an attribute",
        markup: script + attribute,
        cost: 1,
      },
      { name: "two equal pages in attributes, with a CR", markup: framed + framed, cost: 1 },
      { name: "two equal pages in pages in attributes", markup: nested + nested, cost: 1 },
      {
        name: "two spellings of what the page shows once",
        markup: attribute + link("data:,a&#38;b") + script,
        cost: 2,
      },
      {
        name: "a URL after a space in a page in an attribute",
        markup: `<iframe srcdoc="<a href=' data:text/plain;base64,Y Q=='></a>"></iframe>`.repeat(2),
        cost: 1,
      },
      {
        name: "a URL after a space and with a CR, all written by references",
        markup:
          '<iframe srcdoc="&lt;a href=&quot; data:text/plain;base64,Y&#13;Q==&quot;&gt;&lt;/a&gt;"></iframe>'.repeat(
            2
          ),
        cost: 1,
      },
      {
        name: "a URL with a space in its data, two pages deep",
        markup: frame(frame(link("data:text/plain;base64,Y Q=="))).repeat(2),
        cost: 1,
      },
      {
        name: "a URL with another one in its fragment, two pages deep",
        markup: frame(frame(link("data:,a#preview data:text/plain;base64,YQ== end"))),
        cost: 1,
      },
      {
        name: "a URL with the directive of a map in its fragment",
        markup: `<a href=" data:,a#f/*# sourceMappingURL=data:,x*/"></a>`,
        cost: 1,
      },
      { name: "a text that no spelling explains", markup: "<p>data:,<b>c</b></p>", cost: 2 },
      { name: "the same page after a NUL", markup: `${attribute}\0${attribute}${script}`, cost: 1 },
      {
        name: "a text that only the page after a NUL explains",
        markup: `<p>data:,<b>a&amp;b</b></p>\0${attribute}`,
        cost: 3,
      },
    ])("explains what a page shows before its cost, for $name", ({ markup, cost }) => {
      const fillers = 8192 - cost
      expect(inPage(links(0, fillers) + markup)).toEqual([])
      expect(inPage(markup + links(0, fillers + 1))).toEqual(refusal)
    })

    it("does not open what is over the count, in the bytes or in what the page shows", () => {
      const url = `data:application/json;base64,${Buffer.from(copy.en).toString("base64")}`
      expect(inPage(links(0, 8192) + link(url))).toEqual(refusal)
      expect(inPage(link(url) + links(0, 8192))).toEqual(["a complete SEO input", ...refusal])
    })

    it("still finds what is not a URL when it is over", () => {
      expect(inPage(`${links(0, 8193)}<p>${phrase}</p>`)).toEqual(["en SEO heading", ...refusal])
    })
  })

  it("does not open a URL that is in the fragment of another one, and still searches its text", () => {
    const html = pageOf(texts.en.home)
    const complete = "a complete SEO input"
    const url = `data:application/json;base64,${Buffer.from(copy.en).toString("base64")}`
    const script = (written: string) => [
      check(Buffer.from(`f("${written}")`), { kind: "file" }),
      check(Buffer.from(JSON.stringify({ sourcesContent: [`f("${written}")`] })), { kind: "map" }),
      checkHtml(`${html}<script>f("${written}")</script>`),
    ]
    const page = (written: string) => [
      checkHtml(`${html}<a href="${written}">a</a>`),
      checkHtml(`${html}<a href=${written}>a</a>`),
    ]
    for (const [surfaces, quote, hash] of [
      [script, '\\"', "#"],
      [script, "\\x22", "\\x23"],
      [page, "&quot;", "#"],
      [page, "&#34;", "&num;"],
    ] as const) {
      const before = `data:,a${hash}f${quote}x${quote}`
      for (const problems of surfaces(`${before}${url}${quote}`))
        expect(problems, quote).toEqual([])
      const words = phrase.replaceAll(" ", surfaces === page ? "&#32;" : "\\x20")
      for (const problems of surfaces(`${before}${words}${quote}`)) {
        expect(problems, quote).toEqual(["en SEO heading"])
      }
    }
    expect(checkHtml(`${html}<a href="data:,a#f&quot;" title="${url}">a</a>`)).toContain(complete)
  })

  // The real ceiling needs some hundreds of pages with 8,192 links, each one read in linear time.
  it(
    "opens a URL of a drawing beside an attribute that ends with a backslash",
    { timeout: 300_000 },
    () => {
      const complete = "a complete SEO input"
      const url = `data:application/json;base64,${Buffer.from(copy.en).toString("base64")}`
      const inFile = (text: string) => check(Buffer.from(text), { kind: "file" })
      const draw = (attributes: string) =>
        `<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><a ${attributes} class="c"/></svg>`
      for (const attributes of [
        `title="data:,a#f\\" xlink:href='${url}'`,
        `xlink:href='${url}' title="data:,a#f\\"`,
        `title='data:,a#f\\' xlink:href="${url}" b='c'`,
        `title="data:,a#f\\"\r\nhref = '${url.replace(":", "&#58;")}'`,
        `a\u00b7b="data:,a#f\\" href='${url}'`,
        `href='${url}' data-cafe\u0301="data:,a#f\\"`,
        `title="data:,a#f\\" \u{10000}:b='&#32;${url}'`,
        `title='see "data:,a#preview' href=' ${url}'`,
        `b="c"/><!-- "data:,a#preview --><a href=' ${url}'`,
        `b="c"/><!-- "data:,a#preview --><a href='${url}'`,
        `b="c"/><![CDATA[ "data:,a#preview ]]><a href=' ${url}'`,
        `b="c"/><text>"data:,a#preview</text><a href='${url}'`,
        `b="c"/><text>"data:,a#preview</text><a href='${url}'/><text>"</text><a`,
        `b="c"/><text>&quot;data:,a#preview</text><text>${url}</text><text>&quot;</text><a`,
      ]) {
        expect(inFile(draw(attributes)), attributes).toContain(complete)
        expect(check(Buffer.from(draw(attributes)), { kind: "html" }), attributes).toContain(
          complete
        )
      }
      for (const attributes of [
        `title="data:,a#f&quot;x&quot;${url}&quot;\\"`,
        `title="${url}\\" href='b'`,
        `href=&#32;data:,a#f&quot;x&quot;${url}&quot;`,
        `href=&Tab;&NewLine;data&colon;,a#f&quot;x&quot;${url}&quot;`,
        `href=" &#32;data:,a#f&quot;x&quot;${url}&quot;"`,
      ]) {
        expect(inFile(draw(attributes)), attributes).toEqual([])
        expect(check(Buffer.from(draw(attributes)), { kind: "html" }), attributes).toEqual([])
      }
      expect(inFile(draw(`title="data:,a#${phrase}\\" href='b'`))).toEqual(["en SEO heading"])
      for (const string of [
        `data:,a#preview </script-example> ${url} end`,
        `data:,a#preview\\" <a href='${url}'>`,
      ]) {
        const code = `const u = "${string}";`
        const page = `<script>${code}</script>`
        expect(inFile(code), string).toEqual([])
        expect(inFile(`<svg>${page}</svg>`), string).toEqual([])
        expect(check(Buffer.from(page), { kind: "html" }), string).toEqual([])
        expect(inFile(`<svg>${page}<a href='${url}' b="c"/></svg>`), string).toEqual([complete])
        expect(inFile(`${code} const v = '<a href="${url}">'`), string).toEqual([complete])
      }
      const folded = url.replace(/[^,]*$/, (data) => (data.match(/.{1,16}/g) ?? []).join(" "))
      for (const scheme of ["d\\x61ta:", "\\u{64}ata:", "data&colon;", " data:"]) {
        const code = `const u = "${folded.replace("data:", scheme)}#<a href='data:,ok'>";`
        expect(inFile(code), scheme).toEqual([complete])
        expect(check(Buffer.from(`<script>${code}</script>`), { kind: "html" }), scheme).toEqual([
          complete,
        ])
      }
      for (const end of ["", "#a", "\\23 a"]) {
        const css = `a{b:url(" ${folded}${end}")}`
        expect(inFile(css), end).toEqual([complete])
        for (const html of [`<style>${css}</style>`, `<p style='${css.slice(2, -1)}'></p>`]) {
          expect(check(Buffer.from(html), { kind: "html" }), html).toEqual([complete])
        }
      }
      expect(inFile(`a{b:url(" data:,a#b ${folded} c")}`)).toEqual([])
      const escaped = folded.replace("data:", String.raw`\64 ata:`)
      const continuation = " \\\n"
      expect(inFile(`new URL(\` ${folded}\`)`)).toEqual([complete])
      expect(inFile(`a{b:url(" ${escaped}" /* image */)}`)).toEqual([complete])
      expect(inFile(`a{b:url("${continuation}${folded}")}`)).toEqual([complete])
      expect(inFile(`a{b:url("${continuation}${folded} !")}`)).toEqual([])
      for (const line of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
        const code = `const u = "d\\${line}${folded.slice(1)}";`
        expect(inFile(code)).toEqual([complete])
        expect(check(Buffer.from(`<script>${code}</script>`), { kind: "html" })).toEqual([complete])
      }
      const withComment = (value: string) =>
        `a{b:url(" ${value} " /* example: <img src='data:,ok'> */)}`
      expect(inFile(withComment(folded))).toEqual([complete])
      expect(inFile(withComment(escaped))).toEqual([complete])
      expect(inFile(withComment(`${folded} !`))).toEqual([])
      expect(inFile(withComment(`data:,a#b ${folded} c`))).toEqual([])
      expect(check(Buffer.from(`<style>${withComment(folded)}</style>`), { kind: "html" })).toEqual(
        [complete]
      )
      const encodedQuotes = (value: string) =>
        `a:url(&quot; ${value}&quot; /* example: <img src='data:,ok'> */)`
      expect(inFile(`<style>${encodedQuotes(folded)}</style>`)).toEqual([complete])
      expect(inFile(encodedQuotes(`${url} !`))).toEqual([])
      const scriptStyle = (value: string) =>
        String.raw`f("a{b:\x75rl(\x22 ${value}\x22 /* <img src='data:,ok'> */)}")`
      expect(inFile(scriptStyle(folded))).toEqual([complete])
      expect(inFile(scriptStyle(`${url} !`))).toEqual([])
      const competing = `a{b:url(" ${url}\\" /* note */) /* rest ") /* end */}`
      expect(inFile(`<style>${competing}</style>`)).toEqual([])
      expect(inFile(`const css = \`${competing}\`;`)).toEqual([complete])
      expect(inFile(`const n = 1\nconst css = \`${competing}\`;`)).toEqual([complete])
      expect(inFile(`let n = 1\nn++\nconst css = \`${competing}\`;`)).toEqual([complete])
      expect(
        inFile(`<script>tags.return = String.raw; tags.return\`${competing}\`;</script>`)
      ).toEqual([])
      expect(
        inFile(`<script>const await = String.raw; const css = await\`${competing}\`;</script>`)
      ).toEqual([])
      const returned = `function f(){return \`${competing}\`;}`
      for (const artifact of [{ kind: "file" }, { kind: "html" }] as const) {
        const inScript = (attrs: string, extra = "") =>
          check(Buffer.from(`<script${attrs}>${returned}${extra}</script>`), artifact)
        expect(inScript(" type=text/plain")).toEqual([])
        expect(inScript(" src=/other.js")).toEqual([])
        expect(inScript(" type=module")).toEqual([complete])
        expect(inScript(" data-type=text/plain language=javascript")).toEqual([complete])
        expect(inScript(" type=application/json", `; const separate = "${url}";`)).toEqual([
          complete,
        ])
      }
      const body = `const css = \`${competing}\`;`
      const escapeAttribute = (text: string) =>
        text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
      const frame = (text: string) => `<iframe srcdoc="${escapeAttribute(text)}"></iframe>`
      const dataScript = `<script type=text/plain>${body}</script>`
      const moduleScript = `<script type=module>${body}</script>`
      const singleQuoted = `a{b:url(' ${url}\\' /* note */) /* rest ') /* end */}`
      const childScript = `<script type=module>const css = \`${singleQuoted}\`;</script>`
      for (const html of [
        dataScript,
        `<script src=/other.js>${body}</script>`,
        `<style>${body}</style>`,
        `<p>${escapeAttribute(body)}</p>`,
        `<p data-example="${escapeAttribute(body)}"></p>`,
        `<p data-example="${escapeAttribute(childScript)}"></p>`,
        `<p>const <em>css</em> = ${escapeAttribute(`\`${competing}\`;`)}</p>`,
        frame(dataScript),
        `<textarea>${moduleScript}</textarea>`,
        `<title>${moduleScript}</title>`,
        `<noframes>${moduleScript}</noframes>`,
        `<textarea>${frame(childScript)}</textarea>`,
        `<p>a</p><!-- ${moduleScript}`,
        frame(`<textarea>${childScript}</textarea>`),
        escapeAttribute(body),
      ]) {
        expect(check(Buffer.from(html), { kind: "html" }), html).toEqual([])
      }
      for (const html of [
        moduleScript,
        `<textarea><script></textarea>${moduleScript}`,
        `<title>a <b c='</title>${moduleScript}`,
        `<title>a <b c='</title>${frame(childScript)}`,
        `<textarea><!--</textarea>${frame(childScript)}<!-- a -->`,
        `<svg><p></p></svg>${moduleScript}`,
        `<select><title></select>${moduleScript}`,
        `<svg><title>a</title></svg>${moduleScript}`,
        `<textarea>${moduleScript}<a href="${url}">nearby</a></textarea>`,
        frame(moduleScript),
        frame(childScript),
        `${dataScript}<a href="${url}">nearby</a>`,
      ]) {
        expect(check(Buffer.from(html), { kind: "html" }), html).toEqual([complete])
      }
      const entity = `<p style="a:url(' ${url}&apos; /* note */) /* rest ') /* end */"></p>`
      for (const artifact of [{ kind: "file" }, { kind: "html" }] as const) {
        for (const [html, expected] of [
          [entity, [complete]],
          [`<textarea>${entity}</textarea>`, [complete]],
          [`<script type="text/plain">${entity}</script>`, []],
          [`<style>${entity}</style>`, []],
          [`<script type="text/plain">${entity}</script><a href=" ${url}">nearby</a>`, [complete]],
        ] as const) {
          expect(check(Buffer.from(html), artifact), html).toEqual(expected)
        }
      }
      const fillers = (length: number) =>
        Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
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
            const withLinks = (length: number) => Buffer.from(fillers(length) + html)
            expect(check(withLinks(8191), { kind: "html" }), html).toEqual(problems)
            expect(check(withLinks(8192), { kind: "html" }), html).toEqual([
              ...problems,
              "Data URLs could not be safely checked",
            ])
          }
        }
        // In a comment, the same letters are another URL, before or after the real directive.
        const directive = `/*# sourceMappingURL=${map} */`
        for (const text of [
          `data:,a#f <!-- ${directive} --><style>${directive}</style>`,
          `data:,a#f <style>${directive}</style><!-- ${directive} -->`,
        ]) {
          for (const html of [frame(text), frame(frame(text)), frame(frame(frame(text)))]) {
            const withLinks = (length: number) => Buffer.from(fillers(length) + html)
            expect(check(withLinks(8190), { kind: "html" }), html).toEqual(problems)
            expect(check(withLinks(8191), { kind: "html" }), html).toEqual([
              ...problems,
              "Data URLs could not be safely checked",
            ])
          }
        }
        // The loose quotes of a text keep no real directive, and its URL is still read and charged.
        for (const text of [
          `" data:,a#f <style>${directive}</style>"`,
          `<p>" data:,a#f</p><style>${directive}</style><p>"</p>`,
          `"data:,a#f" " <style>${directive}</style>"`,
        ]) {
          for (const write of [
            (links: string) => `x ${links}${text}`,
            (links: string) => links + frame(`x ${text}`),
            (links: string) => links + frame(frame(`x ${text}`)),
            (links: string) => links + frame(frame(frame(`x ${text}`))),
          ]) {
            expect(check(Buffer.from(write(fillers(8191))), { kind: "html" }), text).toEqual(
              problems
            )
            expect(check(Buffer.from(write(fillers(8192))), { kind: "html" }), text).toEqual([
              ...problems,
              "Data URLs could not be safely checked",
            ])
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
              (links: string) => start + links + copies + end,
              (links: string) => links + frame(text),
              (links: string) => links + frame(frame(text)),
              (links: string) => links + frame(frame(frame(text))),
            ]) {
              expect(check(Buffer.from(write(fillers(8191))), { kind: "html" }), text).toEqual(
                problems
              )
              expect(check(Buffer.from(write(fillers(8192))), { kind: "html" }), text).toEqual([
                ...problems,
                "Data URLs could not be safely checked",
              ])
            }
          }
          // The same letters in the source of a map are of no page.
          const inMap = Buffer.from(JSON.stringify({ version: 3, sourcesContent: [copies] }))
          expect(check(inMap, { kind: "map" })).toEqual(problems)
        }
      }
      // In a map, both readings of a place have one entry, after the ones of the map and of its source.
      for (const [length, isRefused] of [
        [8189, false],
        [8190, true],
      ] as const) {
        const others = Array.from({ length }, (_, index) => `"data:,f${index}"`).join(" ")
        const map = JSON.stringify({ version: 3, sourcesContent: [`${others} "\\data:,a"`] })
        const problems = check(Buffer.from(map), { kind: "map" })
        expect(problems.includes("Source maps could not be safely checked")).toBe(isRefused)
      }
      const inText = `<p>a:url(' ${url}&apos; /* note */) /* rest ') /* end */</p>`
      const onlyLiteral = `a:url(' ${url}&apos; ')`
      for (const text of [
        ...[`<p>${folded}</p>`, `<style>${folded}</style>`],
        ...[`<p>\\${url}</p>`, `<p title="\\${url}"></p>`, `<p>&#92;${url}</p>`],
        // What the page proves to be in the fragment of a URL is read, and has no other cost.
        ...[`<p>${url}#f data:,b</p>`, `<p>data:,a#f ${url}</p>`],
        ...[`<p>data:,a&#f ${url}</p>`, `<p>data:,a&amp;#f ${url}</p>`],
        ...[`<p>data:,a&amp;#100; ${url}</p>`, `<p>data:,a&amp;#x64 ${url}</p>`],
        `<style>data:,a&#100; ${url}</style>`,
        `<p>data:text/plain;x=a&amp;b,ok&amp;#100; ${url}</p>`,
        `<style>data:text/plain;x=a&b,ok&#100; ${url}</style>`,
      ]) {
        for (const html of [text, frame(text), frame(frame(frame(text)))]) {
          const withLinks = (length: number) => Buffer.from(fillers(length) + html)
          expect(check(withLinks(8191), { kind: "html" }), html).toEqual([complete])
          expect(check(withLinks(8192), { kind: "html" }), html).toEqual([
            "Data URLs could not be safely checked",
          ])
        }
      }
      // An entity that the page decodes is a letter of the first URL, and the other one has its own cost.
      for (const text of [
        ...[`<p>data:,a&#100; ${url}</p>`, `<p>data:,a&#x64; ${url}</p>`],
        `<p>data:text/plain;x=a&amp;b,ok&#100; ${url}</p>`,
        // In a frame, all of it is also the value of an attribute that starts as a URL.
        ...[`data:,a#f <p title='${url}'></p>`, `data:,a <p title='${url}'></p>`],
      ]) {
        for (const html of [text, frame(text), frame(frame(frame(text)))]) {
          const withLinks = (length: number) => Buffer.from(fillers(length) + html)
          expect(check(withLinks(8190), { kind: "html" }), html).toEqual([complete])
          expect(check(withLinks(8191), { kind: "html" }), html).toEqual([
            "Data URLs could not be safely checked",
          ])
        }
      }
      // Here only the value has a first URL. The bytes come before it, so the other one is still inside the ceiling.
      const onlyInValue = `<p>data:text/plain&amp;comma;ok&amp;#100; ${url}</p>`
      for (const html of [onlyInValue, frame(onlyInValue), frame(frame(frame(onlyInValue)))]) {
        const withLinks = (length: number) => Buffer.from(fillers(length) + html)
        expect(check(withLinks(8190), { kind: "html" }), html).toEqual([complete])
        expect(check(withLinks(8191), { kind: "html" }), html).toEqual([
          complete,
          "Data URLs could not be safely checked",
        ])
        expect(check(withLinks(8192), { kind: "html" }), html).toEqual([
          "Data URLs could not be safely checked",
        ])
      }
      for (const html of [
        ...[entity, inText, frame(entity), frame(inText), frame(frame(entity))],
        ...[`<p>${onlyLiteral}</p>`, `<p style="${onlyLiteral}"></p>`, `<p>' ${url}&apos; b'</p>`],
        ...[frame(`<p>${onlyLiteral}</p>`), frame(frame(`<p style="${onlyLiteral}"></p>`))],
      ]) {
        const withLinks = (length: number) => Buffer.from(fillers(length) + html)
        expect(check(withLinks(8191), { kind: "html" }), html).toEqual([complete])
        expect(check(withLinks(8192), { kind: "html" }), html).toEqual([
          "Data URLs could not be safely checked",
        ])
      }
      const section = `<script><![CDATA[const u = "data:,a#preview </script> ${url} end";]]></script>`
      for (const artifact of [{ kind: "file" }, { kind: "html" }] as const) {
        expect(check(Buffer.from(`<svg>${section}</svg>`), artifact)).toEqual([])
        const drawn = `<svg>${section}<a href='${url}' b="c"/></svg>`
        expect(check(Buffer.from(drawn), artifact)).toEqual([complete])
        expect(check(Buffer.from(section), artifact)).toEqual([complete])
      }
    }
  )

  it("keeps the escapes of a page around a directive that it represents", () => {
    const html = pageOf(texts.en.home)
    const map = `data&colon;application/json;base64,${Buffer.from('{"version":3}').toString("base64")}`
    const payload = Buffer.from(copy.en).toString("base64")
    const withMap = (markup: string) =>
      checkHtml(`${html}<i data-map="&#47;/# sourceMappingURL&#61;${map}"></i>\r\n${markup}`)
    const link = (end: string) => `<a href="data:application/json;base64,${payload}${end}">a</a>`
    for (const end of ["&quot;", "&#34;#preview", "&percnt;23"]) {
      expect(withMap(link(end)), end).toEqual([])
    }
    expect(withMap(link("&num;preview"))).toContain("a complete SEO input")
  })

  it("tells the directives of a page from the fragments of its URLs, also with references", () => {
    const inPage = (html: string) => check(Buffer.from(html), { kind: "html" })
    const refusal = "Source maps could not be safely checked"
    const complete = "a complete SEO input"
    const base64 = (text: string) => Buffer.from(text).toString("base64")
    const secret = `data:text/plain;base64,${base64(phrase)}`
    const url = `data:application/json;base64,${base64(copy.en)}`
    for (const reference of ["&#128;", "&#x80;", "&#0000000150;", "&#xD800;", "&#129;"]) {
      const map = `<i data-map="//# sourceMappingURL=${secret}#${reference}"></i>`
      expect(inPage(map), reference).toEqual([refusal])
      expect(inPage(`${map}<a href="${url}#${reference}">a</a>`), reference).toEqual([
        complete,
        refusal,
      ])
    }
    const inFragment = `<a href=" data:,a#f/*# sourceMappingURL=data:,x*/">a</a>`
    expect(inPage(inFragment)).toEqual([])
    expect(inPage(`${inFragment}<style>/*# sourceMappingURL=data:,x*/</style>`)).toEqual([refusal])
    expect(inPage(`<a href="data:text/css,a{}/*@ sourceMappingURL=data:,x*/">a</a>`)).toEqual([
      refusal,
    ])
    const frame = (page: string) => {
      const written = page
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
      return `<iframe srcdoc="${written}"></iframe>`
    }
    for (const scheme of ["data:", "data&colon;"]) {
      const deep = `<a href="${scheme},a#preview ${url} end"`
      expect(inPage(frame(frame(`${deep}></a>`)))).toEqual([])
      expect(inPage(frame(frame(`${deep} title='${url}'></a>`)))).toEqual([complete])
      const link = `<a href=${scheme},a#f\\x22x\\x22${url}\\x22`
      expect(inPage(`${link}>a</a>`)).toEqual([])
      expect(inPage(`${link} title='${url}'>a</a>`)).toEqual([complete])
    }
  })

  describe("a directive with many spaces before its URL", () => {
    const spaces = " \t".repeat(150)
    const base64 = (text: string) => Buffer.from(text).toString("base64")
    const dataOf = (text: string) => `data:application/json;base64,${base64(text)}`
    const carriers = [
      (url: string) => `<script>a()\n//# sourceMappingURL=${spaces}${url}</script>`,
      (url: string) => `<style>a{}/*#${spaces}sourceMappingURL${spaces}=${url}*/</style>`,
      (url: string) =>
        `<i data-map="&#47;/# sourceMappingURL&#61;${spaces}${url.replace(":", "&colon;")}"></i>`,
    ]
    const inPage = (html: string) => check(Buffer.from(html), { kind: "html" })
    const refusal = "Source maps could not be safely checked"

    it("does not open a refused map again, and keeps what is beside it", () => {
      const names = Array<null>(8193).fill(null)
      for (const url of [
        dataOf(phrase),
        dataOf(JSON.stringify({ version: 3, names, sourcesContent: [phrase] })),
      ]) {
        for (const write of carriers) {
          expect(inPage(write(url))).toEqual([refusal])
          expect(inPage(`${write(url)}<p>${phrase}</p>`)).toEqual(["en SEO heading", refusal])
          expect(inPage(`<a href="${dataOf(phrase)}">a</a>${write(url)}`)).toEqual([
            "en SEO heading",
            refusal,
          ])
        }
      }
    })

    it.each([
      { place: "a script", write: carriers[0] },
      { place: "a style", write: carriers[1] },
      { place: "an attribute", write: carriers[2] },
    ])("does not charge a right map as a URL in $place", ({ write = String }) => {
      const pageWith = (length: number) =>
        Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("") +
        write(dataOf('{"version":3}'))
      expect(inPage(pageWith(8192))).toEqual([])
      expect(inPage(pageWith(8193))).toEqual(["Data URLs could not be safely checked"])
    })
  })

  it.each([
    { name: "CRLF", written: "Y\r\nQ==" },
    { name: "CR", written: "Y\rQ==" },
    { name: "a reference to a CR", written: "Y&#13;Q==" },
  ])("counts a URL with $name once in a page and its bytes", ({ written }) => {
    const pageWith = (length: number) => {
      const links = Array.from({ length }, (_, index) => `<a href="data:,f${index}"></a>`).join("")
      return Buffer.from(`${links}<a href="data:text/plain;base64,${written}"></a>`)
    }
    expect(check(pageWith(8191), { kind: "html" })).toEqual([])
    expect(check(pageWith(8192), { kind: "html" })).toEqual([
      "Data URLs could not be safely checked",
    ])
  })

  it("keeps what follows a block directive, and reads the fragment of any one only as text", () => {
    const html = pageOf(texts.en.home)
    const refusal = "Source maps could not be safely checked"
    const tail = encodeURIComponent(phrase)
    const surfaces = (code: string, tag: string) => [
      check(Buffer.from(code), { kind: "file" }),
      check(Buffer.from(JSON.stringify({ sourcesContent: [code] })), { kind: "map" }),
      checkHtml(`${html}<${tag}>${code}</${tag}>`),
      checkHtml(`${html}<p data-a="${code.replace("data:", "data&colon;")}"></p>`),
    ]
    const right = "data:application/json,%7B%7D#preview"
    const wrong = `data:text/plain,${tail}#preview`
    const mark = `${TEST_SEO_SENTINEL}en-title`
    const encoded = Buffer.from(phrase).toString("base64")
    const comments = [
      [(url: string) => `//# sourceMappingURL=${url}*/a\nb`, "script"],
      [(url: string) => `/*# sourceMappingURL=${url}*/b{}`, "style"],
    ] as const
    for (const [write, tag] of comments) {
      for (const [fragment, found] of [
        [mark, ["the mark of the test SEO"]],
        [`a=${mark.replace("-", "%2D")}`, ["the mark of the test SEO"]],
        [tail, ["en SEO heading"]],
        // Neither a payload nor an address is opened in it.
        [encoded, []],
        [`data:text/plain;base64,${encoded}`, []],
        [`//#sourceMappingURL=data:text/plain;base64,${encoded}`, []],
      ] as const) {
        for (const problems of surfaces(write(right + fragment), tag)) {
          expect(problems, fragment).toEqual(found)
        }
        for (const problems of surfaces(write(wrong + fragment), tag)) {
          expect(problems, fragment).toEqual([...found, refusal])
        }
      }
      // A refusal closes the maps that come after it, and not what their addresses say.
      const [first, second] = [write(wrong), write(right + mark)]
      const both = ["the mark of the test SEO", refusal]
      expect(check(Buffer.from(`${first}\n${second}`), { kind: "file" })).toEqual(both)
      const element = (code: string) => `<${tag}>${code}</${tag}>`
      expect(checkHtml(html + element(first) + element(second))).toEqual(both)
    }
    // The header and the whole JSON of an inline map are texts of the file too.
    const inBase64 = (json: string) =>
      `data:application/json;base64,${Buffer.from(json).toString("base64")}#`
    const inPercents = (json: string) => `data:application/json,${encodeURIComponent(json)}#`
    const escaped = String.raw`\u0049${phrase.slice(1)}`
    for (const [write, tag] of comments) {
      for (const [text, place] of [
        [mark, "the mark of the test SEO"],
        [mark.replace("-", "%2D"), "the mark of the test SEO"],
        [tail, "en SEO heading"],
      ] as const) {
        for (const url of [
          `data:application/json;note=${text};base64,${Buffer.from("{}").toString("base64")}#`,
          `data:application/json;note=${text},%7B%7D#`,
        ]) {
          for (const problems of surfaces(write(url), tag)) expect(problems, url).toEqual([place])
        }
        const closed = write(`data:application/json;note=${text},%7B#`)
        for (const problems of surfaces(closed, tag)) expect(problems).toEqual([place, refusal])
      }
      for (const encode of [inBase64, inPercents]) {
        for (const text of [phrase, escaped, tail]) {
          for (const value of [
            { version: 3, x_note: text },
            { version: 3, sources: [], names: [], mappings: text },
            { version: 3, [text]: 1 },
            { version: 3, x_more: [{ deep: { note: [null, text] } }] },
          ]) {
            const code = write(encode(JSON.stringify(value)))
            for (const problems of surfaces(code, tag)) {
              expect(problems, text).toEqual(["en SEO heading"])
            }
          }
        }
        const [start, end] = [phrase.slice(0, 14), phrase.slice(14)]
        const ordinary = {
          x_parts: [start, end],
          [start]: end,
          x_note: [encoded, `data:text/plain;base64,${encoded}`],
          x_code: "//# sourceMappingURL=data:application/json,%7B",
        }
        for (const problems of surfaces(write(encode(JSON.stringify(ordinary))), tag)) {
          expect(problems).toEqual([])
        }
        // What could not be read as a map stays closed.
        for (const problems of surfaces(write(encode(`{"x_note":"${phrase}"`)), tag)) {
          expect(problems).toEqual([refusal])
        }
      }
    }
    // The rest of a line URL is a part of its fragment.
    for (const problems of surfaces(`//# sourceMappingURL=${right}*/${tail}\nb`, "script")) {
      expect(problems).toEqual(["en SEO heading"])
    }
    for (const problems of surfaces(`//# sourceMappingURL=${right}*/${encoded}\nb`, "script")) {
      expect(problems).toEqual([])
    }
    for (const problems of surfaces(`/*# sourceMappingURL=${right}*/${tail}`, "style")) {
      expect(problems).toEqual(["en SEO heading"])
    }
    for (const problems of surfaces(`/*# sourceMappingURL=${wrong}*/b{}`, "style")) {
      expect(problems).toEqual([refusal])
    }
    for (const problems of surfaces(`/*# sourceMappingURL=${wrong}*/${tail}`, "style")) {
      expect(problems).toEqual(["en SEO heading", refusal])
    }
    const css = "a{background:url(data:image/png;base64,AA//BB\\23 p)}"
    for (const problems of surfaces(`${css}/*# sourceMappingURL=${wrong}*/`, "style")) {
      expect(problems).toEqual([refusal])
    }
  })

  it("keeps an escaped quote in the data of a URL, in scripts, pages and map sources", () => {
    const html = pageOf(texts.en.home)
    const url = `data:application/json;base64,${Buffer.from(copy.en).toString("base64")}`
    const script = (written: string) => {
      const code = `const data = "${written}"`
      return [
        check(Buffer.from(code), { kind: "file" }),
        check(Buffer.from(JSON.stringify({ sourcesContent: [code] })), { kind: "map" }),
        checkHtml(`${html}<script>${code}</script>`),
      ]
    }
    const page = (written: string) => [checkHtml(`${html}<a href="${written}">a</a>`)]
    for (const [surfaces, quotes] of [
      [script, ['\\"', "\\x22", "\\u0022"]],
      [page, ["&quot;", "&#34;", "&#x22;"]],
    ] as const) {
      for (const quote of quotes) {
        for (const problems of surfaces(url + quote)) expect(problems, quote).toEqual([])
        for (const problems of surfaces(`${url}#preview${quote}a`)) {
          expect(problems, quote).toContain("a complete SEO input")
        }
      }
    }
  })

  it("checks a data href after the DOM interprets its fragment delimiter", () => {
    const payload = Buffer.from(copy.en).toString("base64")
    const href = `d&#97;ta:application/json;base64,${payload}&#35;PRIVATE-FRAGMENT%ZZ`
    const html = `${pageOf(texts.en.home)}<a href="${href}">Ordinary download</a>`
    const problems = checkHtml(html)
    expect(problems).toContain("a complete SEO input")
    expect(problems.join("\n")).not.toContain("PRIVATE-FRAGMENT")
  })

  it("keeps the safe map failure and a separately found leak", () => {
    const unsafe = "//# sourceMappingURL=data:application/json,%7BSENTINEL"
    const html = `${pageOf(texts.en.home)}<!-- ${phrase} --><script>${unsafe}</script>`
    expect(checkHtml(html)).toEqual(["en SEO heading", "Source maps could not be safely checked"])
    const data = `data:text/plain;base64,${Buffer.from(phrase).toString("base64")}`
    const attribute = `<div data-probe="&#47;/# sourceMappingURL=${data}"></div>`
    expect(checkHtml(pageOf(texts.en.home) + attribute)).toEqual([
      "Source maps could not be safely checked",
    ])
  })

  it("keeps literal data URLs and actual inline directives on the HTML surfaces", () => {
    const marker = "//# sourceMappingURL=data:application/json;base64,"
    const literal = `<script>console.log("${marker}")</script>`
    const html = pageOf(texts.en.home)
    expect(checkHtml(html + literal)).toEqual([])
    expect(checkHtml(html + `<script>console.log("${marker}"); ${marker}</script>`)).toEqual([
      "Source maps could not be safely checked",
    ])
    const payload = Buffer.from(phrase).toString("base64")
    const bad = `${marker}${payload}`
    expect(checkHtml(html + `<script>${bad}</script>`)).toEqual([
      "Source maps could not be safely checked",
    ])
    const address = `d&#97;ta:text/plain,${encodeURIComponent(phrase)}`
    const attribute = `<div data-map="&#47;/# sourceMappingURL&#61;${address}"></div>`
    expect(checkHtml(html + attribute)).toEqual(["Source maps could not be safely checked"])
    const both = `<script>${bad}</script><script>console.log("${bad}")</script>`
    expect(checkHtml(html + both)).toEqual([
      "en SEO heading",
      "Source maps could not be safely checked",
    ])
  })

  it("checks real maps after an inline CSS URL or a JS regex following a block", () => {
    const html = pageOf(texts.en.home)
    const data = (...sourcesContent: string[]) => {
      const payload = Buffer.from(JSON.stringify({ sourcesContent })).toString("base64")
      return `data:application/json;base64,${payload}`
    }
    const escaped = String.raw`\u0066${TEST_SEO_SENTINEL.slice(1)}en-title`
    const map = data(`//# sourceMappingURL=${data(`const title = "${escaped}"`)}`)
    const css = (url: string) =>
      `<style>a{background:url(//example.invalid/a)}/*# sourceMappingURL=${url}*/</style>`
    const script = (url: string) =>
      `<script>if (ok) {} /["]/.test(x); //# sourceMappingURL=${url}</script>`
    const minified = (url: string) => `x.replace(/\`/g, "");\n//# sourceMappingURL=${url}`
    const inlined = (url: string) => `<script>${minified(url)}</script>`
    for (const render of [css, script, inlined]) {
      expect(checkHtml(html + render(map))).toEqual(["the mark of the test SEO"])
      expect(checkHtml(html + render("data:application/json,%7B"))).toEqual([
        "Source maps could not be safely checked",
      ])
    }
    const checkFile = (code: string) => check(Buffer.from(code), { kind: "file" })
    expect(checkFile(minified(map))).toEqual(["the mark of the test SEO"])
    expect(checkFile(minified("data:application/json,%7B"))).toEqual([
      "Source maps could not be safely checked",
    ])
    expect(checkFile(`x.replace(/\`/g, "//# sourceMappingURL=data:application/json,%7B")`)).toEqual(
      []
    )
    for (const before of [
      'const x = "" + /`/.source;',
      "const kind = typeof /[`]/;",
      "a++ + /`/.source;",
      "obj.typeof / 2;",
      "of / 2;",
    ]) {
      for (const space of ["", "\n"]) {
        const code = (url: string) => `${before}${space}//# sourceMappingURL=${url}`
        for (const [url, problem] of [
          [map, "the mark of the test SEO"],
          ["data:application/json,%7B", "Source maps could not be safely checked"],
        ] as const) {
          expect(checkFile(code(url)), before).toEqual([problem])
          expect(checkHtml(`${html}<script>${code(url)}</script>`), before).toEqual([problem])
        }
      }
    }
    const styled = (url: string) =>
      `<style>a{font:100%/1.5 serif}/*# sourceMappingURL=${url}*/</style>`
    expect(checkHtml(html + styled(map))).toEqual(["the mark of the test SEO"])
  })
})

describe("a mark of the test SEO in each place that is delivered (CA-48)", () => {
  const { artifactProblems } = finalSeoCheck({
    ...{ site: SITE, texts: { en, "pt-BR": portuguese }, digests: [], common: [] },
    notFoundTitles: [],
  })
  const problemsOf = ({ kind, text }: ReturnType<typeof plantedTexts>[number], before = "") =>
    artifactProblems(Buffer.from(before + text), kind === "html" ? { kind } : { kind })
  const planted = plantedTexts(`${TEST_SEO_SENTINEL}en-title`)

  it("is found in every one of them, also in the pages of attributes and when it is there twice", () => {
    for (const one of planted) {
      expect(problemsOf(one), one.name).toEqual(["the mark of the test SEO"])
    }
    // Without the mark, nothing of them is refused.
    for (const one of plantedTexts("ordinary-5e0a47-en-title")) {
      expect(problemsOf(one), one.name).toEqual([])
    }
  })

  it("is read without its escapes on each side of a NUL, and never through it", () => {
    const check = (title: string, kind: "html" | "file" | "map", text: string) =>
      finalSeoCheck({
        ...{ site: SITE, digests: [], common: [], notFoundTitles: [] },
        texts: { en: { ...en, home: { ...en.home, title } }, "pt-BR": portuguese },
      }).artifactProblems(Buffer.from(text), kind === "html" ? { kind } : { kind })
    for (const { said, planted: one } of textsBesideNul()) {
      expect(check(said, one.kind, one.text), one.name).toEqual(["en SEO title"])
    }
    const cut = `f("${SPELLED.replace("é", "&#2\x0033;")}")`
    expect(check(SPELLED, "file", cut)).toEqual([])
  })

  // Each place parses a page with 8,000 links of its own.
  it("is still found near the ceiling of URLs", { timeout: 60_000 }, () => {
    const links = Array.from({ length: 8000 }, (_, index) => `<a href="data:,f${index}"></a>`).join(
      ""
    )
    for (const one of planted) {
      if (one.kind !== "html" || one.name.includes("srcdoc")) continue
      expect(problemsOf(one, links), one.name).toEqual(["the mark of the test SEO"])
    }
  })
})

describe("SEO texts in the HTML that was generated (CA-48)", () => {
  it("are the ones of the content and the language of the page, in every place", () => {
    for (const seo of [en, portuguese, other.en]) {
      expect(seoProblems(pageOf(seo.home, { locale: seo.locale }), seo, "home")).toEqual([])
    }
  })

  it("are missed in each place of a page that has the ones of another language or content", () => {
    for (const wrong of [portuguese, other.en]) {
      expect(seoProblems(pageOf(wrong.home), en, "home")).toEqual(EVERY)
      for (const field of ["heading", "title", "description"] as const) {
        const page = pageOf({ ...en.home, [field]: wrong.home[field] })
        expect(seoProblems(page, en, "home"), field).toEqual(PLACES[field])
      }
      for (const place of EVERY) {
        const [, field = ""] = place.split(" ")
        const page = pageOf(en.home, { places: { [place]: wrong.home[field as keyof Home] } })
        expect(seoProblems(page, en, "home"), place).toEqual([place])
      }
    }
  })

  it("may be the same in both languages, and then nothing is wrong", () => {
    for (const locale of ["en", "pt-BR"] as const) {
      const expected = { locale, home: en.home }
      expect(seoProblems(pageOf(en.home, { locale }), expected, "home")).toEqual([])
    }
  })

  it("have to be there once, and alone in their place", () => {
    const page = pageOf(en.home)
    const { title, heading } = en.home
    for (const [html, place] of [
      [page.replace(`<title>${title}</title>`, ""), "the title in title"],
      [page.replace("<head>", `<head><title>${other.en.home.title}</title>`), "the title in title"],
      [page.replace("</main>", `<h1>${heading}</h1></main>`), "the heading in h1"],
      [page.replace("</main>", "<h1>Another</h1></main>"), "the heading in h1"],
      [page.replace(`${heading}</h1>`, `${heading} more</h1>`), "the heading in h1"],
      [page.replace(`>${heading}`, `>more ${heading}`), "the heading in h1"],
      [page.replace('"@type":"WebSite",', ""), "the title in WebSite"],
      [page.replace(`${title}</p></footer>`, "</p></footer>"), "the title in the footer"],
    ] as const) {
      expect(html).not.toBe(page)
      expect(seoProblems(html, en, "home"), place).toEqual([place])
    }
    expect(seoProblems("", en, "home")).toEqual(EVERY)
  })

  it("are only read of a meta by the attribute that gives it its meaning", () => {
    const page = pageOf(en.home)
    const metas = [
      ...["the title in og:site_name", "the title in og:title", "the title in twitter:title"],
      ...PLACES.description,
    ]
    for (const place of metas) {
      const [, , name = ""] = place.split(/ (?:in )?/)
      const [right, wrong] = name.startsWith("og:") ? ["property", "name"] : ["name", "property"]
      const [tag = ""] = new RegExp(`<meta ${right}="${name}"[^>]*>`).exec(page) ?? []
      expect(tag, place).not.toBe("")
      const swapped = tag.replace(`${right}=`, `${wrong}=`)
      expect(seoProblems(page.replace(tag, swapped), en, "home"), swapped).toEqual([place])
      // Beside the right one, it is still a second text for whoever reads any of the two.
      expect(seoProblems(page.replace(tag, tag + swapped), en, "home"), place).toEqual([place])
      // The names of the attributes and of the place have no case.
      const loud = tag.replace(
        `${right}="${name}"`,
        `${right.toUpperCase()}="${name.toUpperCase()}"`
      )
      expect(seoProblems(page.replace(tag, loud), en, "home"), loud).toEqual([])
    }
    // One element may be both, each by its own attribute.
    const both = page
      .replace(/<meta property="og:description"[^>]*>/, "")
      .replace('<meta name="description"', '<meta name="description" property="og:description"')
    expect(seoProblems(both, en, "home")).toEqual([])
    const crossed = both.replace(
      'name="description" property="og:description"',
      'name="og:description" property="description"'
    )
    expect(seoProblems(crossed, en, "home")).toEqual([
      "the description in description",
      "the description in og:description",
    ])
  })

  it("may have any words, also the ones of a tag, because only real elements count", () => {
    const attribute = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    for (const words of [
      "Invented <h1>example</h1> text",
      '<title>a</title> </head> </main> "b" & c',
      '<meta property="og:title" content="a"> <!-- b',
      "<footer><p>a</p></footer>",
      '{"@type":"WebSite","name":"a"}',
    ]) {
      const home = { ...en.home, description: words }
      const page = pageOf({ ...home, description: attribute(words) })
      expect(seoProblems(page, { ...en, home }, "home"), words).toEqual([])
    }
    // The heading and the title are escaped in another way, and the data script in one more.
    const text = "A <b> & 'c' \"d\" </script> <h1>"
    const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    const home = { ...en.home, heading: text, title: text }
    const page = pageOf(
      { ...home, heading: escaped, title: escaped },
      {
        places: {
          "the title in og:site_name": attribute(text),
          "the title in og:title": attribute(text),
          "the title in twitter:title": attribute(text),
          "the title in WebSite": JSON.stringify(text).slice(1, -1).replaceAll("<", "\\u003c"),
        },
      }
    )
    expect(seoProblems(page, { ...en, home }, "home")).toEqual([])
  })

  it("are not there when only something that nobody reads has them", () => {
    const page = pageOf(en.home)
    const { heading, title, description } = en.home
    const h1 = `<h1 class="a">${heading}</h1>`
    for (const inert of [
      `<!-- ${h1} -->`,
      `<template>${h1}</template>`,
      `<noscript>${h1}</noscript>`,
      `<textarea>${h1}</textarea>`,
      `<div hidden>${h1}</div>`,
      `<div inert>${h1}</div>`,
      `<p title='${h1}'></p>`,
      `<script type="text/plain">${h1}</script>`,
    ]) {
      expect(seoProblems(page.replace(h1, inert), en, "home"), inert).toEqual(["the heading in h1"])
      // Nor is one more there because of them.
      expect(seoProblems(page.replace(h1, h1 + inert), en, "home"), inert).toEqual([])
    }
    const line = `<p class="c">${title}</p>`
    for (const footer of [
      line.replace("<p", "<p hidden"),
      `Another${line}`,
      `<div>${line}</div>`,
      line + line,
    ]) {
      const html = page.replace(line, footer)
      expect(seoProblems(html, en, "home"), footer).toEqual(["the title in the footer"])
    }
    // A drawing has titles of its own, and only the head describes the page.
    const drawing = "<svg><title>Another</title></svg></main>"
    expect(seoProblems(page.replace("</main>", drawing), en, "home")).toEqual([])
    const tag = `<title>${title}</title>`
    const moved = page.replace(tag, "").replace("</main>", `<svg>${tag}</svg></main>`)
    expect(seoProblems(moved, en, "home")).toEqual(["the title in title"])
    const meta = `<meta name="description" content="${description}">`
    const late = page.replace(meta, "").replace("</main>", `${meta}</main>`)
    expect(seoProblems(late, en, "home")).toEqual(["the description in description"])
    // A data script that is not JSON, or that another type of script has, tells nobody the name.
    for (const html of [
      page.replace('"inLanguage":"en"}', '"inLanguage":"en"'),
      page.replace("application/ld+json", "application/json"),
    ]) {
      expect(seoProblems(html, en, "home")).toEqual(["the title in WebSite"])
    }
  })

  it("have the line breaks that HTML has", () => {
    const home = { ...en.home, description: "Invented\r\ntext\rhere", heading: "One\r\ntwo" }
    expect(seoProblems(pageOf(home), { ...en, home }, "home")).toEqual([])
  })

  it("are only the name of the site in a page that has a title of its own", () => {
    const about = pageOf(
      { heading: "About", title: "About", description: "Of this page" },
      {
        places: {
          "the title in og:site_name": en.home.title,
          "the title in the footer": en.home.title,
        },
      }
    ).replace(/<script type="application\/ld\+json">.*?<\/script>/, "")
    expect(seoProblems(about, en, "about")).toEqual([])
    // Only a home has a WebSite to prove.
    const broken = '<script type="application/ld+json">{"@type":"Person"</script></head>'
    expect(seoProblems(about.replace("</head>", broken), en, "about")).toEqual([])
    expect(seoProblems(about, portuguese, "about")).toEqual([
      "the title in og:site_name",
      "the title in the footer",
    ])
  })

  it("are never in what is said of them", () => {
    const said = seoProblems(pageOf(other.en.home), en, "home").join()
    expect(said).not.toContain("Invented")
  })
})

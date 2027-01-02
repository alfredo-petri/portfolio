import { describe, expect, it } from "vitest"

import { pathsIn, unpublishedParts } from "./published.ts"

const SITE = "https://example.com"
const PUBLISHED = ["/", "/pt-br", "/_astro/a.css"]
const partsOf = (html: string) => unpublishedParts(html, SITE, (path) => PUBLISHED.includes(path))
/** A home as the build writes it, which may say anything. */
const pageOf = (text = "Invented", body = "", head = "") =>
  [
    `<html><head><title>${text}</title><meta name="description" content="${text}">`,
    `<link rel="canonical" href="${SITE}/pt-br"><link rel="alternate" hreflang="en" href="${SITE}/">`,
    `<link rel="stylesheet" href="/_astro/a.css"><meta property="og:url" content="${SITE}/">`,
    `<script type="application/ld+json">{"@context":"https://schema.org","name":${JSON.stringify(text).replaceAll("<", "\\u003c")},"url":"${SITE}/"}</script>${head}</head>`,
    `<body><a href="#main">Skip</a><nav><a href="/">Home</a></nav><a href="/pt-br">Português</a>`,
    `<main id="main"><h1>${text}</h1>${body}</main><footer><p>${text}</p></footer></body></html>`,
  ].join("")

describe("paths of the site in a page", () => {
  it("are the real destinations, and none of another site or of a text", () => {
    const more = '<a href="https://example.org/a">a</a><img src="/b.png?c=1"><p>/d</p>'
    expect(new Set(pathsIn(pageOf("/e", more), SITE))).toEqual(
      new Set(["/", "/pt-br", "/_astro/a.css", "/b.png"])
    )
  })
})

describe("parts of a page that its build does not publish (CA-04, CA-05)", () => {
  it("are none when the texts only mention other pages, or write what a tag is", () => {
    for (const text of [
      "Projects, blog, contact and about",
      "Sobre, projetos, blog e contato em /pt-br/sobre",
      "https://example.com/blog",
      "&lt;form&gt; &lt;article&gt; &lt;a href='/about'&gt; Content-Security-Policy rum-client",
    ]) {
      expect(partsOf(pageOf(text)), text).toEqual([])
    }
    const inert = `<!-- <a href="/blog">a</a> --><p title='<a href="/blog">'>a</p>`
    expect(partsOf(pageOf("Invented", inert))).toEqual([])
  })

  it("are found by the element that has them, wherever they lead", () => {
    const text = "Projects and blog"
    for (const [body, part] of [
      ['<a href="/blog">Secret</a>', "a href"],
      [`<a href="${SITE}/projects">Secret</a>`, "a href"],
      ['<a href="/pt-br/contato#a">Secret</a>', "a href"],
      ['<a href="about?a=1">Secret</a>', "a href"],
      ['<div hidden><a href="/blog/secret">Secret</a></div>', "a href"],
      ['<a href="https://example.org/">Secret</a>', "a href"],
      ['<a href="mailto:secret@example.com">Secret</a>', "a href"],
      ['<a href="https://">Secret</a>', "a href"],
      ['<map><area href="/blog"></map>', "area href"],
      ['<svg><a href="/blog"><text>Secret</text></a></svg>', "a href"],
      ['<button formaction="/contact">Secret</button>', "button formaction"],
      ['<iframe src="/blog"></iframe>', "iframe src"],
      ['<img src="/_astro/secret.png">', "img src"],
      ["<form></form>", "form"],
      ["<article>Secret</article>", "article"],
      ['<script type="application/ld+json">{"a":[{"url":"/blog"}]}</script>', "data url"],
      [
        '<script type="application/ld+json">{"sameAs":["https://example.org/a"]}</script>',
        "data sameAs",
      ],
    ] as const) {
      expect(partsOf(pageOf(text, body)), body).toEqual([part])
    }
    for (const [head, part] of [
      [`<link rel="alternate" hreflang="x" href="${SITE}/about">`, "link href"],
      [`<meta property="og:url" content="${SITE}/blog">`, "meta og:url"],
      ['<meta http-equiv="refresh" content="0; url=/blog">', "meta refresh"],
      ['<meta http-equiv="content-security-policy" content="a">', "meta content-security-policy"],
      ['<script type="module" src="/_astro/rum-client.0.js"></script>', "script src"],
    ] as const) {
      expect(partsOf(pageOf(text, "", head)), head).toEqual([part])
    }
    // The control of the destinations: with nothing published, each one of the page is told.
    expect(unpublishedParts(pageOf(), SITE, () => false)).toEqual([
      ...["link href", "link href", "link href", "meta og:url", "data url"],
      ...["a href", "a href", "a href"],
    ])
  })
})

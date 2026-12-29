import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { PAGES_FILE, readPages, serializePages } from "./pages"
import { sitemap } from "./sitemap"

const NONE = { home: {}, about: {}, experience: {}, projects: {}, blog: {}, contact: {} }
const HOME = { en: "/", "pt-BR": "/pt-br" }

const SITE = new URL("https://alfredopetri.dev.br")

const entriesOf = (xml: string) =>
  [...xml.matchAll(/<url><loc>([^<]*)<\/loc>(.*?)<\/url>/g)].map(([, loc, rest]) => [
    loc,
    [...(rest ?? "").matchAll(/hreflang="([^"]*)" href="([^"]*)"/g)].map(([, lang, href]) => [
      lang,
      href,
    ]),
  ])

describe("sitemap from the published pages (CA-17)", () => {
  it("pairs different paths of the same page and leaves out what is not published", () => {
    const pages = { ...NONE, home: HOME, about: { en: "/about", "pt-BR": "/pt-br/sobre" } }
    const homes = [
      ["en", "https://alfredopetri.dev.br/"],
      ["pt-BR", "https://alfredopetri.dev.br/pt-br"],
    ]
    const abouts = [
      ["en", "https://alfredopetri.dev.br/about"],
      ["pt-BR", "https://alfredopetri.dev.br/pt-br/sobre"],
    ]
    expect(entriesOf(sitemap(SITE, pages))).toEqual([
      ["https://alfredopetri.dev.br/", homes],
      ["https://alfredopetri.dev.br/pt-br", homes],
      ["https://alfredopetri.dev.br/about", abouts],
      ["https://alfredopetri.dev.br/pt-br/sobre", abouts],
    ])
  })

  it("lists a page of a single language without alternates", () => {
    expect(entriesOf(sitemap(SITE, { ...NONE, about: { "pt-BR": "/pt-br/sobre" } }))).toEqual([
      ["https://alfredopetri.dev.br/pt-br/sobre", []],
    ])
  })
})

describe("list of pages written by the build (RX3)", () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "web-pages-"))
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  const write = (text: string) => writeFileSync(join(directory, PAGES_FILE), text)

  it("reads back the pages that the build wrote", () => {
    const pages = { ...NONE, home: HOME, about: { en: "/about" } }
    write(serializePages(pages))
    expect(readPages(directory)).toEqual(pages)
  })

  it("accepts every registered path under its own page and language", () => {
    const all = {
      home: HOME,
      about: { en: "/about", "pt-BR": "/pt-br/sobre" },
      experience: { en: "/experience", "pt-BR": "/pt-br/experiencia" },
      projects: { en: "/projects", "pt-BR": "/pt-br/projetos" },
      blog: { en: "/blog", "pt-BR": "/pt-br/blog" },
      contact: { en: "/contact", "pt-BR": "/pt-br/contato" },
    }
    write(serializePages(all))
    expect(readPages(directory)).toEqual(all)
  })

  it.each([
    ["only English", { en: "/about" }],
    ["only Portuguese", { "pt-BR": "/pt-br/sobre" }],
    ["no language", {}],
  ])("accepts a page with %s", (_name, about) => {
    const pages = { ...NONE, home: HOME, about }
    write(serializePages(pages))
    expect(readPages(directory)).toEqual(pages)
  })

  it.each([
    ["the path of another page and language", { home: { ...HOME, en: "/pt-br/sobre" } }],
    ["the languages of the home swapped", { home: { en: "/pt-br", "pt-BR": "/" } }],
    ["the languages of a page swapped", { about: { en: "/pt-br/sobre", "pt-BR": "/about" } }],
    ["the path of another page", { about: { en: "/projects" } }],
    ["the home under another page", { about: { en: "/" } }],
    ["a trailing slash", { about: { en: "/about/" } }],
    ["the index file", { home: { ...HOME, en: "/index.html" } }],
    ["another case", { home: { ...HOME, "pt-BR": "/pt-BR" } }],
    ["an encoded path", { about: { en: "/%61bout" } }],
    ["a relative segment", { about: { en: "/x/../about" } }],
    ["a query", { about: { en: "/about?x=1" } }],
    ["an unregistered path", { about: { en: "/about-me" } }],
    ["a post in place of the blog", { blog: { en: "/blog/example" } }],
    ["a null path", { about: { en: null } }],
    ["one home missing", { home: { en: "/" } }],
  ])("refuses to start with %s", (_name, changed) => {
    write(JSON.stringify({ ...NONE, home: HOME, ...changed }))
    expect(() => readPages(directory)).toThrow("Invalid dist/server/pages.json")
  })

  it.each([
    ["that is missing", undefined],
    ["that is truncated", '{"home":{"en":"/"'],
    ["without the homes", JSON.stringify(NONE)],
    ["without a route", JSON.stringify({ ...NONE, home: HOME, about: undefined })],
    ["with an unknown language", JSON.stringify({ ...NONE, home: { ...HOME, es: "/es" } })],
    ["with an address", JSON.stringify({ ...NONE, home: { ...HOME, en: "https://example.com/" } })],
    ["with another host", JSON.stringify({ ...NONE, home: { ...HOME, en: "//example.com/" } })],
  ])("refuses to start with a list %s", (_name, text) => {
    if (text !== undefined) write(text)
    expect(() => readPages(directory)).toThrow("Invalid dist/server/pages.json")
  })
})

import { describe, expect, it } from "vitest"

import {
  alternates,
  DEFAULT_LOCALE,
  isLocale,
  localeFromPath,
  localizePath,
  localizePostPath,
  postEquivalents,
} from "./routes"

const SITE = new URL("https://alfredopetri.dev.br")

describe("routes", () => {
  it("serves English without a prefix and Portuguese under /pt-br", () => {
    expect(DEFAULT_LOCALE).toBe("en")
    expect(localizePath("home", "en")).toBe("/")
    expect(localizePath("home", "pt-BR")).toBe("/pt-br")
  })

  it.each([
    ["about", "/about", "/pt-br/sobre"],
    ["experience", "/experience", "/pt-br/experiencia"],
    ["projects", "/projects", "/pt-br/projetos"],
    ["blog", "/blog", "/pt-br/blog"],
    ["contact", "/contact", "/pt-br/contato"],
  ] as const)("resolves the %s page by ID in each language", (id, en, ptBR) => {
    expect(localizePath(id, "en")).toBe(en)
    expect(localizePath(id, "pt-BR")).toBe(ptBR)
  })

  it("places a post under the blog of its language", () => {
    expect(localizePostPath("example-title", "en")).toBe("/blog/example-title")
    expect(localizePostPath("titulo-de-exemplo", "pt-BR")).toBe("/pt-br/blog/titulo-de-exemplo")
  })

  it("lists reciprocal absolute alternates with x-default on the English page", () => {
    expect(alternates({ en: "/about", "pt-BR": "/pt-br/sobre" }, SITE)).toEqual([
      { hreflang: "en", href: "https://alfredopetri.dev.br/about" },
      { hreflang: "pt-BR", href: "https://alfredopetri.dev.br/pt-br/sobre" },
      { hreflang: "x-default", href: "https://alfredopetri.dev.br/about" },
    ])
  })

  it("omits the Portuguese alternate when a page exists only in English", () => {
    expect(alternates({ en: "/" }, SITE)).toEqual([
      { hreflang: "en", href: "https://alfredopetri.dev.br/" },
      { hreflang: "x-default", href: "https://alfredopetri.dev.br/" },
    ])
  })

  it("omits x-default when a page exists only in Portuguese", () => {
    expect(alternates({ "pt-BR": "/pt-br/sobre" }, SITE)).toEqual([
      { hreflang: "pt-BR", href: "https://alfredopetri.dev.br/pt-br/sobre" },
    ])
  })

  it("lists no alternate for a page without a published version", () => {
    expect(alternates({}, SITE)).toEqual([])
  })

  it("pairs a post through its ID, even with different slugs", () => {
    const both = { id: "post-1", slugs: { en: "queues", "pt-BR": "filas" } }
    expect(postEquivalents(both)).toEqual({ en: "/blog/queues", "pt-BR": "/pt-br/blog/filas" })
    expect(postEquivalents({ id: "post-2", slugs: { "pt-BR": "queues" } })).toEqual({
      "pt-BR": "/pt-br/blog/queues",
    })
  })

  it("does not accept the URL segment as a locale identifier", () => {
    expect(isLocale("pt-BR")).toBe(true)
    expect(isLocale("pt-br")).toBe(false)
  })

  it("derives the locale from the URL prefix only", () => {
    expect(localeFromPath("/")).toBe("en")
    expect(localeFromPath("/pt-br")).toBe("pt-BR")
    expect(localeFromPath("/pt-br/sobre")).toBe("pt-BR")
    expect(localeFromPath("/pt-brx")).toBe("en")
  })
})

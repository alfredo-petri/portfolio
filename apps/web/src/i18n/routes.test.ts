import { describe, expect, it } from "vitest"

import { alternates, DEFAULT_LOCALE, isLocale, localeFromPath, localizePath } from "./routes"

const SITE = new URL("https://alfredopetri.dev.br")

describe("routes", () => {
  it("serves English without a prefix and Portuguese under /pt-br", () => {
    expect(DEFAULT_LOCALE).toBe("en")
    expect(localizePath("home", "en")).toBe("/")
    expect(localizePath("home", "pt-BR")).toBe("/pt-br")
  })

  it("lists reciprocal absolute alternates with x-default on the English page", () => {
    expect(alternates("home", SITE)).toEqual([
      { hreflang: "en", href: "https://alfredopetri.dev.br/" },
      { hreflang: "pt-BR", href: "https://alfredopetri.dev.br/pt-br" },
      { hreflang: "x-default", href: "https://alfredopetri.dev.br/" },
    ])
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

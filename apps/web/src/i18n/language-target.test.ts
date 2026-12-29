import { describe, expect, it } from "vitest"

import { languageTarget } from "./language-target"

describe("language switcher target (RG3)", () => {
  it("leads to the equivalent page when it is published", () => {
    const equivalents = { en: "/about", "pt-BR": "/pt-br/sobre" }
    expect(languageTarget("en", equivalents)).toEqual({
      locale: "pt-BR",
      href: "/pt-br/sobre",
      exit: undefined,
      untranslated: false,
    })
    expect(languageTarget("pt-BR", equivalents)).toMatchObject({ locale: "en", href: "/about" })
  })

  it("leads a published page without a translation to the other home and warns about it", () => {
    expect(languageTarget("en", { en: "/about" })).toEqual({
      locale: "pt-BR",
      href: "/pt-br",
      exit: "home",
      untranslated: true,
    })
  })

  it("leads a post without a translation to the other blog list", () => {
    expect(languageTarget("pt-BR", { "pt-BR": "/pt-br/blog/filas" }, "blog")).toEqual({
      locale: "en",
      href: "/blog",
      exit: "blog",
      untranslated: true,
    })
  })

  it("does not claim that a translation is missing when this page is not published either", () => {
    expect(languageTarget("en", {}, "blog")).toMatchObject({
      href: "/pt-br/blog",
      untranslated: false,
    })
    expect(languageTarget("en", { "pt-BR": "/pt-br/blog/filas" }, "blog")).toMatchObject({
      href: "/pt-br/blog/filas",
      untranslated: false,
    })
  })
})

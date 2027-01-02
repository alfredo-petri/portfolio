import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

import { openSeoFiles } from "../site/seo-origin"
import { readSeo } from "../site/seo-texts"
import { MESSAGES, t } from "./messages"

const leaves = (value: unknown, prefix = ""): [string, unknown][] =>
  typeof value === "object" && value !== null
    ? Object.entries(value).flatMap(([key, child]) =>
        leaves(child, prefix ? `${prefix}.${key}` : key)
      )
    : [[prefix, value]]

describe("message catalogs", () => {
  it("have the same keys in both languages", () => {
    const keys = (locale: keyof typeof MESSAGES) => leaves(MESSAGES[locale]).map(([key]) => key)
    expect(keys("pt-BR")).toEqual(keys("en"))
  })

  it("have no empty values", () => {
    for (const locale of ["en", "pt-BR"] as const) {
      for (const [key, value] of leaves(MESSAGES[locale])) {
        expect(typeof value === "string" && value.trim().length > 0, `${locale}:${key}`).toBe(true)
      }
    }
  })

  it("resolves a key in the requested language", () => {
    expect(t("en", "nav.projects")).toBe("Projects")
    expect(t("pt-BR", "nav.projects")).toBe("Projetos")
  })

  it("keeps the prototype heading in both languages", () => {
    // It is a text of the site, with the ones of its SEO, and each language has its own. A failure only says
    // which one is wrong: neither what it is nor whether a word of the interface is the same.
    const seo = readSeo(openSeoFiles(resolve(import.meta.dirname, "../../seo")))
    for (const locale of ["en", "pt-BR"] as const) {
      const { heading } = seo[locale].home
      expect(typeof heading === "string" && heading.trim() !== "", locale).toBe(true)
      const keys = leaves(MESSAGES[locale]).map(([key]) => key)
      for (const key of ["home.heading", "metadata.title", "metadata.description"]) {
        expect(keys.includes(key), `${locale}:${key}`).toBe(false)
      }
    }
  })
})

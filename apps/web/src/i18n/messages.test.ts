import { describe, expect, it } from "vitest"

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
    expect(t("en", "home.heading")).toBe("Alfredo - Portfolio")
    expect(t("pt-BR", "home.heading")).toBe("Alfredo - Portfolio")
  })
})

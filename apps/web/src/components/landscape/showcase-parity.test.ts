// The provisional pages of `showcase/` and the Astro pages have their own copies of the scenes, as no
// image receives that folder. Delete this file with `showcase/` (P4d of Spec 005).
import { readdirSync, readFileSync } from "node:fs"

import { expect, it } from "vitest"

const OWN = new URL("./", import.meta.url)
const SHOWCASE = new URL("../../../../../showcase/", import.meta.url)

const drawingsIn = (folder: URL) => {
  const scenes = new URL("scenes/", folder)
  return Object.fromEntries(
    readdirSync(scenes)
      .sort()
      .map((name) => [name, readFileSync(new URL(name, scenes), "utf8")])
  )
}

/** Each rule of the scenes as one line, with its media query and in the order of the file. */
const sceneRules = (source: string, media = ""): string[] =>
  [...source.matchAll(/([^{};]+)\{((?:[^{}]|\{[^{}]*\})*)\}/g)].flatMap(
    ([, head = "", body = ""]) => {
      const prelude = head.trim()
      if (prelude.startsWith("@")) return sceneRules(body, `${prelude} `)
      const rule = `${media}${prelude} { ${body.trim().replace(/\s+/g, " ")} }`
      return prelude.includes(".alpine-scene") ? [rule] : []
    }
  )

const rulesOf = (file: URL) =>
  sceneRules(readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, ""))

it("draws the same scenes as the provisional pages", () => {
  const own = drawingsIn(OWN)
  expect(Object.keys(own)).toHaveLength(5)
  expect(own).toEqual(drawingsIn(SHOWCASE))
})

it("places and colors the scenes as the provisional pages do", () => {
  // Only the mark of the theme differs. The composition of Contact comes with its page.
  const expected = rulesOf(new URL("style.css", SHOWCASE))
    .filter((rule) => !rule.includes('[data-page="contact"]'))
    .map((rule) =>
      rule
        .replace(':root[data-theme="dark"]', ".dark")
        .replace(':root:not([data-theme="light"])', ":root:not([data-theme-preference])")
    )
  expect(expected.length).toBeGreaterThan(0)
  expect(rulesOf(new URL("landscape.css", OWN))).toEqual(expected)
})

import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { parseContent } from "@/content/schema"
import { emptyContent, experienceItem } from "@/test/content"
import { type RenderedPage, renderPage } from "@/test/render"

import Landscape from "./Landscape.astro"

const SCENES = ["home", "experience", "projects", "contact"] as const

type Scene = (typeof SCENES)[number]

const render = (scene: Scene) => renderPage(Landscape, "/", { scene })

const attributesOf = async (scene: Scene) =>
  [...(await render(scene)).querySelectorAll("*")].flatMap((element) =>
    [...element.attributes].map(({ name, value }) => ({ name, value: value ?? "" }))
  )

const idsOf = async (scene: Scene) =>
  (await attributesOf(scene)).filter(({ name }) => name === "id").map(({ value }) => value)

const captures = (source: string, pattern: RegExp): string[] =>
  [...source.matchAll(pattern)].flatMap(([, value]) => (value === undefined ? [] : [value]))

type Rule = { media: string; selector: string; body: string }

const rulesIn = (source: string, media = ""): Rule[] =>
  [...source.matchAll(/([^{}]+)\{((?:[^{}]|\{[^{}]*\})*)\}/g)].flatMap(
    ([, head = "", body = ""]) => {
      const prelude = head.trim()
      if (prelude.startsWith("@media")) return rulesIn(body, prelude.slice("@media".length).trim())
      return prelude.startsWith("@") ? [] : [{ media, selector: prelude, body }]
    }
  )

const RULES = rulesIn(
  readFileSync(new URL("./landscape.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
)

/** A narrow screen with scripting enabled, even when the theme script itself never ran. */
const mediaMatches = (media: string, systemDark: boolean): boolean => {
  const features = new Map([
    ["(prefers-color-scheme: dark)", systemDark],
    ["(scripting: none)", false],
    ["(min-width: 30rem)", false],
    ["(prefers-reduced-motion: no-preference)", true],
    ["print", false],
  ])
  return media.split(" and ").every((feature) => {
    const matches = features.get(feature)
    if (matches === undefined) throw new Error(`Unknown media feature: ${feature}`)
    return matches
  })
}

/** What the stylesheet gives to the rendered drawing: later rules win, whatever the specificity. */
const styleOf = (document: RenderedPage, systemDark = false) => {
  const drawing = document.querySelector("svg")
  return new Map(
    RULES.filter(
      ({ media, selector }) =>
        (media === "" || mediaMatches(media, systemDark)) && drawing?.matches(selector)
    ).flatMap(({ body }) =>
      body
        .split(";")
        .filter((declaration) => declaration.includes(":"))
        .map((declaration): [string, string] => {
          const colon = declaration.indexOf(":")
          return [declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim()]
        })
    )
  )
}

const phaseOf = (style: ReadonlyMap<string, string>) => {
  const sides = [style.get("--alpine-day"), style.get("--alpine-night")]
  if (sides[0] === "initial" && sides[1] === "") return "day"
  if (sides[0] === "" && sides[1] === "initial") return "night"
  return "no phase"
}

describe("landscape (RA7)", () => {
  it.each(SCENES)("draws only the %s scene, hidden from assistive technology", async (scene) => {
    const document = await render(scene)
    const drawings = [...document.querySelectorAll("svg")]
    expect(drawings.map((drawing) => drawing.getAttribute("data-scene"))).toEqual([scene])
    expect(drawings[0]?.getAttribute("aria-hidden")).toBe("true")
    expect(drawings[0]?.getAttribute("focusable")).toBe("false")
    expect(document.body.textContent?.trim()).toBe("")
    expect(document.querySelector("a, button, title, desc, [tabindex], [role]")).toBeNull()
  })

  it.each(SCENES)("needs no script, inline style or other file in %s", async (scene) => {
    const document = await render(scene)
    expect(document.querySelector("script, style, image, img, foreignObject")).toBeNull()
    const attributes = await attributesOf(scene)
    expect(attributes.filter(({ name }) => /^(?:on|style$|src)/.test(name))).toEqual([])
    const targets = attributes.flatMap(({ name, value }) =>
      name.endsWith("href") ? [value] : captures(value, /url\(([^)]*)\)/g)
    )
    expect(targets.filter((target) => !target.startsWith("#"))).toEqual([])
  })

  it.each(SCENES)("finds every shape that %s reuses in its own drawing", async (scene) => {
    const ids = await idsOf(scene)
    const targets = (await attributesOf(scene)).flatMap(({ name, value }) =>
      name === "href" ? [value.slice(1)] : captures(value, /url\(#([^)]*)\)/g)
    )
    expect(targets.length).toBeGreaterThan(0)
    expect(targets.filter((target) => !ids.includes(target))).toEqual([])
  })

  it("never repeats an ID, even across scenes", async () => {
    const ids = (await Promise.all(SCENES.map(idsOf))).flat()
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("uses only IDs that an anchor of the content cannot have", async () => {
    const accepts = (id: string) => {
      try {
        parseContent(
          { ...emptyContent(), experience: [experienceItem({ id })] },
          new Date("2026-06-15T12:00:00Z")
        )
        return true
      } catch {
        return false
      }
    }
    expect(accepts("example-company")).toBe(true)
    const ids = (await Promise.all(SCENES.map(idsOf))).flat()
    expect(ids.filter(accepts)).toEqual([])
  })

  it.each(SCENES)("gets from the stylesheet the space and every color of %s", async (scene) => {
    const style = styleOf(await render(scene))
    expect(phaseOf(style)).toBe("day")
    expect(style.has("aspect-ratio")).toBe(true)
    const required = [...style.values()].flatMap((value) =>
      captures(value, /var\((--[a-z0-9-]+)\)/g)
    )
    expect(required.filter((name) => !style.has(name))).toEqual([])

    const painted = (await attributesOf(scene)).filter(
      ({ name, value }) => /^(?:fill|stop-color)$/.test(name) && !value.startsWith("url(#")
    )
    expect(painted.length).toBeGreaterThan(0)
    const pair = /^var\(--alpine-day, #[0-9a-f]{6}\) var\(--alpine-night, #[0-9a-f]{6}\)$/
    const unpaired = painted.filter(({ value }) => {
      const [color = ""] = captures(value, /^var\((--[a-z0-9-]+)\)$/g)
      return !pair.test(style.get(color) ?? "")
    })
    expect(unpaired).toEqual([])
  })

  it.each([
    { system: "dark", preference: null, root: "", phase: "night" },
    { system: "light", preference: null, root: "", phase: "day" },
    { system: "dark", preference: "light", root: "", phase: "day" },
    { system: "light", preference: "dark", root: "dark", phase: "night" },
    { system: "dark", preference: "system", root: "dark", phase: "night" },
    { system: "light", preference: "system", root: "", phase: "day" },
  ])(
    "shows the $phase with the system in $system and the preference $preference",
    async ({ system, preference, root, phase }) => {
      const document = await render("home")
      document.documentElement.className = root
      if (preference) document.documentElement.setAttribute("data-theme-preference", preference)
      expect(phaseOf(styleOf(document, system === "dark"))).toBe(phase)
    }
  )
})

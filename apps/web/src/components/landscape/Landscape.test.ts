import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { type RenderedPage, renderPage } from "@/test/render"

import Landscape from "./Landscape.astro"

const SCENES = ["home", "about", "experience", "projects", "contact"] as const

type Scene = (typeof SCENES)[number]

const render = (scene: Scene) => renderPage(Landscape, "/", { scene })

const attributesOf = (document: RenderedPage) =>
  [...document.querySelectorAll("svg, svg *")].flatMap((element) =>
    [...element.attributes].map(({ name, value }) => ({ name, value: value ?? "" }))
  )

const captures = (source: string, pattern: RegExp): string[] =>
  [...source.matchAll(pattern)].flatMap(([, value]) => (value === undefined ? [] : [value]))

type Rule = { media: string; selector: string; body: string }

const rulesIn = (source: string, media = ""): Rule[] =>
  [...source.matchAll(/([^{}]+)\{((?:[^{}]|\{[^{}]*\})*)\}/g)].flatMap(
    ([, head = "", body = ""]) => {
      const prelude = head.trim()
      return prelude.startsWith("@media")
        ? rulesIn(body, prelude.slice("@media".length).trim())
        : [{ media, selector: prelude, body }]
    }
  )

const css = readFileSync(new URL("./landscape.css", import.meta.url), "utf8")
const RULES = rulesIn(css.replace(/\/\*[\s\S]*?\*\//g, ""))

type Viewer = { systemDark?: boolean; wide?: boolean; print?: boolean }

const matchesMedia = (media: string, { systemDark, wide, print }: Viewer): boolean => {
  const states = new Map([
    ["", true],
    ["(prefers-color-scheme: dark)", systemDark ?? false],
    ["(min-width: 30rem)", wide ?? false],
    ["print", print ?? false],
  ])
  const state = states.get(media)
  if (state === undefined) throw new Error(`Unknown media query: ${media}`)
  return state
}

/** What the stylesheet gives to the rendered drawing: later rules win, whatever the specificity. */
const styleOf = (document: RenderedPage, viewer: Viewer = {}) => {
  const drawing = document.querySelector("svg")
  return new Map(
    RULES.filter(
      ({ media, selector }) => matchesMedia(media, viewer) && drawing?.matches(selector)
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
  const sides = [style.get("--alpine-day"), style.get("--alpine-night")].join("/")
  return { "initial/": "day", "/initial": "night" }[sides] ?? "none"
}

describe("landscape (RA7)", () => {
  it.each(SCENES)("draws only the %s scene, out of the reading", async (scene) => {
    const document = await render(scene)
    const drawings = [...document.querySelectorAll("svg")]
    expect(drawings.map((drawing) => drawing.getAttribute("data-scene"))).toEqual([scene])
    expect(drawings[0]?.getAttribute("aria-hidden")).toBe("true")
    expect(drawings[0]?.getAttribute("focusable")).toBe("false")
    expect(document.body.textContent?.trim()).toBe("")
  })

  it.each(SCENES)("keeps %s inert, without markers and without other files", async (scene) => {
    const document = await render(scene)
    const shapes = new Set(
      [...document.querySelectorAll("svg *")].map(({ tagName }) => tagName.toLowerCase())
    )
    const allowed = ["defs", "g", "path", "use", "lineargradient", "stop", "clippath"]
    expect([...shapes].filter((shape) => !allowed.includes(shape))).toEqual([])

    const attributes = attributesOf(document)
    expect(attributes.filter(({ name }) => /^(?:on|style$|src|tabindex$)/.test(name))).toEqual([])
    expect(attributes.filter(({ value }) => /\/\/|marker/i.test(value))).toEqual([])
  })

  it.each(SCENES)("reuses in %s only the shapes of its own drawing", async (scene) => {
    const attributes = attributesOf(await render(scene))
    const ids = attributes.filter(({ name }) => name === "id").map(({ value }) => value)
    // The prefix keeps the IDs apart from the anchors, the controls and the other scenes.
    expect(ids.filter((id) => !id.startsWith(`alpine-${scene}-`))).toEqual([])
    expect(new Set(ids).size).toBe(ids.length)

    const targets = attributes.flatMap(({ name, value }) =>
      name === "href" ? [value] : captures(value, /url\(([^)]*)\)/g)
    )
    expect(targets.length).toBeGreaterThan(0)
    expect(targets.filter((target) => !ids.includes(target.replace(/^#/, "")))).toEqual([])
  })

  it.each(SCENES)("gets from the stylesheet the space and every color of %s", async (scene) => {
    const document = await render(scene)
    for (const wide of [false, true]) {
      const style = styleOf(document, { wide })
      expect(["width", "aspect-ratio"].filter((name) => !style.has(name))).toEqual([])
      expect(style.get("display")).not.toBe("none")
      const required = [...style.values()].flatMap((value) =>
        captures(value, /var\((--[a-z0-9-]+)\)/g)
      )
      expect(required.filter((name) => !style.has(name))).toEqual([])
    }

    const style = styleOf(document)
    const painted = attributesOf(document).filter(
      ({ name, value }) => /^(?:fill|stroke|stop-color)$/.test(name) && !value.startsWith("url(#")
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
      expect(phaseOf(styleOf(document, { systemDark: system === "dark" }))).toBe(phase)
    }
  )

  it("leaves the drawing out of print", async () => {
    expect(styleOf(await render("home"), { print: true }).get("display")).toBe("none")
  })
})

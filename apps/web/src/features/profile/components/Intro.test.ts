import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { profileText } from "@/test/content"
import { type RenderedPage, renderPage } from "@/test/render"

import Intro from "./Intro.astro"

const FALLBACK = "Fictional fallback title"

const intro = (profile: Record<string, unknown> | null) =>
  renderPage(Intro, "/", { profile, fallbackTitle: FALLBACK })

const textsOf = (document: RenderedPage, selector: string) =>
  [...document.querySelectorAll(selector)].map((element) => element.textContent?.trim())

describe("presentation of the home (RH1, CA-08)", () => {
  it("needs only the headline and the introduction", async () => {
    const document = await intro(profileText())
    expect(textsOf(document, "h1")).toEqual(["Example headline"])
    expect(textsOf(document, "p")).toEqual(["Example introduction."])
    expect(document.querySelectorAll("h2, h3, ul, img, a")).toHaveLength(0)
  })

  it("leaves the other profile texts to their own sections", async () => {
    const document = await intro(
      profileText({ biography: ["Example biography."], specialties: ["Example specialty"] })
    )
    expect(textsOf(document, "h1")).toEqual(["Example headline"])
    expect(textsOf(document, "p")).toEqual(["Example introduction."])
    expect(document.body.textContent).not.toMatch(/biography|specialty|Fictional fallback/)
  })

  it("keeps only the given title without a profile (RG7)", async () => {
    const document = await intro(null)
    const elements = [...document.body.querySelectorAll(":not(style)")]
    expect(elements.map(({ tagName }) => tagName)).toEqual(["H1"])
    expect(textsOf(document, "h1")).toEqual([FALLBACK])
  })

  it("shows markup in the content as text", async () => {
    const headline = "Example <b>headline</b> & more"
    const document = await intro(profileText({ headline }))
    expect(textsOf(document, "h1")).toEqual([headline])
    expect(document.querySelector("b")).toBeNull()
  })
})

describe("alpine scene (RA7, CA-34)", () => {
  it("is a single decoration, after the texts and out of the way of focus and pointer", async () => {
    const document = await intro(profileText())
    const scenes = document.querySelectorAll("svg")
    expect(scenes).toHaveLength(1)
    const scene = scenes[0]
    expect(scene?.getAttribute("aria-hidden")).toBe("true")
    expect(scene?.getAttribute("focusable")).toBe("false")
    expect(scene?.classList.contains("pointer-events-none")).toBe(true)
    expect(scene?.querySelectorAll("title, desc, text, a, image, [id], [tabindex]")).toHaveLength(0)
    expect(scene?.previousElementSibling?.querySelector("h1 + p")).not.toBeNull()
  })

  it("reserves its space before any style arrives", async () => {
    const scene = (await intro(profileText())).querySelector("svg")
    const [, , width, height] = (scene?.getAttribute("viewBox") ?? "").split(" ")
    expect(Number(width)).toBeGreaterThan(0)
    expect(scene?.getAttribute("width")).toBe(width)
    expect(scene?.getAttribute("height")).toBe(height)
  })

  it("leads the trail through every stop up to the summit", async () => {
    const document = await intro(profileText())
    const trail = document.querySelector("path.trail")?.getAttribute("d") ?? ""
    const stops = [...document.querySelectorAll("circle.stop")].map(
      (stop) => `${stop.getAttribute("cx")} ${stop.getAttribute("cy")}`
    )
    expect(stops.length).toBeGreaterThan(1)
    for (const stop of stops) expect(trail).toContain(stop)

    const summit = document.querySelector(".summit circle")
    const top = `${summit?.getAttribute("cx")} ${summit?.getAttribute("cy")}`
    expect(trail.endsWith(top)).toBe(true)
    expect(document.querySelector("path.massif")?.getAttribute("d")).toContain(`L${top}`)
  })

  it("needs no script", async () => {
    const document = await intro(profileText())
    expect(document.querySelectorAll("script, astro-island, animate, set")).toHaveLength(0)
  })
})

/** The DOM of the tests has no layout or media queries, so the rules are read from the source. */
describe("movement of the scene (RA6, RA7)", () => {
  const source = readFileSync(new URL("./Intro.astro", import.meta.url), "utf8")
  const style = /<style>([\s\S]*)<\/style>/.exec(source)?.[1] ?? ""
  const allowed =
    /@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n {2}\}/.exec(style)?.[0] ?? ""

  it("moves only for those who did not ask for less movement", () => {
    expect(allowed).toMatch(/\.trail \{\s*animation:/)
    expect(style.replace(allowed, "")).not.toMatch(/animation|transition|stroke-dashoffset/)
    expect(source).not.toMatch(/\banimate-|\btransition-/)
  })

  it("is finite, brief and independent of scrolling", () => {
    expect(allowed).not.toMatch(/infinite|iteration-count|timeline|forwards|both/)
    const seconds = [...allowed.matchAll(/([\d.]+)s\b/g)].map(([, value]) => Number(value))
    expect(seconds.length).toBeGreaterThan(0)
    expect(Math.max(...seconds) * 2).toBeLessThan(5)
  })
})

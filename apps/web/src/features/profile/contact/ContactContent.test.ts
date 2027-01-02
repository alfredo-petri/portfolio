import { describe, expect, it } from "vitest"

import { parseContent } from "@/content/schema"
import { emptyContent, profileText } from "@/test/content"
import { type RenderedPage, renderPage } from "@/test/render"

import ContactContent from "./ContactContent.astro"

const COPY = { heading: "Fictional heading", body: "Fictional body." }
const LABELS = { email: "Fictional mail", linkedin: "Fictional network", github: "Fictional code" }

const EMAIL = { kind: "email", url: "mailto:someone@example.com" }
const LINKEDIN = { kind: "linkedin", url: "https://example.com/in/someone" }
const GITHUB = { kind: "github", url: "https://example.org/someone" }

const contact = (channels: readonly unknown[], props: Record<string, unknown> = {}) =>
  renderPage(ContactContent, "/contact", { copy: COPY, channels, labels: LABELS, ...props })

const textOf = (element: { textContent: string | null } | null) =>
  element?.textContent?.replace(/\s+/g, " ").trim()

const linksOf = (document: RenderedPage) =>
  [...document.querySelectorAll("a")].map((link) => [link.getAttribute("href"), textOf(link)])

describe("direct channels (RC1, CA-19)", () => {
  it("keeps the order and the address of each channel", async () => {
    expect(linksOf(await contact([GITHUB, EMAIL, LINKEDIN]))).toEqual([
      [GITHUB.url, "Fictional code example.org/someone"],
      [EMAIL.url, "Fictional mail someone@example.com"],
      [LINKEDIN.url, "Fictional network example.com/in/someone"],
    ])
  })

  it("adds no channel to the only one received", async () => {
    const document = await contact([EMAIL])
    expect(document.querySelectorAll("li")).toHaveLength(1)
    expect(linksOf(document).map(([href]) => href)).toEqual([EMAIL.url])
  })

  it("names two channels of the same kind differently", async () => {
    const other = { kind: "github", url: "https://example.org/another" }
    const names = linksOf(await contact([GITHUB, other])).map(([, name]) => name)
    expect(names).toEqual([
      "Fictional code example.org/someone",
      "Fictional code example.org/another",
    ])
  })

  it("shows the channels of the site and not the professional links of the profile", async () => {
    const files = emptyContent()
    files.profile = { en: profileText({ professionalLinks: [LINKEDIN] }), "pt-BR": null }
    files.site = { ...files.site, channels: { en: [EMAIL], "pt-BR": null } }
    const { site } = parseContent(files, new Date("2026-01-01T00:00:00Z"))
    const document = await contact(site.channels.en ?? [])
    expect(linksOf(document).map(([href]) => href)).toEqual([EMAIL.url])
  })

  it("renders nothing without channels", async () => {
    const document = await contact([])
    expect(document.querySelectorAll("section, h2, p, ul, a, svg")).toHaveLength(0)
    expect(textOf(document.body)).toBe("")
  })
})

describe("structure (RA1, RA7)", () => {
  it("names the region by a second-level heading and leaves the h1 to the page", async () => {
    const document = await contact([EMAIL])
    expect(document.querySelector("h1")).toBeNull()
    const heading = document.querySelector("h2")
    expect(textOf(heading)).toBe(COPY.heading)
    expect(heading?.id).toBeTruthy()
    expect(document.querySelector("section")?.getAttribute("aria-labelledby")).toBe(heading?.id)
    expect(textOf(document.querySelector("section > p"))).toBe(COPY.body)
  })

  it("shows the copy as text, never as markup", async () => {
    const copy = { heading: "A <em>heading</em>", body: '<a href="https://example.net">body</a>' }
    const document = await contact([EMAIL], { copy })
    expect(document.querySelector("em")).toBeNull()
    expect(textOf(document.querySelector("h2"))).toBe(copy.heading)
    expect(linksOf(document).map(([href]) => href)).toEqual([EMAIL.url])
  })

  it("has no form, control, status or script", async () => {
    const document = await contact([EMAIL, GITHUB])
    expect(
      document.querySelectorAll(
        "form, input, textarea, button, [role], [aria-live], [tabindex], script, astro-island"
      )
    ).toHaveLength(0)
  })

  it("ends with a still decoration that carries no information", async () => {
    const document = await contact([EMAIL])
    const art = document.querySelector("section > svg")
    expect(art?.getAttribute("aria-hidden")).toBe("true")
    expect(art?.getAttribute("focusable")).toBe("false")
    expect(art?.getAttribute("width")).toBeTruthy()
    expect(art?.getAttribute("height")).toBeTruthy()
    expect(art?.previousElementSibling?.tagName).toBe("UL")
    expect(textOf(art)).toBe("")
    expect(art?.querySelectorAll("a, animate, animateMotion, animateTransform")).toHaveLength(0)
    expect(art?.outerHTML).not.toMatch(/animate-|transition/)
  })
})

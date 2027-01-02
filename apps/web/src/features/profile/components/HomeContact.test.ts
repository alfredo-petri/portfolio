import { describe, expect, it } from "vitest"

import { parseContent } from "@/content/schema"
import { emptyContent, profileText } from "@/test/content"
import { type RenderedPage, renderPage } from "@/test/render"

import ContactContent from "./ContactContent.astro"
import HomeContact from "./HomeContact.astro"

const CTA = { label: "Fictional contact", href: "/contact" }
const COPY = { heading: "Fictional heading", body: "Fictional body." }
const LABELS = { email: "Fictional mail", linkedin: "Fictional network", github: "Fictional code" }

const EMAIL = { kind: "email", url: "mailto:someone@example.com" }
const LINKEDIN = { kind: "linkedin", url: "https://example.com/in/someone" }
const GITHUB = { kind: "github", url: "https://example.org/someone" }

const home = (channels: readonly unknown[], props: Record<string, unknown> = {}) =>
  renderPage(HomeContact, "/", {
    channels,
    labels: LABELS,
    ...CTA,
    ...props,
  })

const contact = (channels: readonly unknown[]) =>
  renderPage(ContactContent, "/contact", { copy: COPY, channels, labels: LABELS })

const textOf = (element: { textContent: string | null } | null) =>
  element?.textContent?.replace(/\s+/g, " ").trim()

const linksOf = (document: RenderedPage) =>
  [...document.querySelectorAll("a")].map((link) => [link.getAttribute("href"), textOf(link)])

describe("home contact (RH1, RC1)", () => {
  it("ends with the localized contact CTA and the ordered local channels", async () => {
    const document = await home([GITHUB, EMAIL, LINKEDIN])
    expect(linksOf(document)).toEqual([
      [CTA.href, CTA.label],
      [GITHUB.url, "Fictional code example.org/someone"],
      [EMAIL.url, "Fictional mail someone@example.com"],
      [LINKEDIN.url, "Fictional network example.com/in/someone"],
    ])
    const section = document.querySelector("section")
    expect(section?.getAttribute("aria-labelledby")).toBeTruthy()
    expect(section?.querySelector("a")?.id).toBe(section?.getAttribute("aria-labelledby"))
  })

  it("renders the same channel list as the contact page", async () => {
    const channels = [GITHUB, EMAIL, LINKEDIN]
    const local = await home(channels)
    const page = await contact(channels)
    expect(local.querySelector("section ul")?.outerHTML).toBe(
      page.querySelector("section ul")?.outerHTML
    )
  })

  it("keeps two channels of the same kind apart by the visible address", async () => {
    const other = { kind: "github", url: "https://example.org/another" }
    const names = linksOf(await home([GITHUB, other]))
      .slice(1)
      .map(([, name]) => name)
    expect(names).toEqual([
      "Fictional code example.org/someone",
      "Fictional code example.org/another",
    ])
  })

  it("shows only the site channels, never the professional links of the profile", async () => {
    const files = emptyContent()
    files.profile = { en: profileText({ professionalLinks: [LINKEDIN] }), "pt-BR": null }
    files.site = { ...files.site, channels: { en: [EMAIL], "pt-BR": null } }
    const { site } = parseContent(files, new Date("2026-01-01T00:00:00Z"))
    const document = await home(site.channels.en ?? [])
    expect(
      linksOf(document)
        .slice(1)
        .map(([href]) => href)
    ).toEqual([EMAIL.url])
  })

  it("omits the whole section and CTA without channels", async () => {
    const document = await home([])
    expect(document.querySelectorAll("section, a, ul, li, svg, h1, h2, p")).toHaveLength(0)
    expect(textOf(document.body)).toBe("")
  })

  it("omits the whole section and CTA without a published local destination", async () => {
    for (const href of [undefined, "", "   "]) {
      const document = await home([EMAIL], { href })
      expect(document.querySelectorAll("section, a, ul, li, svg, h1, h2, p")).toHaveLength(0)
      expect(textOf(document.body)).toBe("")
    }
  })

  it("shows the CTA label as text, never as markup", async () => {
    const label = 'A <em>contact</em> <a href="https://example.net">link</a>'
    const document = await home([EMAIL], { label })
    expect(document.querySelector("em")).toBeNull()
    expect(linksOf(document)[0]).toEqual([
      CTA.href,
      'A <em>contact</em> <a href="https://example.net">link</a>',
    ])
  })

  it("borrows no contact title, body, illustration, form or script", async () => {
    const document = await home([EMAIL, GITHUB])
    expect(document.querySelector("h1")).toBeNull()
    expect(document.querySelector("h2")).toBeNull()
    expect(document.querySelectorAll("p, svg, form, input, textarea, button")).toHaveLength(0)
    expect(
      document.querySelectorAll("[role], [aria-live], [tabindex], script, astro-island")
    ).toHaveLength(0)
    expect(textOf(document.querySelector("section"))).not.toContain(COPY.heading)
    expect(textOf(document.querySelector("section"))).not.toContain(COPY.body)
  })
})

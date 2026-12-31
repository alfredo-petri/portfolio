import { describe, expect, it } from "vitest"

import { renderPage } from "@/test/render"

import AboutContent from "./AboutContent.astro"

/** Invented content. No person, company, credential or address here is real. */
const REQUIRED = {
  headline: "Fictional headline for the home",
  introduction: "Fictional introduction for the home.",
  biography: ["First fictional paragraph.", "Second fictional paragraph."],
}

const COMPLETE = {
  ...REQUIRED,
  photo: { key: "site/fictional/portrait.webp", alt: "Fictional portrait description" },
  specialties: ["Fictional specialty A", "Fictional specialty B"],
  credentials: ["Fictional credential A", "Fictional credential B"],
  professionalLinks: [
    { kind: "github", url: "https://example.com/fictional-code" },
    { kind: "email", url: "mailto:fictional@example.org" },
    { kind: "linkedin", url: "https://example.org/fictional-network" },
  ],
}

const LABELS = {
  specialties: "Fictional specialties heading",
  credentials: "Fictional credentials heading",
  professionalLinks: "Fictional links heading",
  channels: {
    email: "Fictional email name",
    linkedin: "Fictional network name",
    github: "Fictional code name",
  },
}

const ORIGIN = "https://media.example.com"

const render = (profile: object, props: object = {}) =>
  renderPage(AboutContent, "/about", { profile, labels: LABELS, mediaOrigin: ORIGIN, ...props })

type Rendered = Awaited<ReturnType<typeof render>>

const textsOf = (document: Rendered, selector: string) =>
  [...document.querySelectorAll(selector)].map((element) => element.textContent.trim())

const sectionsOf = (document: Rendered) =>
  [...document.querySelectorAll("section")].map((section) => {
    const heading = document.getElementById(section.getAttribute("aria-labelledby") ?? "")
    return {
      tag: heading?.tagName,
      name: heading?.textContent.trim(),
      inside: heading !== null && section.contains(heading),
    }
  })

/** Without `aria-label` or `title`, the accessible name of a link is its visible text. */
const linksOf = (document: Rendered) =>
  [...document.querySelectorAll("a")].map((link) => [
    link.getAttribute("href"),
    link.textContent.trim(),
  ])

const emptyElements = (document: Rendered) =>
  [...document.body.querySelectorAll("*")].filter(
    (element) => element.tagName !== "IMG" && element.textContent.trim() === ""
  )

describe("about content (RS1, CA-09)", () => {
  it("writes each biography paragraph in order, in a prose column of at most 72ch", async () => {
    const document = await render(REQUIRED)
    expect(textsOf(document, ".prose > p")).toEqual(REQUIRED.biography)
    expect(document.querySelector(".prose")?.closest(".max-w-\\[72ch\\]")).not.toBeNull()
  })

  it("leaves no heading, list, image, link or empty space for absent optional fields", async () => {
    for (const profile of [
      REQUIRED,
      { ...REQUIRED, specialties: [], credentials: [], professionalLinks: [] },
    ]) {
      const document = await render(profile)
      expect(textsOf(document, "p")).toEqual(REQUIRED.biography)
      expect(document.querySelectorAll("section, h2, ul, img, a")).toHaveLength(0)
      expect(emptyElements(document)).toHaveLength(0)
    }
  })

  it("lists specialties and credentials under their headings, without a page heading", async () => {
    const document = await render(COMPLETE)
    expect(sectionsOf(document)).toEqual(
      [LABELS.specialties, LABELS.credentials, LABELS.professionalLinks].map((name) => ({
        tag: "H2",
        name,
        inside: true,
      }))
    )
    const lists = [...document.querySelectorAll("ul")].map((list) =>
      [...list.querySelectorAll(":scope > li")].map((item) => item.textContent.trim())
    )
    expect(lists.slice(0, 2)).toEqual([COMPLETE.specialties, COMPLETE.credentials])
    expect(document.querySelector("h1")).toBeNull()
    expect(document.body.textContent).not.toContain(REQUIRED.headline)
    expect(document.body.textContent).not.toContain(REQUIRED.introduction)
  })

  it("shows the photo with its description from the given public media origin", async () => {
    const images = (await render(COMPLETE)).querySelectorAll("img")
    expect(images).toHaveLength(1)
    const image = images[0]
    expect(image?.getAttribute("src")).toBe(`${ORIGIN}/site/fictional/portrait.webp`)
    expect(image?.getAttribute("alt")).toBe(COMPLETE.photo.alt)
    expect(image?.getAttribute("width")).toBe("160")
    expect(image?.getAttribute("height")).toBe("160")
    expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer")
  })

  it("omits the photo and its description without a public media origin", async () => {
    for (const mediaOrigin of [undefined, ""]) {
      const document = await render(COMPLETE, { mediaOrigin })
      expect(document.querySelector("img")).toBeNull()
      expect(document.body.innerHTML).not.toContain("portrait")
      expect(emptyElements(document)).toHaveLength(0)
    }
  })

  it("links only the professional links of the profile, in order, with the given names", async () => {
    expect(linksOf(await render(COMPLETE))).toEqual([
      ["https://example.com/fictional-code", LABELS.channels.github],
      ["mailto:fictional@example.org", LABELS.channels.email],
      ["https://example.org/fictional-network", LABELS.channels.linkedin],
    ])
  })

  it("renders nothing without a biography, whatever else the profile has", async () => {
    for (const biography of [undefined, []]) {
      const profile = { ...COMPLETE, biography }
      const document = await render(profile)
      expect(document.body.children).toHaveLength(0)
      expect(document.body.textContent.trim()).toBe("")
    }
  })

  it("follows the theme tokens, shows link focus and needs no JavaScript", async () => {
    const markup = "<script>fictional()</script>"
    const document = await render({ ...COMPLETE, biography: [markup] })
    expect(textsOf(document, ".prose > p")).toEqual([markup])
    expect(document.querySelectorAll("script, astro-island")).toHaveLength(0)
    // The typography plugin has its own grays, which ignore the theme of the site.
    for (const paragraph of document.querySelectorAll(".prose > p"))
      expect(paragraph.classList).toContain("text-foreground")
    for (const link of document.querySelectorAll("a")) {
      expect(link.classList).toContain("text-foreground")
      expect(link.classList).toContain("focus-visible:outline-foreground")
    }
  })
})

describe("professional links that share a name (RS1, CA-34)", () => {
  const renderLinks = (professionalLinks: object[], channels = LABELS.channels) =>
    render({ ...REQUIRED, professionalLinks }, { labels: { ...LABELS, channels } })

  it("adds the address, without mailto:, to two e-mail links", async () => {
    const document = await renderLinks([
      { kind: "email", url: "mailto:first.fictional@example.com" },
      { kind: "email", url: "mailto:second.fictional@example.org" },
    ])
    expect(linksOf(document)).toEqual([
      [
        "mailto:first.fictional@example.com",
        `${LABELS.channels.email} (first.fictional@example.com)`,
      ],
      [
        "mailto:second.fictional@example.org",
        `${LABELS.channels.email} (second.fictional@example.org)`,
      ],
    ])
  })

  it("adds the URL only to the ambiguous links, keeping the order", async () => {
    const document = await renderLinks([
      { kind: "github", url: "https://example.com/fictional-one" },
      { kind: "email", url: "mailto:fictional@example.org" },
      { kind: "github", url: "https://example.com/fictional-two" },
      { kind: "linkedin", url: "https://example.org/fictional-network" },
    ])
    expect(linksOf(document)).toEqual([
      [
        "https://example.com/fictional-one",
        `${LABELS.channels.github} (https://example.com/fictional-one)`,
      ],
      ["mailto:fictional@example.org", LABELS.channels.email],
      [
        "https://example.com/fictional-two",
        `${LABELS.channels.github} (https://example.com/fictional-two)`,
      ],
      ["https://example.org/fictional-network", LABELS.channels.linkedin],
    ])
    for (const link of document.querySelectorAll("a")) {
      expect(link.getAttributeNames().sort()).toEqual(["class", "href"])
      expect(link.children).toHaveLength(0)
    }
  })

  it("tells apart kinds that were given the same label", async () => {
    const channels = {
      email: "Fictional contact",
      linkedin: "Fictional contact",
      github: "Fictional code name",
    }
    const document = await renderLinks(
      [
        { kind: "email", url: "mailto:fictional@example.org" },
        { kind: "github", url: "https://example.com/fictional-code" },
        { kind: "linkedin", url: "https://example.org/fictional-network" },
      ],
      channels
    )
    expect(linksOf(document).map(([, name]) => name)).toEqual([
      "Fictional contact (fictional@example.org)",
      channels.github,
      "Fictional contact (https://example.org/fictional-network)",
    ])
  })

  it("keeps the simple name when the same label leads to the same destination", async () => {
    const link = { kind: "github", url: "https://example.com/fictional-code" }
    expect(linksOf(await renderLinks([link, link]))).toEqual([
      [link.url, LABELS.channels.github],
      [link.url, LABELS.channels.github],
    ])
  })

  it("shows the whole URL as written, escaped, and lets it wrap", async () => {
    const urls = [
      "https://example.com/caf%C3%A9?first=a%20b&second=<fictional>#part",
      `https://example.com/${"fictional".repeat(30)}`,
    ]
    const document = await renderLinks(urls.map((url) => ({ kind: "github", url })))
    expect(linksOf(document)).toEqual(
      urls.map((url) => [url, `${LABELS.channels.github} (${url})`])
    )
    expect(document.querySelector("fictional")).toBeNull()
    for (const link of document.querySelectorAll("a")) {
      expect(link.closest(".wrap-anywhere")).not.toBeNull()
      expect(link.classList).not.toContain("whitespace-nowrap")
    }
  })
})

describe("lists of the about content (CA-34)", () => {
  it("keeps each list in its named section, and says that the unmarked one is a list", async () => {
    const document = await render(COMPLETE)
    const lists = [...document.querySelectorAll("ul")].map((list) => {
      const section = list.closest("section")
      const heading = section?.getAttribute("aria-labelledby") ?? ""
      return {
        section: section?.querySelector(`#${heading}`)?.textContent.trim(),
        items: list.querySelectorAll(":scope > li").length,
        role: list.getAttribute("role"),
      }
    })
    // Without markers, Safari with VoiceOver drops the list unless the role says so.
    expect(lists).toEqual([
      { section: LABELS.specialties, items: 2, role: null },
      { section: LABELS.credentials, items: 2, role: null },
      { section: LABELS.professionalLinks, items: 3, role: "list" },
    ])
  })
})

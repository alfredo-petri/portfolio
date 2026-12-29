import { describe, expect, it } from "vitest"

import { emptyContent, experienceItem, profileText, projectItem } from "@/test/content"

import { parseContent } from "./schema"

const NOW = new Date("2026-06-15T12:00:00Z")

type Files = ReturnType<typeof emptyContent>

const parse = (files: Partial<Files>, now = NOW) =>
  parseContent({ ...emptyContent(), ...files }, now)

const site = (overrides: Record<string, unknown>) => ({
  site: { ...emptyContent().site, ...overrides },
})

const photo = (key: string, alt = "Example photo") => ({
  profile: { en: profileText({ photo: { key, alt } }), "pt-BR": null },
})

const NOTICE = { stored: "Name.", purpose: "Reply.", retention: "A while.", erasure: "Ask." }

describe("content that is accepted", () => {
  it("accepts files without any content", () => {
    expect(parse({})).toEqual(emptyContent())
  })

  it("accepts the minimum of each item without the optional fields", () => {
    const files = {
      profile: { en: profileText(), "pt-BR": null },
      experience: [experienceItem()],
      projects: [projectItem()],
    }
    expect(parse(files)).toMatchObject(files)
  })

  it("keeps professional links and contact channels apart in each language", () => {
    const linkedin = { kind: "linkedin", url: "https://example.com/in/example" }
    const email = { kind: "email", url: "mailto:person@example.com" }
    const content = parse({
      profile: { en: profileText({ professionalLinks: [linkedin] }), "pt-BR": profileText() },
      ...site({ channels: { en: null, "pt-BR": [email] } }),
    })
    expect(content.profile.en?.professionalLinks).toEqual([linkedin])
    expect(content.profile["pt-BR"]?.professionalLinks).toBeUndefined()
    expect(content.site.channels).toEqual({ en: null, "pt-BR": [email] })
  })

  it("accepts one image with its own description in each language, or in only one", () => {
    const shareImage = {
      en: { key: "site/share.webp", alt: "Example cover" },
      "pt-BR": { key: "site/share.webp", alt: "Capa de exemplo" },
    }
    expect(parse(site({ shareImage })).site.shareImage).toEqual(shareImage)
    const onlyEnglish = { ...shareImage, "pt-BR": null }
    expect(parse(site({ shareImage: onlyEnglish })).site.shareImage).toEqual(onlyEnglish)
  })

  it("accepts a complete privacy notice in one language", () => {
    const privacyNotice = { en: NOTICE, "pt-BR": null }
    expect(parse(site({ privacyNotice })).site.privacyNotice).toEqual(privacyNotice)
  })

  it.each([
    ["2024", null],
    ["2024-03", null],
    ["2024", "2024"],
    ["2024-05", "2024"],
    ["2024", "2024-01"],
    ["2023-12", "2024-01"],
    ["0001", "0001-01"],
    ["1000-10", "2000"],
    ["2026-06", "2026-06"],
    ["2026", "2026"],
  ])("accepts the period from %s to %s", (start, end) => {
    expect(parse({ experience: [experienceItem({ start, end })] }).experience[0]).toMatchObject({
      start,
      end,
    })
  })

  it("accepts the same slug in different languages", () => {
    const text = { slug: "example", title: "Example", description: "Example." }
    expect(() =>
      parse({
        projects: [
          projectItem({ id: "one", text: { en: text, "pt-BR": null } }),
          projectItem({ id: "two", text: { en: null, "pt-BR": text } }),
        ],
      })
    ).not.toThrow()
  })
})

const { text: experienceText } = experienceItem()
const { text: projectText } = projectItem()
const channel = (kind: string, url: string) =>
  site({ channels: { en: [{ kind, url }], "pt-BR": null } })
const links = (value: Record<string, string>) => ({ projects: [projectItem({ links: value })] })
const period = (start: unknown, end: unknown) => ({ experience: [experienceItem({ start, end })] })

describe("content that fails the build with the path of the field", () => {
  it.each<[string, Partial<Files>, string]>([
    ["a missing language", { profile: { en: null } }, "profile.json: pt-BR"],
    [
      "a missing language in an item",
      { experience: [experienceItem({ text: { en: experienceText.en } })] },
      "experience.json: 0.text.pt-BR",
    ],
    [
      "a missing required field",
      { profile: { en: { headline: "Example" }, "pt-BR": null } },
      "profile.json: en.introduction",
    ],
    [
      "a blank required field",
      { profile: { en: profileText({ headline: "  " }), "pt-BR": null } },
      "profile.json: en.headline",
    ],
    [
      "an experience without results",
      {
        experience: [
          experienceItem({ text: { en: { ...experienceText.en, results: [] }, "pt-BR": null } }),
        ],
      },
      "experience.json: 0.text.en.results",
    ],
    ["a project without a stack", { projects: [projectItem({ stack: [] })] }, "0.stack"],
    ["an omitted end", { experience: [experienceItem({ end: undefined })] }, "0.end"],
    [
      "an unknown key",
      { projects: [projectItem({ stars: 5 })] },
      "projects.json: 0: has an unknown key (number 7 of 7)",
    ],
    [
      "an unknown key in a localized text",
      {
        projects: [
          projectItem({ text: { en: { ...projectText.en, author: "x" }, "pt-BR": null } }),
        ],
      },
      "projects.json: 0.text.en: has an unknown key (number 4 of 4)",
    ],
    [
      "an unknown language",
      { profile: { en: null, "pt-BR": null, es: null } },
      "profile.json: has an unknown key (number 3 of 3)",
    ],
    [
      "a repeated experience ID",
      { experience: [experienceItem(), experienceItem()] },
      "experience.json: 1.id",
    ],
    [
      "a repeated project ID",
      { projects: [projectItem({ text: { en: null, "pt-BR": null } }), projectItem()] },
      "projects.json: 1.id",
    ],
    [
      "a repeated slug in the same language",
      { projects: [projectItem(), projectItem({ id: "other" })] },
      "projects.json: 1.text.en.slug",
    ],
    ["an ID that cannot be an anchor", { projects: [projectItem({ id: "a b" })] }, "0.id"],
    ["a script link", links({ live: "javascript:alert(1)" }), "projects.json: 0.links.live"],
    ["a plain HTTP link", links({ github: "http://example.com" }), "projects.json: 0.links.github"],
    ["a relative HTTPS link", links({ live: "https:example.com" }), "projects.json: 0.links.live"],
    [
      "a script channel",
      channel("linkedin", "javascript:alert(1)"),
      "site.json: channels.en.0.url",
    ],
    ["an e-mail without an address", channel("email", "mailto:"), "site.json: channels.en.0.url"],
    ["an e-mail that is a page", channel("email", "https://example.com"), "channels.en.0.url"],
    ["an unknown channel", channel("fax", "https://example.com"), "site.json: channels.en.0.kind"],
    [
      "a partial privacy notice",
      site({
        privacyNotice: { en: { stored: "a", purpose: "b", retention: "c" }, "pt-BR": null },
      }),
      "site.json: privacyNotice.en.erasure",
    ],
    [
      "a blank privacy text",
      site({ privacyNotice: { en: null, "pt-BR": { ...NOTICE, retention: " " } } }),
      "site.json: privacyNotice.pt-BR.retention",
    ],
    [
      "a social image without its description",
      site({ shareImage: { en: { key: "site/share.webp" }, "pt-BR": null } }),
      "site.json: shareImage.en.alt",
    ],
    ["a blank image description", photo("site/photo.webp", " "), "profile.json: en.photo.alt"],
    ["a month that does not exist", period("2024-13", null), "experience.json: 0.start"],
    ["a month zero", period("2024-00", null), "experience.json: 0.start"],
    ["a start in the year zero", period("0000", null), "experience.json: 0.start"],
    ["a start in a month of the year zero", period("0000-01", null), "experience.json: 0.start"],
    ["an end in the year zero", period("0000", "0000"), "experience.json: 0.end"],
    ["an end in a month of the year zero", period("2024", "0000-01"), "experience.json: 0.end"],
    ["a date with a day", period("2024-03-01", null), "experience.json: 0.start"],
    ["an end before the start", period("2024-03", "2024-02"), "experience.json: 0.end"],
    ["an end in an earlier year", period("2024-03", "2023"), "experience.json: 0.end"],
    ["a start after the build month", period("2026-07", null), "experience.json: 0.start"],
    ["an end after the build month", period("2024", "2026-07"), "experience.json: 0.end"],
    ["an end after the build year", period("2024", "2027"), "experience.json: 0.end"],
  ])("refuses %s", (_name, files, path) => {
    expect(() => parse(files)).toThrow(path)
  })

  it.each([
    "blog/photo.webp",
    "retired/photo.webp",
    "/site/photo.webp",
    "site/",
    "site//photo.webp",
    "site/./photo.webp",
    "site/../blog/photo.webp",
    "site/%2e%2e/photo.webp",
    "site\\photo.webp",
    "site/photo.webp?x=1",
    "site/photo.webp/",
    "SITE/photo.webp",
    "https://example.com/site/photo.webp",
  ])("refuses the image key %s", (key) => {
    expect(() => parse(photo(key))).toThrow("profile.json: en.photo.key")
  })

  it("reports every problem at once, without repeating the refused values", () => {
    const attempt = () =>
      parse({
        profile: { en: profileText({ headline: "" }), "pt-BR": null },
        ...links({ live: "javascript:secret-value" }),
      })
    expect(attempt).toThrow(/profile\.json: en\.headline[\s\S]*projects\.json: 0\.links\.live/)
    expect(attempt).not.toThrow(/secret-value/)
  })

  it.each([
    ["plain", "SENTINEL"],
    ["with a line break", "SENTINEL\nprofile.json: forged"],
    ["with a terminal sequence", "\u001b[31mSENTINEL\u0007"],
    ["with a lone escape", "SENTINEL\u001b"],
    ["with a direction override", "\u202eSENTINEL"],
    ["with a path", "SENTINEL.en.headline"],
    ["named like the prototype", "__proto__"],
  ])("counts an unknown key %s without repeating its name", (_name, key) => {
    const text = JSON.stringify({ ...profileText(), KEY: "SENTINEL-VALUE" }).replace(
      '"KEY"',
      JSON.stringify(key)
    )
    let message = ""
    try {
      parse({ profile: { en: JSON.parse(text), "pt-BR": null } })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe(
      "Invalid site content in apps/web/content:\n" +
        "  profile.json: en: has an unknown key (number 3 of 3)"
    )
  })

  it("points at each of several unknown keys", () => {
    const profile = { first: 1, en: null, second: 2, "pt-BR": null }
    expect(() => parse({ profile })).toThrow("profile.json: has 2 unknown keys (numbers 1, 3 of 4)")
  })

  it("leaves the positions out when the order of the file is not known", () => {
    // JavaScript moves keys such as "7" to the front of the object.
    const profile = JSON.parse('{"en": null, "pt-BR": null, "other": 1, "7": 2}')
    expect(() => parse({ profile })).toThrow(/profile\.json: has 2 unknown keys$/)
  })

  it("compares with the month of the build in UTC", () => {
    const files = period("2026-07", null)
    expect(() => parse(files, new Date("2026-06-30T23:59:59Z"))).toThrow("0.start")
    expect(() => parse(files, new Date("2026-07-01T00:00:00Z"))).not.toThrow()
  })
})

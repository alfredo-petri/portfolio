import { describe, expect, it } from "vitest"

import { emptyContent, experienceItem, profileText, projectItem } from "../test/content.ts"
import { testContentFiles } from "../test/test-content.ts"
import { assertContentSource, type ContentFiles, digestsOf } from "./origin.ts"
import { readContent } from "./read.ts"
import type { ContentSource } from "./source.ts"
import digests from "./test-content-digests.json"

const NOW = new Date("2026-12-29T12:00:00Z")
const FILES = ["profile", "experience", "projects", "site"] as const
const TEST = testContentFiles()

const serialized = (content: Partial<ReturnType<typeof emptyContent>>): ContentFiles => {
  const files = { ...emptyContent(), ...content }
  return {
    profile: JSON.stringify(files.profile),
    experience: JSON.stringify(files.experience),
    projects: JSON.stringify(files.projects),
    site: JSON.stringify(files.site),
  }
}
/** Stands for the content of the site: every file has text, and none of it is in the test files. */
const SITE = serialized({
  profile: {
    en: profileText({ biography: ["A sentence that only this test has."] }),
    "pt-BR": null,
  },
  experience: [experienceItem()],
  projects: [projectItem()],
  site: {
    ...emptyContent().site,
    channels: { en: [{ kind: "github", url: "https://github.com/example" }], "pt-BR": null },
  },
})

const check = (source: ContentSource, files: ContentFiles) => () =>
  assertContentSource(source, files, readContent(files, NOW), digests)

const REFUSED_AS_TEST = /^WEB_CONTENT=test needs the files of apps\/web\/test\/content/
const REFUSED_AS_SITE = /^Test content was read without WEB_CONTENT=test/

const change = (text: string, edit: (value: never) => void): string => {
  const value = JSON.parse(text) as never
  edit(value)
  return JSON.stringify(value)
}

describe("origin of the content that the build read (CA-40)", () => {
  it("has the recorded digests of the four test files", () => {
    // After changing them: pnpm --filter @portfolio/web test-content:digests
    expect(digestsOf(TEST)).toEqual(digests)
    expect(new Set(Object.values(digests.files)).size).toBe(4)
  })

  it("accepts each source as itself, and an empty site", () => {
    expect(check("test", TEST)).not.toThrow()
    expect(check("site", SITE)).not.toThrow()
    expect(check("site", serialized({}))).not.toThrow()
    expect(check("test", SITE)).toThrow(REFUSED_AS_TEST)
    expect(check("test", serialized({}))).toThrow(REFUSED_AS_TEST)
    expect(check("site", TEST)).toThrow(REFUSED_AS_SITE)
  })

  it.each(FILES)("notices that only %s.json was exchanged, in both directions", (file) => {
    for (const other of [SITE, serialized({})]) {
      const isolated = check("test", { ...TEST, [file]: other[file] })
      expect(isolated).toThrow(REFUSED_AS_TEST)
      expect(isolated).toThrow(new RegExp(`: ${file}\\.json$`))
    }
    const release = check("site", { ...SITE, [file]: TEST[file] })
    expect(release).toThrow(REFUSED_AS_SITE)
    expect(release).toThrow(new RegExp(`: ${file}\\.json$`))
  })

  it("takes the test files only byte by byte", () => {
    for (const file of FILES) {
      expect(check("test", { ...TEST, [file]: `${TEST[file]}\n` }), file).toThrow(REFUSED_AS_TEST)
    }
  })

  it("finds one item, one text or one address of the test files among the ones of the site", () => {
    const [atlas] = JSON.parse(TEST.projects) as [Record<string, unknown>]
    const [harbor] = JSON.parse(TEST.experience) as [Record<string, unknown>]
    const profile = JSON.parse(TEST.profile) as { "pt-BR": { biography: [string] } }
    const site = JSON.parse(TEST.site) as { channels: { en: [unknown] } }
    const [paragraph] = profile["pt-BR"].biography
    const parts: Partial<ReturnType<typeof emptyContent>>[] = [
      { projects: [projectItem(), { ...atlas, id: "renamed", links: {} }] },
      { experience: [experienceItem(), { ...harbor, id: "renamed" }] },
      // Not even with the spaces or the language changed.
      {
        profile: {
          en: profileText({ biography: [`  ${paragraph.replace(" ", "\n ")}`] }),
          "pt-BR": null,
        },
      },
      { site: { ...emptyContent().site, channels: { en: null, "pt-BR": [site.channels.en[0]] } } },
    ]
    for (const part of parts) {
      expect(check("site", serialized(part)), Object.keys(part)[0]).toThrow(REFUSED_AS_SITE)
    }
  })

  it("reserves no ID, slug, title or technology, not even the ones of the test files", () => {
    const text = (slug: string) => ({
      en: {
        slug,
        title: "Fictional Atlas",
        description: "The real thing, with a name of its own.",
      },
      "pt-BR": null,
    })
    const files = serialized({
      experience: [experienceItem({ id: "fictional-harbor", technologies: ["Fictional DB"] })],
      projects: [
        projectItem({
          id: "fictional-atlas",
          text: text("fictional-atlas"),
          stack: ["Fictional DB"],
        }),
        projectItem({ id: "fictional-studio", text: text("ficticio-atlas") }),
      ],
    })
    expect(check("site", files)).not.toThrow()
  })

  it("names only the file, never a text", () => {
    const [atlas] = JSON.parse(TEST.projects) as [{ text: { en: { description: string } } }]
    const mixed = serialized({ projects: [projectItem(), atlas] })
    expect(check("site", mixed)).toThrow(/: projects\.json$/)
    expect(check("site", mixed)).not.toThrow(/tlas|xample/)
    const edited = change(TEST.projects, (items: { id: string }[]) => {
      if (items[0]) items[0].id = "sentinel"
    })
    expect(check("test", { ...TEST, projects: edited })).not.toThrow(/sentinel|tlas/)
  })
})

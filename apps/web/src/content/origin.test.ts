import { describe, expect, it } from "vitest"

import { emptyContent, experienceItem, profileText, projectItem } from "../test/content.ts"
import { testContentFiles } from "../test/test-content.ts"
import {
  assertContentSource,
  checkoutDigests,
  consumedContent,
  type ContentDigests,
  type ContentFiles,
  digestsOf,
  serializeDigests,
  TEST_CONTENT_SENTINEL,
} from "./origin.ts"
import { readContent } from "./read.ts"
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
/** Stands for the content of the site. */
const SITE = serialized({
  profile: { en: profileText({ biography: ["A sentence of the site."] }), "pt-BR": null },
  experience: [experienceItem()],
  projects: [projectItem()],
  site: {
    ...emptyContent().site,
    channels: { en: [{ kind: "github", url: "https://github.com/example" }], "pt-BR": null },
  },
})

const checkSite = (files: ContentFiles, checkout?: ContentDigests) => () =>
  assertContentSource("site", files, { test: digests, checkout })
const checkTest = (files: ContentFiles) => () =>
  assertContentSource("test", files, { test: digests, checkout: undefined })

const NOT_TEST = /^WEB_CONTENT=test needs the files of apps\/web\/test\/content/
const HAS_TEST = /^Test content was read without WEB_CONTENT=test/
const NOT_CHECKOUT = /^The content is not the one of the checkout/

describe("origin of the content that the build read (CA-40)", () => {
  it("has the recorded hashes of the four test files", () => {
    // After changing them: pnpm --filter @portfolio/web test-content:digests
    expect(digestsOf(TEST)).toEqual(digests)
    expect(new Set(Object.values(digests)).size).toBe(4)
  })

  it.each(FILES)("takes only the test %s.json, byte by byte, in the isolated build", (file) => {
    expect(checkTest(TEST)).not.toThrow()
    for (const text of [SITE[file], serialized({})[file], `${TEST[file]}\n`]) {
      const check = checkTest({ ...TEST, [file]: text })
      expect(check).toThrow(NOT_TEST)
      expect(check).toThrow(new RegExp(`: ${file}\\.json$`))
    }
  })

  it.each(FILES)("takes only the %s.json of the checkout in the build of the site", (file) => {
    const checkout = digestsOf(SITE)
    expect(checkSite(SITE, checkout)).not.toThrow()
    expect(checkSite(serialized({}), digestsOf(serialized({})))).not.toThrow()

    const exchanged = checkSite({ ...SITE, [file]: TEST[file] }, checkout)
    expect(exchanged).toThrow(HAS_TEST)
    expect(exchanged).toThrow(new RegExp(`: ${file}\\.json$`))
    // Another file of the site, or one byte, on the way to the build.
    for (const text of [serialized({})[file], `${SITE[file]}\n`]) {
      const changed = checkSite({ ...SITE, [file]: text }, checkout)
      expect(changed).toThrow(NOT_CHECKOUT)
      expect(changed).toThrow(new RegExp(`: ${file}\\.json$`))
    }
    // The mark is not what tells the files apart: without it the exchange is noticed too.
    const unmarked = TEST[file].replaceAll(TEST_CONTENT_SENTINEL, "")
    expect(checkSite({ ...SITE, [file]: unmarked }, checkout)).toThrow(NOT_CHECKOUT)
  })

  it("lets the site have any text, address, ID and title, even all the ones of the test files", () => {
    const own = { ...TEST }
    for (const file of FILES) {
      own[file] = TEST[file].replaceAll(
        new RegExp(`[-( ]*${TEST_CONTENT_SENTINEL}\\w+\\)?`, "g"),
        ""
      )
    }
    const { profile, projects, site } = readContent(own, NOW)
    expect(profile.en?.introduction).toBe(
      "This fictional introduction only exists to test the pages."
    )
    expect(site.channels.en?.[1]?.url).toBe("https://example.com/fictional-profile")
    expect(projects[0]?.id).toBe("fictional-atlas")
    expect(checkSite(own)).not.toThrow()
    expect(checkSite(own, digestsOf(own))).not.toThrow()
  })

  it("notices one item of the test files that somebody copied into the site", () => {
    const [atlas] = JSON.parse(TEST.projects) as [object]
    const [harbor] = JSON.parse(TEST.experience) as [object]
    const parts: Partial<ReturnType<typeof emptyContent>>[] = [
      { projects: [projectItem(), { ...atlas, id: "renamed" }] },
      { experience: [experienceItem(), { ...harbor, id: "renamed" }] },
    ]
    for (const part of parts) {
      const files = serialized(part)
      // The checkout has it, so only the mark can tell.
      expect(checkSite(files, digestsOf(files))).toThrow(HAS_TEST)
    }
  })

  it("names only the file, never a text", () => {
    for (const check of [
      checkSite(TEST),
      checkTest(SITE),
      checkSite(SITE, digestsOf(serialized({}))),
    ]) {
      expect(check).toThrow(/: profile\.json, experience\.json, projects\.json, site\.json$/)
      expect(check).not.toThrow(/tlas|xample/)
    }
  })
})

describe("WEB_CONTENT_SHA256", () => {
  const value = serializeDigests(digests)

  it("has the four files, and is optional", () => {
    expect(checkoutDigests({})).toBeUndefined()
    expect(checkoutDigests({ WEB_CONTENT_SHA256: value })).toEqual(digests)
  })

  it("is refused in any other form, without its value", () => {
    const [first = "", ...rest] = value.split(",")
    for (const wrong of [
      "",
      rest.join(","),
      [...rest, first].join(","),
      `${value},${first}`,
      value.toUpperCase(),
      `${value}\n`,
      value.slice(0, -1),
      value.replace("site:", "sentinel:"),
    ]) {
      const read = () => checkoutDigests({ WEB_CONTENT_SHA256: wrong })
      expect(read, wrong).toThrow(/^Invalid WEB_CONTENT_SHA256: it needs the SHA-256/)
      expect(read, wrong).not.toThrow(/sentinel|[0-9a-f]{64}/)
    }
  })

  it("does not go with the test content, whose hashes are versioned", () => {
    const both = () => assertContentSource("test", TEST, { test: digests, checkout: digests })
    expect(both).toThrow(/^Invalid WEB_CONTENT_SHA256/)
  })
})

describe("content that the pages are built from", () => {
  const consume = (
    files: Partial<ContentFiles>,
    wrap = (text: string) => `export default ${text}`
  ) => {
    const { plugin, assertComplete } = consumedContent(digestsOf(SITE))
    for (const [file, text] of Object.entries(files)) {
      plugin.transform(wrap(JSON.stringify(text)), `/app/content/${file}.json?raw`)
    }
    plugin.transform("anything", "/app/src/other.ts")
    assertComplete()
  }

  it("has to be the one that the configuration checked, in the four files", () => {
    expect(() => consume(SITE)).not.toThrow()
    for (const file of FILES) {
      const problem = new RegExp(`^The pages were built from other content: ${file}\\.json$`)
      expect(() => consume({ ...SITE, [file]: TEST[file] })).toThrow(problem)
      const others = Object.fromEntries(Object.entries(SITE).filter(([name]) => name !== file))
      expect(() => consume(others)).toThrow(`The pages were built without reading: ${file}.json`)
    }
    // A form of the module that this check cannot read is not a proof.
    expect(() => consume(SITE, (text) => `const a = ${text}; export default a`)).toThrow(
      /from other content/
    )
  })
})

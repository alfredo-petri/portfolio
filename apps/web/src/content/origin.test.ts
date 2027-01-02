import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { afterAll, describe, expect, it, vi } from "vitest"

import { emptyContent, experienceItem, profileText, projectItem } from "../test/content.ts"
import { testContentFiles } from "../test/test-content.ts"
import { differentFrom, sha256 } from "./consumed.ts"
import {
  assertContentSource,
  checkedContent,
  checkoutDigests,
  consumedContent,
  type ContentDigests,
  type ContentFiles,
  digestsOf,
  openContentFiles,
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
    // Only whether each one is the same: they may be of anybody without their marks.
    const introduction = "This fictional introduction only exists to test the pages."
    expect(profile.en?.introduction === introduction, "introduction").toBe(true)
    const address = "https://example.com/fictional-profile"
    expect(site.channels.en?.[1]?.url === address, "address").toBe(true)
    expect(projects[0]?.id === "fictional-atlas", "ID").toBe(true)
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
  const folder = `${mkdtempSync(join(tmpdir(), "web-origin-"))}/`
  afterAll(() => rmSync(folder, { recursive: true, force: true }))
  const put = (files: Readonly<Record<string, string | Buffer>>) => {
    for (const [file, bytes] of Object.entries(files)) {
      writeFileSync(join(folder, `${file}.json`), bytes)
    }
  }
  const context = { environment: { name: "prerender" } }

  /** What the build says at its end, when the configuration checked `SITE` and each file was served. */
  const consume = (
    served: Partial<ContentFiles>,
    wrap = (text: string) => `export default ${text}`
  ): string => {
    const { plugin } = consumedContent(folder, digestsOf(SITE))
    for (const [file, text] of Object.entries(served)) {
      const id = `${folder}${file}.json?raw`
      const module = plugin.transform.call(context, wrap(JSON.stringify(text)), id)
      // What is wrong does not go on, and nothing is said while a module has an address.
      if (module) expect(module.code === 'export default ""', `${file} is empty`).toBe(true)
    }
    expect(plugin.transform.call(context, "anything", "/app/src/other.ts")).toBeUndefined()
    try {
      plugin.buildApp.handler()
    } catch (error) {
      expect(error).toBeInstanceOf(Error)
      const { message, stack, cause } = error as Error
      expect([stack, cause]).toEqual(["", undefined])
      return message
    }
    return "accepted"
  }

  it("has to be the one that the configuration checked, in the four files", () => {
    put(SITE)
    expect(consume(SITE)).toBe("accepted")
    for (const file of FILES) {
      const problem = `The pages were built from other content: ${file}.json`
      expect(consume({ ...SITE, [file]: TEST[file] })).toContain(problem)
      // The same when the file changed as well.
      put({ [file]: TEST[file] })
      expect(consume({ ...SITE, [file]: TEST[file] })).toContain(problem)
      expect(consume(SITE)).toContain(problem)
      put(SITE)
      const others = Object.fromEntries(Object.entries(SITE).filter(([name]) => name !== file))
      expect(consume(others)).toBe(`The pages were built without reading: ${file}.json`)
    }
    // A form of the module that this check cannot read is not a proof.
    expect(consume(SITE, (text) => `const a = ${text}; export default a`)).toMatch(
      /from other content/
    )
    // Nor does the parser say what it could not read.
    expect(consume(SITE, () => 'export default "\\x SENTINEL"')).toBe(
      FILES.map((file) => `The pages were built from other content: ${file}.json`).join("\n")
    )
  })

  it("has the bytes that were checked, and not others that are read as the same text", () => {
    const replaced = (bytes: Buffer) => bytes.toString("utf8")
    for (const file of FILES) {
      const broken = Buffer.concat([Buffer.from(SITE[file]), Buffer.from([0xff])])
      // A loader that replaces the byte gives this text, which another file may really have.
      const text = replaced(broken)
      const { plugin } = consumedContent(folder, { ...digestsOf(SITE), [file]: sha256(text) })
      const id = `${folder}${file}.json?raw`
      const code = `export default ${JSON.stringify(text)}`
      const end = () => plugin.buildApp.handler()
      put({ ...SITE, [file]: text })
      expect(plugin.transform.call(context, code, id), file).toBeUndefined()
      expect(plugin.load(id)?.code).toBe(code)
      // It was right when it was checked, and changed before a page asked for it.
      put({ [file]: broken })
      expect(plugin.transform.call(context, code, id)?.code, file).toBe('export default ""')
      expect(plugin.load(id)?.code).toBe('export default ""')
      const said = `The content could not be read to build the pages: ${file}.json`
      expect(end).toThrow(said)
      rmSync(join(folder, `${file}.json`))
      expect(plugin.load(id)?.code).toBe('export default ""')
      expect(end).toThrow(said)
      expect(end).not.toThrow(/ENOENT|web-origin-/)
    }
    put(SITE)
  })

  it("is only opened as four texts, and the refusal names the others", () => {
    put(SITE)
    expect(openContentFiles(folder)).toEqual(SITE)
    const mark = "\uFEFF"
    put({ site: `${mark}${SITE.site}` })
    expect(openContentFiles(folder).site).toBe(`${mark}${SITE.site}`)
    put({ projects: Buffer.from([0x22, 0x53, 0x45, 0x43, 0xff, 0x22]) })
    rmSync(join(folder, "experience.json"))
    const open = () => openContentFiles(folder)
    expect(open).toThrow(
      /^The content cannot be read: content\/experience\.json, content\/projects\.json$/
    )
    put(SITE)
  })

  it("is only asked for from its folder and as a text", () => {
    const { plugin } = consumedContent(folder, digestsOf(SITE))
    const index = join(folder, "../src/content/index.ts")
    expect(plugin.resolveId(`../../${basename(folder)}/site.json?raw`, index)).toBe(
      `${folder}site.json?raw`
    )
    expect(plugin.resolveId("./other.json?raw", index)).toBeUndefined()
    const strange = `${folder}site.json`
    expect(plugin.transform.call(context, "export default {}", strange)?.code).toBe(
      'export default ""'
    )
    expect(() => plugin.buildApp.handler()).toThrow(
      /^The content was imported from another place or in another way$/
    )
  })

  it("refuses only the exact content inputs and fixtures, leaving an unrelated homonym alone", () => {
    for (const name of ["prerender", "ssr", "client"]) {
      const { plugin } = consumedContent("/app/apps/web/content/", digestsOf(SITE))
      const environment = { name }
      const ordinary = "/app/apps/web/src/demo/content/site.json"
      expect(plugin.transform.call({ environment }, "export default {}", ordinary)).toBeUndefined()
      expect(
        plugin.transform.call({ environment }, 'export default "ordinary"', `${ordinary}?raw`)
      ).toBeUndefined()
      for (const file of [
        "/app/apps/web/content/site.json?url",
        "/app/apps/web/test/content/site.json?raw",
      ]) {
        expect(plugin.transform.call({ environment }, "SENTINEL", file)?.code).toBe(
          'export default ""'
        )
      }
      expect(() => plugin.buildApp.handler()).toThrow(
        /^The content was imported from another place or in another way$/
      )
    }
  })

  it("is compared again after the other plugins of its order, wherever it is used", () => {
    put(SITE)
    const raw = (text: string) => `export default ${JSON.stringify(text)}`
    const id = `${folder}profile.json?raw`
    const again = JSON.stringify(JSON.parse(SITE.profile), null, 2)
    for (const name of ["prerender", "ssr", "client"]) {
      const environment = { name }
      const { plugin, later } = consumedContent(folder, digestsOf(SITE))
      // As the check was before it had to be the first one: with no order of its own.
      expect(["enforce" in later, later.apply]).toEqual([false, "build"])
      for (const file of FILES) {
        const served = raw(SITE[file])
        const address = `${folder}${file}.json?raw`
        expect(plugin.transform.call({ environment }, served, address), file).toBeUndefined()
        expect(later.transform(served, address), file).toBeUndefined()
      }
      expect(() => plugin.buildApp.handler()).not.toThrow()
      expect(later.transform(raw(again), "/app/src/other.ts")).toBeUndefined()
      expect(later.transform(raw(again), id)?.code, name).toBe('export default ""')
      expect(() => plugin.buildApp.handler()).toThrow(
        /^The pages were built from other content: profile\.json$/
      )
    }
    // What the first check refused has nothing to compare, and is said once, as it was.
    const { plugin, later } = consumedContent(folder, digestsOf(SITE))
    for (const file of FILES) {
      plugin.transform.call(context, raw(SITE[file]), `${folder}${file}.json?raw`)
    }
    rmSync(join(folder, "profile.json"))
    const empty = plugin.transform.call(context, raw(SITE.profile), id)?.code ?? ""
    expect(later.transform(empty, id)).toBeUndefined()
    expect(() => plugin.buildApp.handler()).toThrow(
      /^The content could not be read to build the pages: profile\.json$/
    )
    put(SITE)
  })
})

describe("content at its last use, after every plugin", () => {
  const checked = digestsOf(SITE)
  const folder = "/app/apps/web/content/"
  const index = "/app/apps/web/src/content/index.ts"

  it("is told by the bytes of each of the four files, and not by their values", () => {
    expect(differentFrom(checked, SITE)).toEqual([])
    const again = (text: string) => `${JSON.stringify(JSON.parse(text), null, 1)}\n\n`
    for (const file of FILES) {
      const files = { ...SITE, [file]: again(SITE[file]) }
      expect(JSON.parse(files[file])).toEqual(JSON.parse(SITE[file]))
      expect(differentFrom(checked, files)).toEqual([file])
      expect(differentFrom(checked, { ...SITE, [file]: undefined })).toEqual([file])
    }
    expect(differentFrom(checked, TEST)).toEqual(FILES)
    // Half of a pair would be written as the character that another file may really have.
    const own = { ...SITE, profile: '{"en":"\ufffd"}' }
    const broken = { ...SITE, profile: '{"en":"\ud800"}' }
    expect(digestsOf(broken)).toEqual(digestsOf(own))
    expect(differentFrom(digestsOf(own), own)).toEqual([])
    expect(differentFrom(digestsOf(own), broken)).toEqual(["profile"])
  })

  it("only has the hashes in the script that makes the pages, and one check for each configuration", () => {
    const codeOf = (digests: ContentDigests, name: string, mode: string) => {
      const { plugin } = checkedContent(folder, digests)
      const id = plugin.resolveId("./content-checked.ts", index) ?? ""
      return plugin.load.call({ environment: { name, mode } }, id)?.code ?? ""
    }
    expect(codeOf(checked, "prerender", "build").split("\n")).toEqual([
      'import { differentFrom } from "/app/apps/web/src/content/consumed.ts"',
      `export const differentContent = (texts) => differentFrom(${JSON.stringify(checked)}, texts)`,
      "",
    ])
    const unchecked = "export const differentContent = () => []\n"
    // A script that is delivered may have the content, as before, with the checks of its module.
    for (const name of ["ssr", "client"]) expect(codeOf(checked, name, "build")).toBe(unchecked)
    for (const name of ["prerender", "ssr"]) expect(codeOf(checked, name, "dev")).toBe(unchecked)
    // Only the mode of the environment, which Vite fixes for a build, opens it: no name, as the one of a test, does.
    for (const mode of ["unknown", "test", "scan", "production", ""]) {
      expect(codeOf(checked, "prerender", mode), mode).toBe(
        `export const differentContent = () => ${JSON.stringify(FILES)}\n`
      )
    }
    for (const [name, value] of [
      ["NODE_ENV", "test"],
      ["VITEST", "true"],
      ["MODE", "dev"],
    ] as const) {
      vi.stubEnv(name, value)
      expect(codeOf(checked, "prerender", "build"), name).toContain("differentFrom(")
    }
    vi.unstubAllEnvs()
    const others = digestsOf(TEST)
    const [one, two] = [checked, others].map((own) => codeOf(own, "prerender", "build"))
    for (const file of FILES) {
      expect([one?.includes(checked[file]), one?.includes(others[file])]).toEqual([true, false])
      expect([two?.includes(checked[file]), two?.includes(others[file])]).toEqual([false, true])
    }
  })

  it("only has the check in the place of its own file, for the only module that uses it", () => {
    const { plugin } = checkedContent(folder, checked)
    expect("apply" in plugin).toBe(false)
    expect(plugin.resolveId("./content-checked.ts", index)).toMatch(/^\0/)
    for (const [source, importer] of [
      ["./origin.ts", index],
      ["../other/content-checked.ts", index],
      ["./content-checked.ts", "/app/apps/web/src/content/origin.ts"],
      ["./content-checked.ts", "/app/apps/web/src/other/index.ts"],
      ["./content-checked.ts", undefined],
    ] as const) {
      expect(plugin.resolveId(source, importer), `${source} of ${importer}`).toBeUndefined()
    }
    // Without the plugin nobody checked anything, and the file says so of the four.
    const source = readFileSync(join(import.meta.dirname, "content-checked.ts"), "utf8")
    expect(source).toContain(`= () => ${JSON.stringify(FILES).replaceAll(",", ", ")}\n`)
  })
})

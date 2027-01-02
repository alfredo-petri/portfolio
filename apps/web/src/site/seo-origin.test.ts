import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"

import { afterEach, describe, expect, it } from "vitest"

import { assertUnchanged } from "../content/closed-error.ts"
import { differentFrom } from "../content/consumed.ts"
import { LOCALES } from "../i18n/routes.ts"
import { inventedSeo, seoFilesOf, TEST_SEO } from "../test/seo.ts"
import { INVENTED } from "../test/test-content.ts"
import {
  acceptedSeo,
  checkedSeo,
  checkoutSeoDigests,
  consumedSeo,
  isSeoOf,
  openSeoFiles,
  type SeoDigests,
  seoDigestsOf,
  serializeSeoDigests,
  TEST_SEO_SENTINEL,
} from "./seo-origin.ts"
import { readSeo } from "./seo-texts.ts"
import recorded from "./test-seo-digests.json"

const read = (folder: string) => {
  const { en, "pt-BR": portuguese } = openSeoFiles(folder)
  return { en: en ?? "", "pt-BR": portuguese ?? "" }
}
const TEST = read(TEST_SEO)
/** Stands for the texts of the site. */
const SITE = seoFilesOf(inventedSeo())
const digests: SeoDigests = recorded
const site = (files: Parameters<typeof acceptedSeo>[1], checkout?: SeoDigests) => () =>
  acceptedSeo("site", files, { test: digests, checkout })
const test = (files: Parameters<typeof acceptedSeo>[1]) => () =>
  acceptedSeo("test", files, { test: digests, checkout: undefined })

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const folderWith = (files: Partial<Record<string, string>>) => {
  const root = mkdtempSync(join(tmpdir(), "seo-SENTINEL-"))
  roots.push(root)
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text ?? "")
  return root
}

describe("invented SEO texts (RG8)", () => {
  it("have the recorded hashes, and a mark of their own in each text", () => {
    // After changing them: pnpm --filter @portfolio/web test-content:digests
    expect(seoDigestsOf(TEST)).toEqual(digests)
    const seo = readSeo(TEST)
    const everywhere = `${TEST.en}${TEST["pt-BR"]}`
    for (const locale of LOCALES) {
      for (const [field, text] of Object.entries(seo[locale].home)) {
        // A text without its mark may be of anybody, so a failure only says which one it is.
        const place = `${locale} ${field}`
        const mark = `${TEST_SEO_SENTINEL}${locale}-${field}`
        expect(INVENTED.test(text), `${place} is visibly invented`).toBe(true)
        expect(text.includes(mark), `${place} has its mark`).toBe(true)
        expect(everywhere.split(mark).length - 1, `times of the mark of ${place}`).toBe(1)
      }
    }
  })
})

describe("origin of the SEO texts that the build read (CA-48)", () => {
  it.each(LOCALES)("takes only the test %s.json, byte by byte, in the isolated build", (locale) => {
    const { texts, digests: read } = test(TEST)()
    expect(isDeepStrictEqual(texts, readSeo(TEST)), "the texts are the ones of the files").toBe(
      true
    )
    expect(read).toEqual(seoDigestsOf(TEST))
    // The last one says the same in another form, and is not the file that the record has.
    const compact = JSON.stringify(JSON.parse(TEST[locale]))
    for (const text of [SITE[locale], `${TEST[locale]}\n`, compact]) {
      expect(test({ ...TEST, [locale]: text })).toThrow(
        `WEB_CONTENT=test needs the files of apps/web/test/seo in place of seo: ${locale}.json`
      )
    }
  })

  it.each(LOCALES)("takes only the %s.json of the checkout in the build of the site", (locale) => {
    expect(site(SITE)()).toEqual({ texts: readSeo(SITE), digests: seoDigestsOf(SITE) })
    expect(site(SITE, seoDigestsOf(SITE))()).toEqual(site(SITE)())
    const marked = `Test SEO texts were read without WEB_CONTENT=test: ${locale}.json`
    // Also when the checkout has it, and when the mark is written with an escape.
    const copied = SITE[locale].replace("Invented", TEST_SEO_SENTINEL)
    const escaped = SITE[locale].replace("Invented", `\\u0066${TEST_SEO_SENTINEL.slice(1)}`)
    for (const text of [TEST[locale], copied, escaped]) {
      const files = { ...SITE, [locale]: text }
      expect(site(files)).toThrow(marked)
      expect(site(files, seoDigestsOf(files))).toThrow(marked)
    }
    const other = seoFilesOf(inventedSeo("other"))[locale]
    const compact = JSON.stringify(JSON.parse(SITE[locale]))
    expect(readSeo({ ...SITE, [locale]: compact })).toEqual(readSeo(SITE))
    for (const text of [other, `${SITE[locale]}\n`, compact]) {
      expect(site({ ...SITE, [locale]: text }, seoDigestsOf(SITE))).toThrow(
        `The SEO texts are not the ones of the checkout: ${locale}.json`
      )
    }
  })

  it("can have the same texts in both, because only the marks and the hashes tell them apart", () => {
    const same = readSeo(TEST).en.home.title.replaceAll(/ \(.*\)/g, "")
    const files = seoFilesOf({
      ...inventedSeo(),
      en: { locale: "en", home: { ...inventedSeo().en.home, title: same } },
    })
    expect(site(files)).not.toThrow()
  })

  it("names both files at once and never a text, also when a file is not a valid one", () => {
    expect(site(TEST)).toThrow(/: en\.json, pt-BR\.json$/)
    expect(test(SITE)).toThrow(/: en\.json, pt-BR\.json$/)
    expect(site(SITE, seoDigestsOf(TEST))).toThrow(/checkout: en\.json, pt-BR\.json$/)
    // What is wrong in the files comes first, and everything of it.
    for (const check of [site, test]) {
      expect(check({ en: undefined, "pt-BR": `{"SENTINEL": SENTINEL` })).toThrow(
        /^Invalid SEO texts in apps\/web\/seo:\n {2}en\.json: cannot be read\n {2}pt-BR\.json: is not valid JSON at line 1, column 14$/
      )
    }
  })

  it("is told for each language to the plan, which has no message of its own", () => {
    for (const locale of LOCALES) {
      expect(isSeoOf("site", locale, SITE[locale], digests)).toBe(true)
      expect(isSeoOf("test", locale, TEST[locale], digests)).toBe(true)
      expect(isSeoOf("site", locale, TEST[locale], digests)).toBe(false)
      expect(isSeoOf("test", locale, SITE[locale], digests)).toBe(false)
    }
    expect(isSeoOf("test", "en", TEST["pt-BR"], digests)).toBe(false)
  })
})

describe("SEO files of a folder", () => {
  it("are read as they are, and one that cannot be read leaves no trace of why", () => {
    expect(openSeoFiles(folderWith({ "en.json": "a\r\n", "pt-BR.json": "" }))).toEqual({
      en: "a\r\n",
      "pt-BR": "",
    })
    const root = folderWith({ "en.json": "a" })
    mkdirSync(join(root, "pt-BR.json"))
    expect(openSeoFiles(root)).toEqual({ en: "a", "pt-BR": undefined })
    // Bytes that are not a text would be read as another one, and a mark at the start would be lost.
    const bytes = folderWith({ "pt-BR.json": "\ufeffa \ufffd" })
    writeFileSync(join(bytes, "en.json"), Buffer.from([0x61, 0xff]))
    expect(openSeoFiles(bytes)).toEqual({ en: undefined, "pt-BR": "\ufeffa \ufffd" })
    expect(openSeoFiles(join(root, "absent"))).toEqual({ en: undefined, "pt-BR": undefined })
    expect(site(openSeoFiles(root))).not.toThrow(/SENTINEL|ENOENT|EISDIR/)
  })
})

describe("WEB_SEO_SHA256", () => {
  const value = serializeSeoDigests(digests)

  it("has the two files, always in the same order, and is optional", () => {
    expect(value).toBe(`en:${digests.en},pt-BR:${digests["pt-BR"]}`)
    expect(value).toMatch(/^en:[0-9a-f]{64},pt-BR:[0-9a-f]{64}$/)
    expect(checkoutSeoDigests({})).toBeUndefined()
    expect(checkoutSeoDigests({ WEB_SEO_SHA256: value })).toEqual(digests)
  })

  it("is refused in any other form, also empty, without its value", () => {
    const [first = "", second = ""] = value.split(",")
    for (const wrong of [
      ...["", " ", first, `${second},${first}`, `${value},${first}`, `${first}, ${second}`],
      ...[value.toUpperCase(), `${value}\n`, ` ${value}`, value.slice(0, -1), `${value}0`],
      value.replace("pt-BR:", "sentinel:"),
    ]) {
      const parse = () => checkoutSeoDigests({ WEB_SEO_SHA256: wrong })
      expect(parse, wrong).toThrow(
        /^Invalid WEB_SEO_SHA256: it needs the SHA-256 of the two files$/
      )
    }
  })

  it("does not go with the test texts, whose hashes are versioned", () => {
    const both = () => acceptedSeo("test", TEST, { test: digests, checkout: digests })
    expect(both).toThrow("Invalid WEB_SEO_SHA256: test SEO texts are not of the checkout")
  })
})

describe("SEO texts that the pages are built from", () => {
  const raw = (text: string) => `export default ${JSON.stringify(text)}`
  const started = (files = SITE) => {
    const folder = `${folderWith({})}/seo/`
    mkdirSync(folder)
    for (const locale of LOCALES) writeFileSync(join(folder, `${locale}.json`), files[locale])
    const { plugin } = consumedSeo(folder, seoDigestsOf(files))
    const transform = (code: string, id: string, name = "prerender") =>
      plugin.transform.call({ environment: { name } }, code, id)
    const consume = () => {
      transform(raw(files.en), `${folder}en.json?raw`)
      transform(raw(files["pt-BR"]), `${folder}pt-BR.json?raw`)
    }
    /** What stops the build once every script is made and before any page is. */
    const end = () => plugin.buildApp.handler()
    return { plugin, folder, transform, consume, end }
  }
  const messageOf = (act: () => void): string => {
    try {
      act()
    } catch (error) {
      expect((error as Error).cause).toBeUndefined()
      expect((error as Error).stack ?? "").not.toMatch(/\n\s+at |\/|SENTINEL/)
      return (error as Error).message
    }
    return "accepted"
  }
  /** The place of the module has nothing that a parser could quote, and no error with its address. */
  const HARMLESS = { code: 'export default ""', map: null, moduleType: "js" }

  it("have to be the ones that the configuration checked, in both languages", () => {
    const { plugin, folder, transform, consume, end } = started()
    // Before any other plugin could read the module, and before the pages are generated.
    expect([plugin.enforce, plugin.apply, plugin.buildApp.order]).toEqual(["pre", "build", "post"])
    expect(transform("anything", "/app/apps/web/src/other.ts")).toBeUndefined()
    expect(transform("{}", "/app/apps/web/src/i18n/messages/en.json")).toBeUndefined()
    expect(messageOf(end)).toBe("The pages were built without reading: en.json, pt-BR.json")
    expect(transform(raw(SITE.en), `${folder}en.json?raw`)).toBeUndefined()
    expect(messageOf(end)).toBe("The pages were built without reading: pt-BR.json")
    consume()
    expect(messageOf(end)).toBe("accepted")
    // Again, as another chunk may do, and then with another text.
    expect(transform(`${raw(SITE.en)};\n`, `${folder}en.json?raw`)).toBeUndefined()
    expect(messageOf(end)).toBe("accepted")
    expect(transform(raw(TEST.en), `${folder}en.json?raw`)).toEqual(HARMLESS)
    expect(messageOf(end)).toBe("The pages were built from other SEO texts: en.json")
  })

  it.each([
    ["another text", raw("SENTINEL")],
    ["the other language", raw(SITE["pt-BR"])],
    ["a constant", `const a = ${JSON.stringify(SITE.en)}; export default a`],
    ["a text that is not one", 'export default "\\x SENTINEL"'],
    ["two texts", `export default "SENTINEL" + "${SITE.en.length}"`],
    ["an object", `export default ${SITE.en}`],
    ["nothing", ""],
  ])("are refused when the module has %s, without a word of it", (_name, code) => {
    const { folder, transform, consume, end } = started()
    consume()
    expect(transform(code, `${folder}en.json?raw`)).toEqual(HARMLESS)
    expect(messageOf(end)).toBe("The pages were built from other SEO texts: en.json")
  })

  it("are refused when the bytes of the file are not a text, though they read as the same one", () => {
    // What a reader puts in the place of a byte that is not a text is a character that a text may have.
    const files = { ...SITE, en: SITE.en.replace("Invented", "\ufffd") }
    const { folder, transform, consume, end } = started(files)
    consume()
    expect(messageOf(end)).toBe("accepted")
    const bytes = Buffer.from(files.en)
    const at = bytes.indexOf(Buffer.from("\ufffd"))
    const invalid = Buffer.concat([
      bytes.subarray(0, at),
      Buffer.from([0xff]),
      bytes.subarray(at + 3),
    ])
    expect(invalid.toString("utf8")).toBe(files.en)
    writeFileSync(join(folder, "en.json"), invalid)
    expect(transform(raw(invalid.toString("utf8")), `${folder}en.json?raw`)).toEqual(HARMLESS)
    expect(messageOf(end)).toBe("The SEO texts could not be read to build the pages: en.json")
  })

  it("only come from their folder, as text", () => {
    for (const query of ["en.json", "en.json?raw&other", "en.json?url"]) {
      const { folder, transform, consume, end } = started()
      consume()
      expect(transform(raw(SITE.en), folder + query), query).toEqual(HARMLESS)
      expect(messageOf(end)).toBe("SEO texts were imported from another place or in another way")
    }
    const { folder, transform, consume, end } = started()
    consume()
    const other = join(folder, "../test/seo/en.json?raw")
    expect(transform(raw(SITE.en), other)).toEqual(HARMLESS)
    expect(messageOf(end)).toBe("SEO texts were imported from another place or in another way")
  })

  it("refuses a reference to the canonical test file before a loader can read it", () => {
    const { plugin, folder, end } = started()
    const consumer = join(folder, "../src/site/seo-files.ts")
    const id = plugin.resolveId("../../test/seo/en.json?raw", consumer) ?? ""
    expect(id).toBe(join(folder, "../test/seo/en.json?raw"))
    expect(plugin.load(id)).toEqual(HARMLESS)
    expect(messageOf(end)).toBe("SEO texts were imported from another place or in another way")
  })

  it("leaves an unrelated module with the same directory and file names alone", () => {
    const { folder, transform, consume, end } = started()
    consume()
    const id = join(folder, "../src/site/url-probe/seo/en.json?raw")
    expect(transform(raw("an unrelated file"), id, "client")).toBeUndefined()
    expect(messageOf(end)).toBe("accepted")
  })

  it("never go to a script of the server or of the browser", () => {
    for (const name of ["ssr", "client", "astro"]) {
      const { folder, transform, consume, end } = started()
      consume()
      expect(transform(raw(SITE.en), `${folder}en.json?raw`, name), name).toEqual(HARMLESS)
      expect(messageOf(end)).toBe("SEO texts are only for the generation of the pages: en.json")
    }
  })

  it("are read here, so that no other reader can say where a file is", () => {
    const { plugin, folder, transform, end } = started()
    for (const locale of LOCALES) {
      const id = `${folder}${locale}.json?raw`
      const loaded = plugin.load(id)
      expect(loaded).toEqual({ code: raw(SITE[locale]), map: null, moduleType: "js" })
      expect(transform(loaded?.code ?? "", id)).toBeUndefined()
    }
    expect(messageOf(end)).toBe("accepted")
    // Any other module is of another plugin, also the ones that are refused when they arrive.
    for (const id of [`${folder}en.json`, `${folder}en.json?url`, "/app/other.json?raw"]) {
      expect(plugin.load(id), id).toBeUndefined()
    }
  })

  it.each<[string, (path: string) => void]>([
    ["went away", (path) => rmSync(path)],
    [
      "is a folder now",
      (path) => {
        rmSync(path)
        mkdirSync(path)
      },
    ],
    ["has bytes that are not a text now", (path) => writeFileSync(path, Buffer.from([0xff]))],
  ])("are refused when a file %s after it was checked, without its address", (_name, change) => {
    const { plugin, folder, transform, consume, end } = started()
    consume()
    change(join(folder, "en.json"))
    const id = `${folder}en.json?raw`
    // The address is found without looking at the disk, where another resolver would say what is missing.
    expect(
      plugin.resolveId("../../seo/en.json?raw", join(folder, "../src/site/seo-files.ts"))
    ).toBe(id)
    expect(plugin.load(id)).toEqual(HARMLESS)
    expect(transform(HARMLESS.code, id)).toEqual(HARMLESS)
    expect(messageOf(end)).toBe("The SEO texts could not be read to build the pages: en.json")
  })

  it("are only found by the address that the pages use", () => {
    const { plugin, folder } = started()
    const from = join(folder, "../src/site/seo-files.ts")
    expect(plugin.resolveId("../../seo/pt-BR.json?raw", `${from}?a=../b`)).toBe(
      `${folder}pt-BR.json?raw`
    )
    for (const [source, importer] of [
      ["../../seo/en.json?raw", undefined],
      ["../../seo/en.json", from],
      ["../../seo/en.json?url", from],
      ["../../seo/fr.json?raw", from],
      ["../seo/en.json?raw", from],
      ["seo/en.json?raw", from],
      ["./routes.ts", from],
    ] as const) {
      expect(plugin.resolveId(source, importer), source).toBeUndefined()
    }
  })

  it("say each thing that is wrong once", () => {
    const { folder, transform, consume, end } = started()
    consume()
    for (const locale of ["en", "pt-BR", "en"]) transform("", `${folder}${locale}.json?raw`)
    transform(raw(SITE.en), `${folder}en.json?raw`, "client")
    expect(messageOf(end)).toBe(
      [
        "The pages were built from other SEO texts: en.json",
        "The pages were built from other SEO texts: pt-BR.json",
        "SEO texts are only for the generation of the pages: en.json",
      ].join("\n")
    )
  })
})

describe("SEO texts at their last use, after every plugin (CA-48)", () => {
  const checked = seoDigestsOf(SITE)
  const compactOf = (text: string) => JSON.stringify(JSON.parse(text))

  it("are told by their bytes, and not by the values that they have", () => {
    expect(differentFrom(checked, SITE)).toEqual([])
    const compact = { en: compactOf(SITE.en), "pt-BR": compactOf(SITE["pt-BR"]) }
    expect(readSeo(compact)).toEqual(readSeo(SITE))
    expect(differentFrom(checked, compact)).toEqual(["en", "pt-BR"])
    expect(differentFrom(checked, { ...SITE, "pt-BR": compact["pt-BR"] })).toEqual(["pt-BR"])
    expect(differentFrom(checked, { en: SITE["pt-BR"], "pt-BR": SITE.en })).toEqual(["en", "pt-BR"])
  })

  it("are not the same when half of a pair would be written as the character of a file", () => {
    const files = { ...SITE, en: SITE.en.replace("Invented", "\ufffd") }
    const own = seoDigestsOf(files)
    expect(differentFrom(own, files)).toEqual([])
    for (const half of ["\ud800", "\udc00"]) {
      const broken = { ...files, en: files.en.replace("\ufffd", half) }
      // The encoder writes the very same bytes, so the hash does not tell them apart.
      expect(seoDigestsOf(broken)).toEqual(own)
      expect(differentFrom(own, broken)).toEqual(["en"])
    }
  })

  it("are refused when one is no text, without an error of its own", () => {
    for (const en of [undefined, null, "", 1, {}, [SITE.en]]) {
      expect(differentFrom(checked, { ...SITE, en }), typeof en).toEqual(["en"])
    }
  })

  const folder = "/app/apps/web/seo/"
  const pages = "/app/apps/web/src/site/seo-files.ts"
  const codeOf = (digests: SeoDigests, name: string, mode: string) => {
    const { plugin } = checkedSeo(folder, digests)
    const id = plugin.resolveId("./seo-checked.ts", pages)
    return plugin.load.call({ environment: { name, mode } }, id ?? "")?.code ?? ""
  }

  it("are only checked where the pages are generated, and the hashes are nowhere else", () => {
    const own = codeOf(checked, "prerender", "build")
    expect(own.split("\n")).toEqual([
      'import { differentFrom } from "/app/apps/web/src/content/consumed.ts"',
      `export const differentSeo = (texts) => differentFrom(${JSON.stringify(checked)}, texts)`,
      "",
    ])
    // In a build, any other script only has a refusal. Without one, as in Vitest, files may change.
    for (const name of ["ssr", "client", "astro", ""]) {
      expect(codeOf(checked, name, "build"), name).toBe(
        'export const differentSeo = () => ["en","pt-BR"]\n'
      )
    }
    for (const name of ["prerender", "ssr", "client", "astro"]) {
      expect(codeOf(checked, name, "dev"), name).toBe("export const differentSeo = () => []\n")
    }
    // A way of running that nobody knows is not taken for the one without a build.
    expect(codeOf(checked, "prerender", "unknown")).toBe(codeOf(checked, "ssr", "build"))
  })

  it("have a check for each configuration, also when two are made side by side", () => {
    const other = seoDigestsOf(TEST)
    const [one, two] = [checkedSeo(folder, checked), checkedSeo(folder, other)]
    const codes = [one, two, one].map(({ plugin }) => {
      const id = plugin.resolveId("./seo-checked.ts", pages) ?? ""
      return plugin.load.call({ environment: { name: "prerender", mode: "build" } }, id)?.code ?? ""
    })
    expect(codes[0]).toBe(codes[2])
    for (const locale of LOCALES) {
      const places = (hash: string) => codes.map((code) => code.includes(hash))
      expect(places(checked[locale]), locale).toEqual([true, false, true])
      expect(places(other[locale]), locale).toEqual([false, true, false])
    }
  })

  it("only have the check in the place of its own file, for the only module that uses it", () => {
    const { plugin } = checkedSeo(folder, checked)
    // It is there without a build too, or the pages would be refused.
    expect("apply" in plugin).toBe(false)
    const id = plugin.resolveId("./seo-checked.ts", pages)
    expect(id).toMatch(/^\0/)
    expect(plugin.resolveId("./seo-checked.ts", `${pages}?a=b`)).toBe(id)
    expect(plugin.resolveId("../site/seo-checked.ts", pages)).toBe(id)
    // Another file with the same name, or another module that asks for this one, has the refusal.
    for (const [source, importer] of [
      ["./seo-origin.ts", pages],
      ["./seo-checked.ts.map", pages],
      ["./other-seo-checked.ts", pages],
      ["../other/seo-checked.ts", pages],
      ["seo-checked.ts", pages],
      ["./seo-checked.ts", "/app/apps/web/src/site/seo-origin.ts"],
      ["./seo-checked.ts", "/app/apps/web/src/other/seo-files.ts"],
      ["./seo-checked.ts", "/other/apps/web/src/site/seo-files.ts"],
      ["../site/seo-checked.ts", "/app/apps/web/src/content/index.ts"],
      ["./seo-checked.ts", undefined],
    ] as const) {
      expect(plugin.resolveId(source, importer), `${source} of ${importer}`).toBeUndefined()
    }
    const environment = { name: "prerender", mode: "build" }
    for (const module of [pages, "/app/apps/web/src/site/seo-checked.ts", ""]) {
      expect(plugin.load.call({ environment }, module), module).toBeUndefined()
    }
  })

  it("stop the pages with only the names of the files, and without the plugin with all of them", () => {
    const refusal = (different: readonly string[]): string => {
      try {
        assertUnchanged("SEO texts", different)
        return "accepted"
      } catch (error) {
        const { message, stack, cause } = error as Error
        expect([stack, cause]).toEqual(["", undefined])
        return message
      }
    }
    expect(refusal([])).toBe("accepted")
    const problem = "The pages were built from other SEO texts"
    expect(refusal(["pt-BR"])).toBe(`${problem}: pt-BR.json`)
    expect(refusal(LOCALES)).toBe(`${problem}: en.json, pt-BR.json`)
    // Read as a text, because the configuration of the web, when the tests run with it, has the plugin.
    const source = readFileSync(join(import.meta.dirname, "seo-checked.ts"), "utf8")
    expect(source).toMatch(/^export const differentSeo: .* = \(\) => LOCALES$/m)
  })
})

describe("what the build prints of a refusal", () => {
  it("has no folder of the machine, for any of the ways in which files are wrong", () => {
    for (const act of [
      site(TEST),
      test(SITE),
      site(SITE, seoDigestsOf(TEST)),
      site({ en: undefined, "pt-BR": `{"SENTINEL": SENTINEL` }),
      () => acceptedSeo("test", TEST, { test: digests, checkout: digests }),
      () => checkoutSeoDigests({ WEB_SEO_SHA256: "SENTINEL" }),
    ]) {
      let refused: unknown
      try {
        act()
      } catch (error) {
        refused = error
      }
      expect(refused).toBeInstanceOf(Error)
      const { stack, cause } = refused as Error
      expect([stack, cause]).toEqual(["", undefined])
      // Nothing else of it would be printed either.
      expect(Object.getOwnPropertyNames(refused).sort()).toEqual(["message", "stack"])
    }
  })
})

describe("the record of the invented texts", () => {
  it("is of these files, and not of the four of the content", () => {
    const path = join(import.meta.dirname, "test-seo-digests.json")
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")) as object)).toEqual(["en", "pt-BR"])
  })
})

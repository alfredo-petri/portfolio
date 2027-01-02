import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

import { describe, expect, it } from "vitest"

import type { Locale } from "@/i18n/routes"

import { readSeo, readSeoFile } from "./seo-texts"

const SENTINEL = "SENTINEL"
/** Invented, and with a word of its own in each field. */
const HOME = { heading: "Example heading", title: "Example title", description: "Example text." }
const fileOf = (locale: string, home: unknown = HOME, more: object = {}) =>
  JSON.stringify({ locale, home, ...more })
/** `undefined` is a file that is not there or that the system did not let read. */
type Texts = Partial<Record<Locale, string | undefined>>
const textsOf = (texts: Texts = {}) => ({
  en: fileOf("en"),
  "pt-BR": fileOf("pt-BR"),
  ...texts,
})

/** What the build says of the English file, without anything else that a tool could print. */
const refusalOf = (en: string | undefined, more: Texts = {}): string => {
  try {
    readSeo(textsOf({ en, ...more }))
  } catch (error) {
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(["message", "stack"])
    // The build prints it whole, and it would have the folders of the machine.
    expect((error as Error).stack).toBe("")
    return (error as Error).message
  }
  return "accepted"
}
const refusal = (...problems: string[]) =>
  ["Invalid SEO texts in apps/web/seo:", ...problems].join("\n  ")

describe("SEO texts that are accepted", () => {
  it("are the ones of each language, with the heading apart from the title", () => {
    const portuguese = { heading: "Exemplo", title: "Outro exemplo", description: "Texto." }
    expect(readSeo(textsOf({ "pt-BR": fileOf("pt-BR", portuguese) }))).toEqual({
      en: { locale: "en", home: HOME },
      "pt-BR": { locale: "pt-BR", home: portuguese },
    })
  })

  it.each([
    ["quotes and a backslash", `"Example" 'text' \\`],
    ["HTML and the end of a script", "<b>Example</b> & </script><!-- &amp;"],
    ["spaces around and inside", "  Example \t text\u00a0 "],
    ["line breaks", "Example\r\ntext\n"],
    ["an accent in two forms", "\u00e9 e\u0301"],
    ["a character outside the basic plane", "😀"],
    ["what looks like the file itself", '{"title": 1, "title": 2}'],
  ])("keep %s as they are", (_name, text) => {
    const home = { heading: `h${text}`, title: `t${text}`, description: `d${text}` }
    expect(readSeoFile(fileOf("en", home), "en")).toEqual({ seo: { locale: "en", home } })
  })

  it.each([
    ["a pair of surrogates", String.raw`\ud83d\ude00`, "😀"],
    ["the character that stands for a lost one", String.raw`\ufffd`, "\ufffd"],
    ["the words of an escape", String.raw`\\u0000 \\ud800`, String.raw`\u0000 \ud800`],
    ["another control character", String.raw`\u0001`, "\u0001"],
  ])("keep %s, written with an escape", (_name, written, text) => {
    const file = fileOf("en", { ...HOME, title: "@@" }).replace("@@", () => `a${written}b`)
    const home = { ...HOME, title: `a${text}b` }
    expect(readSeoFile(file, "en")).toEqual({ seo: { locale: "en", home } })
  })

  it("may be the same in both languages, and in every field", () => {
    const home = { heading: "Same", title: "Same", description: "Same" }
    const same = textsOf({ en: fileOf("en", home), "pt-BR": fileOf("pt-BR", home) })
    expect(readSeo(same)["pt-BR"].home).toEqual(readSeo(same).en.home)
  })
})

describe("SEO texts that stop the build", () => {
  it.each<[string, string, string[]]>([
    ["a file that is not an object", "[]", ["must be an object"]],
    ["a file with nothing", "null", ["must be an object"]],
    ["an empty object", "{}", ["locale: is missing", "home: is missing"]],
    ["the other language", fileOf("pt-BR"), ["locale: is not the language of the file"]],
    ["an unknown language", fileOf(SENTINEL), ["locale: is not the language of the file"]],
    ["the language in another case", fileOf("EN"), ["locale: is not the language of the file"]],
    ["a home that is a text", fileOf("en", SENTINEL), ["home: must be an object"]],
    ["a home that is a list", fileOf("en", [SENTINEL]), ["home: must be an object"]],
    ["no home in this language", fileOf("en", null), ["home: must be an object"]],
    [
      "no text at all",
      fileOf("en", {}),
      ["home.heading: is missing", "home.title: is missing", "home.description: is missing"],
    ],
    // Nothing is taken from the title, from the heading or from the other language.
    ["no heading", fileOf("en", { ...HOME, heading: undefined }), ["home.heading: is missing"]],
    ["no title", fileOf("en", { ...HOME, title: undefined }), ["home.title: is missing"]],
    [
      "blank texts",
      fileOf("en", { heading: "", title: " \t", description: "\n\u00a0" }),
      [
        "home.heading: must not be blank",
        "home.title: must not be blank",
        "home.description: must not be blank",
      ],
    ],
    [
      "values that are not texts",
      fileOf("en", { heading: null, title: 7, description: [SENTINEL] }),
      [
        "home.heading: must be a text",
        "home.title: must be a text",
        "home.description: must be a text",
      ],
    ],
    ["an unknown key", fileOf("en", HOME, { [SENTINEL]: SENTINEL }), ["has an unknown key"]],
    [
      "unknown keys in both objects",
      fileOf("en", { ...HOME, [SENTINEL]: 1 }, { about: HOME, "7": SENTINEL }),
      ["has 2 unknown keys", "home: has an unknown key"],
    ],
    [
      "a key named like the prototype",
      `{"locale":"en","home":${JSON.stringify(HOME)},"__proto__":{"home":"${SENTINEL}"}}`,
      ["has an unknown key"],
    ],
    [
      "the fields only in the prototype of a parser that merges",
      `{"locale":"en","home":{"__proto__":${JSON.stringify(HOME)}}}`,
      [
        "home: has an unknown key",
        "home.heading: is missing",
        "home.title: is missing",
        "home.description: is missing",
      ],
    ],
  ])("refuse %s", (_name, text, problems) => {
    expect(refusalOf(text)).toBe(refusal(...problems.map((problem) => `en.json: ${problem}`)))
    expect(readSeoFile(text, "en")).toEqual({ problems })
  })

  // HTML loses the first one, and UTF-8 has no form for the others.
  it.each([
    ["the null character", "\0"],
    ["the first half of a pair", "\ud83d"],
    ["the second half of a pair", "\ude00"],
    ["a pair in the other order", "\ude00\ud83d"],
    ["a half beside a whole pair", "\ud83d\ud83d\ude00"],
  ])("refuse %s in any field of any language, and never say it", (_name, character) => {
    for (const locale of ["en", "pt-BR"] as const) {
      for (const field of ["heading", "title", "description"] as const) {
        for (const text of [character, `${SENTINEL} ${character}`, `${character}${SENTINEL}`]) {
          const file = fileOf(locale, { ...HOME, [field]: text })
          const problem = `home.${field}: has a character that HTML cannot keep`
          expect(readSeoFile(file, locale)).toEqual({ problems: [problem] })
          expect(refusalOf(fileOf("en"), { [locale]: file })).toBe(
            refusal(`${locale}.json: ${problem}`)
          )
        }
      }
    }
    const every = { heading: character, title: "", description: `a${character}` }
    expect(refusalOf(fileOf("en", every))).toBe(
      refusal(
        "en.json: home.heading: has a character that HTML cannot keep",
        "en.json: home.title: must not be blank",
        "en.json: home.description: has a character that HTML cannot keep"
      )
    )
  })

  it.each([
    ["an empty file", "", 1, 1],
    ["a file cut in a text", `{"locale": "${SENTINEL}`, 1, 21],
    ["a bare word", `{\r\n  "locale": ${SENTINEL}\r\n}`, 2, 13],
    ["a trailing comma", `{"locale": "en",\r"home": {},\r}`, 3, 1],
    ["a byte order mark", `\uFEFF${fileOf("en")}`, 1, 1],
  ])("point at the syntax error of %s", (_name, text, line, column) => {
    expect(refusalOf(text)).toBe(
      refusal(`en.json: is not valid JSON at line ${line}, column ${column}`)
    )
  })

  // `@@` marks the key that repeats another one, and is not in the text that is read.
  it.each([
    ["a field", `{"locale":"en","home":{"title":"${SENTINEL}",@@"title":"a"}}`],
    [
      "a field with an escape",
      String.raw`{"locale":"en","home":{"title":"SENTINEL",@@"t\u0069tle":"a"}}`,
    ],
    ["the language, wrong and then right", `{"locale":"${SENTINEL}",@@"locale":"en","home":{}}`],
    ["the home, with the same value", `{"locale":"en","home":{},@@"home":{}}`],
    ["an unknown key", `{"${SENTINEL}":1,"locale":"en",@@"${SENTINEL}":2}`],
    ["a key below an unknown one", `{"a":[{"${SENTINEL}":{"b":1,@@"b":2}}],"locale":"en"}`],
    ["the prototype", String.raw`{"__proto__":1,@@"\u005f_proto__":2}`],
  ])("point at %s that is repeated, before looking at any value", (_name, marked) => {
    const column = marked.indexOf("@@") + 1
    expect(refusalOf(marked.replace("@@", ""))).toBe(
      refusal(`en.json: has a repeated key at line 1, column ${column}`)
    )
  })

  it("do not take the same key in objects apart for a repeated one", () => {
    const text = fileOf("en", HOME, { other: [HOME, { locale: "en", home: HOME }] })
    expect(refusalOf(text)).toBe(refusal("en.json: has an unknown key"))
  })

  it.each([
    ["CR", "\r"],
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("count each %s line break once", (_name, eol) => {
    const text = ["{", '  "locale": "en",', "", '  "home": {}, "home": {}', "}"].join(eol)
    expect(refusalOf(text)).toBe(refusal("en.json: has a repeated key at line 4, column 15"))
  })

  it("tell every problem of both files at once", () => {
    const portuguese = `{"locale":"pt-BR","locale":"en",\n"home":{"title":1,"title":2,"title":3}}`
    expect(refusalOf(fileOf("pt-BR", { ...HOME, title: "" }), { "pt-BR": portuguese })).toBe(
      refusal(
        "en.json: locale: is not the language of the file",
        "en.json: home.title: must not be blank",
        "pt-BR.json: has a repeated key at line 1, column 19",
        "pt-BR.json: has a repeated key at line 2, column 19",
        "pt-BR.json: has a repeated key at line 2, column 29"
      )
    )
    const swapped = { en: fileOf("pt-BR"), "pt-BR": fileOf("en") }
    expect(refusalOf(swapped.en, swapped)).toBe(
      refusal(
        "en.json: locale: is not the language of the file",
        "pt-BR.json: locale: is not the language of the file"
      )
    )
  })

  it.each<[string, Texts, string[]]>([
    ["only English", { en: undefined }, ["en.json: cannot be read"]],
    ["only Portuguese", { "pt-BR": undefined }, ["pt-BR.json: cannot be read"]],
    [
      "both",
      { en: undefined, "pt-BR": undefined },
      ["en.json: cannot be read", "pt-BR.json: cannot be read"],
    ],
    // One that is there with nothing in it is another problem, and has a place.
    [
      "English, beside an empty file",
      { en: undefined, "pt-BR": "" },
      ["en.json: cannot be read", "pt-BR.json: is not valid JSON at line 1, column 1"],
    ],
    [
      "Portuguese, beside a hostile syntax",
      { en: `{"locale":\n\u001b[31m${SENTINEL}`, "pt-BR": undefined },
      ["en.json: is not valid JSON at line 2, column 1", "pt-BR.json: cannot be read"],
    ],
    [
      "English, beside hostile texts",
      {
        en: undefined,
        "pt-BR": fileOf(SENTINEL, { ...HOME, title: "", [`${SENTINEL}\n::error::`]: SENTINEL }),
      },
      [
        "en.json: cannot be read",
        "pt-BR.json: locale: is not the language of the file",
        "pt-BR.json: home: has an unknown key",
        "pt-BR.json: home.title: must not be blank",
      ],
    ],
    [
      "Portuguese, beside a repeated key",
      { en: `{"${SENTINEL}":1,"${SENTINEL}":2}`, "pt-BR": undefined },
      ["en.json: has a repeated key at line 1, column 15", "pt-BR.json: cannot be read"],
    ],
  ])("tell that a file cannot be read, with all the rest: %s", (_name, texts, problems) => {
    const { en, ...more } = textsOf(texts)
    expect(refusalOf(en, more)).toBe(refusal(...problems))
  })

  it("tell the plan the same of a language that cannot be read", () => {
    for (const locale of ["en", "pt-BR"] as const) {
      expect(readSeoFile(undefined, locale)).toEqual({ problems: ["cannot be read"] })
    }
    // Nothing takes its place, and the words that a system could have used are only texts.
    for (const text of ["undefined", "null", "ENOENT"]) {
      expect(readSeoFile(text, "en")).not.toEqual({ problems: ["cannot be read"] })
    }
  })

  it("say the same of a hostile text as of any other one", () => {
    const defects: Record<string, (text: string) => string> = {
      "in the syntax": (text) => `{\n"locale": ${text}`,
      "as a language": (text) => fileOf(text),
      "in place of the home": (text) => fileOf("en", text),
      "as an unknown key": (text) => fileOf("en", HOME, { [text]: text }),
      "as an unknown key of the home": (text) => fileOf("en", { ...HOME, [text]: text }),
      "beside a blank text": (text) => fileOf("en", { ...HOME, title: text, heading: "" }),
      "in a list": (text) => fileOf("en", { ...HOME, title: [text] }),
      "under a repeated key": (text) =>
        `{\n${JSON.stringify(text)}: 1,\n${JSON.stringify(text)}: 2\n}`,
    }
    for (const [name, fileWith] of Object.entries(defects)) {
      const harmless = refusalOf(fileWith("plain"))
      expect(harmless, name).toMatch(/^Invalid SEO texts in apps\/web\/seo:\n {2}en\.json: /)
      for (const hostile of [
        `\u001b[31m${SENTINEL}\u0007`,
        `${SENTINEL}\u001b`,
        `${SENTINEL}\nen.json: forged`,
        `\u202e${SENTINEL}`,
        `::error::${SENTINEL}`,
        `</script>${SENTINEL}`,
      ]) {
        expect(refusalOf(fileWith(hostile)), name).toBe(harmless)
      }
    }
  })
})

describe("the reader of the SEO texts", () => {
  it("needs no installed package, because the last job of the CI has none", () => {
    const start = resolve(import.meta.dirname, "seo-texts.ts")
    const files = new Set([start])
    const packages: string[] = []
    for (const file of files) {
      const source = readFileSync(file, "utf8")
      for (const [, name = ""] of source.matchAll(/^(?:import|export|\}) [^"]*from "([^"]+)"/gm)) {
        if (/^\.{1,2}\/.+\.ts$/.test(name)) files.add(resolve(dirname(file), name))
        else packages.push(name)
      }
      expect(source, file).not.toMatch(/\bimport\(|\brequire\(|^import "/m)
    }
    expect(packages).toEqual([])
    // The check of repeated keys is the one of the content, and not another one.
    expect([...files].some((file) => file.endsWith("/content/repeated-keys.ts"))).toBe(true)
  })
})

import { describe, expect, it } from "vitest"

import { emptyContent, experienceItem, profileText, projectItem } from "@/test/content"

import { readContent } from "./read"

const NOW = new Date("2026-06-15T12:00:00Z")
const SENTINEL = "SENTINEL"

const textsOf = (files: Partial<Record<keyof ReturnType<typeof emptyContent>, string>> = {}) => {
  const empty = emptyContent()
  return {
    profile: JSON.stringify(empty.profile),
    experience: JSON.stringify(empty.experience),
    projects: JSON.stringify(empty.projects),
    site: JSON.stringify(empty.site),
    ...files,
  }
}

const messageOf = (files: Parameters<typeof textsOf>[0]): string => {
  try {
    readContent(textsOf(files), NOW)
  } catch (error) {
    // Everything that a tool could print about the error, not only its message.
    const { message, cause } = error as Error
    expect(cause).toBeUndefined()
    return message
  }
  throw new Error("Expected the content to be refused")
}

describe("content files as text", () => {
  it("reads valid files", () => {
    const projects = [projectItem()]
    expect(readContent(textsOf({ projects: JSON.stringify(projects) }), NOW)).toMatchObject({
      ...emptyContent(),
      projects,
    })
  })

  it.each([
    ["a bare word", `{\n  "en": ${SENTINEL}\n}`, 2, 9],
    ["a bare word in the first position", SENTINEL, 1, 1],
    ["a broken literal", `{"en": nul${SENTINEL}}`, 1, 11],
    ["a missing comma", `{"en": "${SENTINEL}" "pt-BR": null}`, 1, 19],
    ["a trailing comma", `{"${SENTINEL}": null,}`, 1, 19],
    ["a line break inside a string", `{"en": "${SENTINEL}\n"}`, 1, 17],
    ["an unknown escape", `{"en": "${SENTINEL}\\q"}`, 1, 18],
    ["an unterminated string", `{"en": "${SENTINEL}`, 1, 17],
    ["an unclosed object", `{"en": "${SENTINEL}"`, 1, 18],
    ["a file cut before a value", `{"en": "${SENTINEL}", "pt-BR":`, 1, 28],
    ["text after the value", `null\n\n${SENTINEL}`, 3, 1],
    ["an empty file", "", 1, 1],
    ["a byte order mark", `\uFEFF{"en": "${SENTINEL}"}`, 1, 1],
  ])("points at %s without quoting it", (_name, profile, line, column) => {
    const message = messageOf({ profile })
    expect(message).toContain(`profile.json: is not valid JSON at line ${line}, column ${column}`)
    expect(message).not.toContain(SENTINEL)
  })

  it.each([
    ["CR", "\r"],
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("counts each %s line break once", (_name, eol) => {
    const cases: [string, number, number][] = [
      [`{${eol}  "en": ${SENTINEL}${eol}}`, 2, 9],
      [`{${eol}  "en": "${SENTINEL}"${eol}  "pt-BR": null}`, 3, 3],
      [`{${eol}  "en": `, 2, 9],
      [`{${eol}${eol}  "en": "${SENTINEL}",${eol}`, 4, 1],
    ]
    for (const [profile, line, column] of cases) {
      const message = messageOf({ profile })
      expect(message.split("\n")).toContain(
        `  profile.json: is not valid JSON at line ${line}, column ${column}`
      )
      expect(message).not.toContain(SENTINEL)
      expect(message).not.toContain("\r")
    }
  })

  it("keeps the line breaks of valid content", () => {
    const profile = '{\r\n"en": {"headline": "a\\r\\nb", "introduction": "c\\rd"},\r"pt-BR": null}'
    expect(readContent(textsOf({ profile }), NOW).profile.en).toEqual({
      headline: "a\r\nb",
      introduction: "c\rd",
    })
  })

  it("finds the position in a large file", () => {
    const profile = `[${`"${"x".repeat(98)}",\n`.repeat(20_000)}${SENTINEL}]`
    expect(messageOf({ profile })).toContain(
      "profile.json: is not valid JSON at line 20001, column 1"
    )
  })

  it("names every file with a syntax problem", () => {
    const message = messageOf({ experience: "[", site: `{"${SENTINEL}"}` })
    expect(message).toContain("experience.json: is not valid JSON")
    expect(message).toContain("site.json: is not valid JSON")
    expect(message).not.toContain(SENTINEL)
  })
})

/** The whole message, so that nothing else of the file can be in it. */
const refusal = (...problems: string[]) =>
  ["Invalid site content in apps/web/content:", ...problems].join("\n  ")

describe("keys repeated in the same object", () => {
  // `@@` marks the key that repeats another one, and is not in the text that is read.
  it.each<[string, keyof ReturnType<typeof textsOf>, string]>([
    ["a language", "profile", `{"en":null,@@"en":null,"pt-BR":null}`],
    [
      "a language written with an escape",
      "profile",
      String.raw`{"en":null,@@"\u0065n":null,"pt-BR":null}`,
    ],
    [
      "a field of a nested object",
      "profile",
      String.raw`{"en":{"headline":"SENTINEL",@@"head\u006Cine":"SENTINEL","introduction":"a"},"pt-BR":null}`,
    ],
    ["a field of a later item", "experience", `[{"id":"a"},{"id":"b",@@"id":"SENTINEL"}]`],
    [
      "a field after the objects and lists inside its object",
      "experience",
      `[{"text":{"en":{"text":1}},"technologies":[{"text":2}],@@"text":null}]`,
    ],
    ["a link", "projects", `[{"id":"a","links":{"live":"SENTINEL",@@"live":"SENTINEL"}}]`],
    [
      "a field of an object in a nested list",
      "site",
      `{"channels":{"en":[{"kind":"email"},{"kind":"email",@@"kind":"SENTINEL"}]}}`,
    ],
    ["an unknown key", "site", `{"SENTINEL":1,"channels":null,@@"SENTINEL":2}`],
    ["a numeric key", "profile", `{"en":null,"7":1,"pt-BR":null,@@"7":2}`],
    ["an empty key", "profile", `{"":1,@@"":2}`],
    ["the prototype", "profile", String.raw`{"__proto__":{},@@"\u005f_proto__":{}}`],
    ["a name of the prototype", "profile", `{"toString":1,@@"toString":2}`],
    [
      "a key with quotes and backslashes",
      "profile",
      String.raw`{"a\"\\":1,"b":2,@@"a\u0022\u005c":3}`,
    ],
    ["a key with an optional escape", "profile", String.raw`{"a/b":1,@@"a\/b":2}`],
    ["a key outside the basic plane", "profile", String.raw`{"😀":1,@@"\ud83d\uDE00":2}`],
    ["a key with spaces before the colon", "profile", `{ "en" \t: null , @@"en"\t : null }`],
    [
      "a key after values that look like JSON",
      "profile",
      String.raw`{"en":"}{\"en\":[\\","a":"\\\"}",@@"en":"]"}`,
    ],
  ])("refuses %s and points at the second one", (_name, file, marked) => {
    const column = marked.indexOf("@@") + 1
    expect(messageOf({ [file]: marked.replace("@@", "") })).toBe(
      refusal(`${file}.json: has a repeated key at line 1, column ${column}`)
    )
  })

  it.each([
    ["CR", "\r"],
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("counts each %s line break once", (_name, eol) => {
    const profile = ["{", '  "en": "a\\r\\nb",', "", '  "pt-BR": null, "en": null', "}"].join(eol)
    expect(messageOf({ profile })).toBe(
      refusal("profile.json: has a repeated key at line 4, column 18")
    )
  })

  it.each([
    ["plain", SENTINEL],
    ["with a line break", `${SENTINEL}\nprofile.json: forged`],
    ["with a terminal sequence", `\u001b[31m${SENTINEL}\u0007`],
    ["with a direction override", `\u202e${SENTINEL}`],
  ])("never repeats a key %s", (_name, name) => {
    const key = JSON.stringify(name)
    expect(messageOf({ profile: `{\n${key}: "${SENTINEL}",\n${key}: "${SENTINEL}"\n}` })).toBe(
      refusal("profile.json: has a repeated key at line 3, column 1")
    )
  })

  it("reports every repetition, together with the syntax problems of other files", () => {
    const message = messageOf({
      profile: '{"en":1,"en":2,\n"a":{"b":1,"b":2},"en":3}',
      experience: "[",
      site: '{"channels":1,"channels":2}',
    })
    expect(message).toBe(
      refusal(
        "profile.json: has a repeated key at line 1, column 9",
        "profile.json: has a repeated key at line 2, column 12",
        "profile.json: has a repeated key at line 2, column 19",
        "experience.json: is not valid JSON at line 1, column 2",
        "site.json: has a repeated key at line 1, column 15"
      )
    )
  })

  it("finds a key below any number of levels", () => {
    const levels = 100_000
    const profile = `${'{"a":['.repeat(levels)}{"b":1,"b":2}${"]}".repeat(levels)}`
    expect(messageOf({ profile })).toBe(
      refusal(`profile.json: has a repeated key at line 1, column ${levels * 6 + 8}`)
    )
  })

  it("finds many repetitions in a large file", () => {
    const lines = 50_000
    const profile = `{"en":"${"\\\\x".repeat(500_000)}"${',\n"en":null'.repeat(lines)}}`
    const problems = messageOf({ profile }).split("\n").slice(1)
    expect(problems).toHaveLength(lines)
    expect(problems.at(-1)).toBe(
      `  profile.json: has a repeated key at line ${lines + 1}, column 1`
    )
  })
})

describe("keys that are not repeated", () => {
  it("accepts the same key in other objects, languages and files", () => {
    const text = { organization: "Example", role: "Role", summary: "Text.", results: ["Result."] }
    const experience = [
      experienceItem({ id: "one", text: { en: text, "pt-BR": text } }),
      experienceItem({ id: "two" }),
    ]
    const projects = [projectItem({ id: "one", links: { live: "https://example.com" } })]
    const files = { experience: JSON.stringify(experience), projects: JSON.stringify(projects) }
    expect(readContent(textsOf(files), NOW)).toMatchObject({ experience, projects })
  })

  it("accepts values that look like keys", () => {
    const en = profileText({
      headline: "headline",
      introduction: '{"headline": 1, "headline": 2}',
      biography: ["headline", "headline", '"en":', "\\", '\\"', "}", "{", ":"],
    })
    const profile = JSON.stringify({ en, "pt-BR": null })
    expect(readContent(textsOf({ profile }), NOW).profile.en).toEqual(en)
  })

  it.each([
    ["in case", '"EN":1,"En":2'],
    ["in spaces", '"en ":1," en":2'],
    ["in the form of an accent", String.raw`"\u00e9":1,"e\u0301":2`],
    ["in half of a character", String.raw`"\ud83d":1,"\ud83e":2`],
  ])("leaves names that differ %s to the schema", (_name, keys) => {
    expect(messageOf({ profile: `{"en":null,${keys},"pt-BR":null}` })).toBe(
      refusal("profile.json: has 2 unknown keys (numbers 2, 3 of 4)")
    )
  })

  it("leaves a single key named like the prototype to the schema", () => {
    expect(messageOf({ profile: '{"en":null,"pt-BR":null,"__proto__":1}' })).toBe(
      refusal("profile.json: has an unknown key (number 3 of 3)")
    )
  })

  it("keeps the path of a repeated ID and of a repeated slug", () => {
    const projects = JSON.stringify([projectItem(), projectItem()])
    expect(messageOf({ projects })).toBe(
      refusal("projects.json: 1.id: is repeated", "projects.json: 1.text.en.slug: is repeated")
    )
  })
})

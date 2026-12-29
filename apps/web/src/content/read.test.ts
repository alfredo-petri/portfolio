import { describe, expect, it } from "vitest"

import { emptyContent, projectItem } from "@/test/content"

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

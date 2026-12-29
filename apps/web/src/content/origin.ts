import { createHash } from "node:crypto"

import type { SiteContent } from "./schema.ts"
import type { ContentSource } from "./source.ts"

/** The text of each content file, as it was read. */
export type ContentFiles = Readonly<Record<keyof SiteContent, string>>

/** What the build knows about the test files: only hashes, never a text of them. */
export interface ContentDigests {
  readonly files: ContentFiles
  readonly traces: readonly string[]
}

const FILES = ["profile", "experience", "projects", "site"] as const

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

const textsOf = (value: unknown): string[] => {
  if (typeof value === "string") return [value.trim().replace(/\s+/g, " ")]
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsOf) : []
}

/**
 * The sentences (four words or more) and the addresses of a value. An ID or a slug has neither spaces
 * nor colons, so none is ever compared: the site may use any that the schema accepts.
 */
export const distinctiveTextsOf = (value: unknown): string[] =>
  textsOf(value).filter((text) => text.split(" ").length >= 4 || /^(?:https|mailto):/.test(text))

const tracesOf = (value: unknown): string[] => distinctiveTextsOf(value).map(sha256)

export const digestsOf = (files: ContentFiles): ContentDigests => ({
  files: {
    profile: sha256(files.profile),
    experience: sha256(files.experience),
    projects: sha256(files.projects),
    site: sha256(files.site),
  },
  traces: [
    ...new Set(FILES.flatMap((file) => tracesOf(JSON.parse(files[file]) as unknown))),
  ].sort(),
})

/**
 * Stops a build that read the files of the other source, all or some. The test build takes the four
 * files byte by byte. The site is not known in advance, so its build refuses what it can only have
 * from the test ones. The error names files, never what is in them.
 */
export const assertContentSource = (
  source: ContentSource,
  files: ContentFiles,
  content: SiteContent,
  test: ContentDigests
): void => {
  const known = new Set(test.traces)
  const wrong = FILES.filter((file) =>
    source === "test"
      ? sha256(files[file]) !== test.files[file]
      : tracesOf(content[file]).some((trace) => known.has(trace))
  )
  if (wrong.length === 0) return
  const problem =
    source === "test"
      ? "WEB_CONTENT=test needs the files of apps/web/test/content in place of content"
      : "Test content was read without WEB_CONTENT=test"
  throw new Error(`${problem}: ${wrong.map((file) => `${file}.json`).join(", ")}`)
}

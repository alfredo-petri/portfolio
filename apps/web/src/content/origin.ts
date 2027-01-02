import { join, resolve } from "node:path"

import { closedError } from "./closed-error.ts"
import {
  type BuildPlugin,
  checkedFiles,
  type CheckPlugin,
  consumedFiles,
  type LaterPlugin,
  openText,
  sha256,
} from "./consumed.ts"
import type { SiteContent } from "./schema.ts"
import type { ContentSource } from "./source.ts"

type ContentFile = keyof SiteContent

/** The text of each content file, as it was read. */
export type ContentFiles = Readonly<Record<ContentFile, string>>
/** The SHA-256 of each content file. */
export type ContentDigests = Readonly<Record<ContentFile, string>>

export const CONTENT_FILES = ["profile", "experience", "projects", "site"] as const

/**
 * A mark written on purpose in every item of the test files, followed by the name of the file. It is
 * not a word of any language, so looking for it never confuses a text of the site with them.
 */
export const TEST_CONTENT_SENTINEL = "fixture-7c1e90-"

/** The four files of a folder, by their bytes. The refusal only names the ones that are not a text. */
export const openContentFiles = (folder: string): ContentFiles => {
  const unread: string[] = []
  const open = (file: ContentFile): string => {
    const text = openText(join(folder, `${file}.json`))
    if (text === undefined) unread.push(`content/${file}.json`)
    return text ?? ""
  }
  const files = {
    profile: open("profile"),
    experience: open("experience"),
    projects: open("projects"),
    site: open("site"),
  }
  if (unread.length > 0) throw closedError(`The content cannot be read: ${unread.join(", ")}`)
  return files
}

export const digestsOf = (files: ContentFiles): ContentDigests => ({
  profile: sha256(files.profile),
  experience: sha256(files.experience),
  projects: sha256(files.projects),
  site: sha256(files.site),
})

/** The form of WEB_CONTENT_SHA256, always with the four files and in the same order. */
export const serializeDigests = (digests: ContentDigests): string =>
  CONTENT_FILES.map((file) => `${file}:${digests[file]}`).join(",")

/**
 * The files of the checkout, when the build runs on a copy of it. Who starts the build takes them
 * from the commit before anything is copied or mounted.
 */
export const checkoutDigests = (
  env: Readonly<Record<string, string | undefined>>
): ContentDigests | undefined => {
  const value = env.WEB_CONTENT_SHA256
  if (value === undefined) return undefined
  const form = CONTENT_FILES.map((file) => `${file}:(?<${file}>[0-9a-f]{64})`).join(",")
  const found = new RegExp(`^${form}$`).exec(value)?.groups
  if (!found) throw new Error("Invalid WEB_CONTENT_SHA256: it needs the SHA-256 of the four files")
  const { profile = "", experience = "", projects = "", site = "" } = found
  return { profile, experience, projects, site }
}

const refuse = (problem: string, wrong: readonly ContentFile[]): void => {
  if (wrong.length === 0) return
  throw new Error(`${problem}: ${wrong.map((file) => `${file}.json`).join(", ")}`)
}

/**
 * Stops a build that read other files, all or some. Each build knows its four files exactly: the
 * isolated one by the versioned hashes, and the one of the site by the hashes of the checkout. The
 * error names files, never what is in them.
 */
export const assertContentSource = (
  source: ContentSource,
  files: ContentFiles,
  { test, checkout }: { test: ContentDigests; checkout: ContentDigests | undefined }
): void => {
  const read = digestsOf(files)
  const differentFrom = (expected: ContentDigests) =>
    CONTENT_FILES.filter((file) => read[file] !== expected[file])
  if (source === "test") {
    if (checkout) throw new Error("Invalid WEB_CONTENT_SHA256: test content is not of the checkout")
    refuse(
      "WEB_CONTENT=test needs the files of apps/web/test/content in place of content",
      differentFrom(test)
    )
    return
  }
  refuse(
    "Test content was read without WEB_CONTENT=test",
    CONTENT_FILES.filter((file) => files[file].includes(TEST_CONTENT_SENTINEL))
  )
  if (checkout) refuse("The content is not the one of the checkout", differentFrom(checkout))
}

/** The content that the pages are built from is the one that the configuration checked, by its bytes. */
export const consumedContent = (
  folder: string,
  checked: ContentDigests
): { plugin: BuildPlugin; later: LaterPlugin } =>
  consumedFiles({
    ...{ name: "portfolio-consumed-content", what: "content" },
    ...{ folder, checked, names: CONTENT_FILES },
    fixtureFolder: resolve(folder, "../test/content"),
    strange: "The content was imported from another place or in another way",
  })

/**
 * Takes the place of `content-checked.ts`. Only the pages that are generated use the content today; a script of
 * the server may use it, and has the two checks of `consumedContent`, without any hash.
 */
export const checkedContent = (folder: string, checked: ContentDigests): { plugin: CheckPlugin } =>
  checkedFiles({
    ...{ name: "portfolio-checked-content", source: resolve(folder, "../src"), checked },
    ...{ user: "content/index.ts", place: "content/content-checked.ts" },
    exported: "differentContent",
    elsewhere: "unchecked",
  })

// The texts of the pages for the tests of the images, with the content as the build validates it. What they are and
// how to find them is in scripts/page-texts.mts, which needs no package.
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { readContent } from "../../../../apps/web/src/content/read.ts"
import type { SiteContent } from "../../../../apps/web/src/content/schema.ts"
import type { Locale } from "../../../../apps/web/src/i18n/routes.ts"
import { openSeoFiles } from "../../../../apps/web/src/site/seo-origin.ts"
import { readSeo } from "../../../../apps/web/src/site/seo-texts.ts"
import { catalogOf, type Origin, type Source } from "../../../../scripts/page-texts.mts"

export { withWholeValues } from "../../../../apps/web/src/content/text-matches.ts"
export {
  commonTexts,
  contentTexts,
  MARKS,
  type Origin,
  type OwnText,
  placesIn,
  seoTexts,
  type Sought,
  soughtOf,
  type Source,
} from "../../../../scripts/page-texts.mts"

export const readOrigin = (root: string, source: Source): Origin => {
  const base = join(root, "apps/web", source === "test" ? "test" : "")
  const text = (file: keyof SiteContent): string => {
    try {
      const bytes = readFileSync(join(base, "content", `${file}.json`))
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      // The system would say its path.
      throw new Error(`the ${source} content cannot be read: ${file}.json`)
    }
  }
  const files = {
    profile: text("profile"),
    experience: text("experience"),
    projects: text("projects"),
    site: text("site"),
  }
  // Both refuse without a word of the files.
  return {
    source,
    seo: readSeo(openSeoFiles(join(base, "seo"))),
    content: readContent(files, new Date()),
  }
}

const ROOT = resolve(import.meta.dirname, "../../../..")

// A text of the interface, by the names that the code gives to it.
export const messageOf = (locale: Locale, ...keys: readonly string[]): string => {
  const text = keys.reduce<unknown>(
    (value, key) =>
      typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined,
    catalogOf(ROOT, locale)
  )
  if (typeof text !== "string" || text.trim() === "") {
    throw new Error(`no message ${keys.join(".")} in ${locale}`)
  }
  return text
}

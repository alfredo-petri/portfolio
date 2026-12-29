import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import type { ContentFiles } from "../content/origin.ts"
import { readContent } from "../content/read.ts"
import type { SiteContent } from "../content/schema.ts"

/** The files that only the image with test content is built from. */
export const TEST_CONTENT = resolve(import.meta.dirname, "../../test/content")

/** Every text of those files has one of these words, so that finding none proves their absence. */
export const INVENTED = /fictional|fict[ií]ci/i

export const testContentFiles = (): ContentFiles => {
  const text = (file: string) => readFileSync(join(TEST_CONTENT, `${file}.json`), "utf8")
  return {
    profile: text("profile"),
    experience: text("experience"),
    projects: text("projects"),
    site: text("site"),
  }
}

export const readTestContent = (now: Date): SiteContent => readContent(testContentFiles(), now)

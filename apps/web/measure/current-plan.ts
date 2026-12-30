import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { sitePages } from "../src/content/pages.ts"
import type { SiteContent } from "../src/content/schema.ts"
import type { SitePages } from "../src/i18n/routes.ts"
import { MeasurementError } from "./failures.ts"
import { type Plan, planOf } from "./plan.ts"

const APP = resolve(import.meta.dirname, "..")

const SOURCES = { real: "content", test: "test/content" } as const

/**
 * The builds validate the files and say where one is wrong; here only their pages count, and nothing has to
 * be installed. The parser would repeat a part of the text and the system its path, so an error only says
 * which of the two contents it is of.
 */
const pagesOf = (app: string, source: keyof typeof SOURCES): SitePages => {
  const read = (file: string): unknown =>
    JSON.parse(readFileSync(join(app, SOURCES[source], `${file}.json`), "utf8"))
  try {
    return sitePages({
      profile: read("profile"),
      experience: read("experience"),
      projects: read("projects"),
      site: read("site"),
    } as SiteContent)
  } catch {
    throw new MeasurementError(`the ${source} content cannot be read to plan the pages`)
  }
}

export const currentPlan = (app = APP): Plan =>
  planOf({ real: pagesOf(app, "real"), test: pagesOf(app, "test") })

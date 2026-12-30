import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { sitePages } from "../src/content/pages.ts"
import type { SiteContent } from "../src/content/schema.ts"
import type { SitePages } from "../src/i18n/routes.ts"
import { type Plan, planOf } from "./plan.ts"

const APP = resolve(import.meta.dirname, "..")

/** The builds validate the files; here only their pages count, and nothing has to be installed. */
const pagesOf = (app: string, folder: string): SitePages => {
  const read = (file: string): unknown =>
    JSON.parse(readFileSync(join(app, folder, `${file}.json`), "utf8"))
  return sitePages({
    profile: read("profile"),
    experience: read("experience"),
    projects: read("projects"),
    site: read("site"),
  } as SiteContent)
}

export const currentPlan = (app = APP): Plan =>
  planOf({ real: pagesOf(app, "content"), test: pagesOf(app, "test/content") })

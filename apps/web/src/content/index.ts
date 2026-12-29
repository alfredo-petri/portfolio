import experience from "../../content/experience.json"
import profile from "../../content/profile.json"
import projects from "../../content/projects.json"
import site from "../../content/site.json"

import { sitePages } from "./pages.ts"
import { parseContent } from "./schema.ts"

/** Validated when the configuration loads, so invalid content stops the build before any page. */
export const content = parseContent({ profile, experience, projects, site }, new Date())

export const pages = sitePages(content)

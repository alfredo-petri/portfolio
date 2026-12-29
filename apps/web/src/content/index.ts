import experience from "../../content/experience.json?raw"
import profile from "../../content/profile.json?raw"
import projects from "../../content/projects.json?raw"
import site from "../../content/site.json?raw"

import { sitePages } from "./pages.ts"
import { readContent } from "./read.ts"

/** Validated when the configuration loads, so invalid content stops the build before any page. */
export const content = readContent({ profile, experience, projects, site }, new Date())

export const pages = sitePages(content)

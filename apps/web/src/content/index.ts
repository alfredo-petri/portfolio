import experience from "../../content/experience.json?raw"
import profile from "../../content/profile.json?raw"
import projects from "../../content/projects.json?raw"
import site from "../../content/site.json?raw"

import type { ContentFiles } from "./origin.ts"
import { sitePages } from "./pages.ts"
import { readContent } from "./read.ts"

export const files: ContentFiles = { profile, experience, projects, site }

/** Validated when the configuration loads, so invalid content stops the build before any page. */
export const content = readContent(files, new Date())

export const pages = sitePages(content)

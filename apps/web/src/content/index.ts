import experience from "../../content/experience.json?raw"
import profile from "../../content/profile.json?raw"
import projects from "../../content/projects.json?raw"
import site from "../../content/site.json?raw"

import { assertUnchanged } from "./closed-error.ts"
import { differentContent } from "./content-checked.ts"
import { sitePages } from "./pages.ts"
import { readContent } from "./read.ts"

const files = { profile, experience, projects, site }
// Here every plugin already ended, and no value was read yet.
assertUnchanged("content", differentContent(files))

/** The configuration validates the same files before any page, and these are their bytes. */
export const content = readContent(files, new Date())

export const pages = sitePages(content)

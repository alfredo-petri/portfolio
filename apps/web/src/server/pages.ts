import { readFileSync } from "node:fs"
import { join } from "node:path"

import { z } from "zod"

import { localizePath, type RouteId, type SitePages } from "../i18n/routes.ts"

/** Written by the Node build in `dist/server`: the image has no `content/` to read (RX3). */
export const PAGES_FILE = "pages.json"

/** Each path must be the one registered for that page and language; an absent one is unpublished. */
const versions = (id: RouteId) =>
  z.strictObject({
    en: z.literal(localizePath(id, "en")).optional(),
    "pt-BR": z.literal(localizePath(id, "pt-BR")).optional(),
  })

const sitePagesSchema = z.strictObject({
  home: versions("home").required(),
  about: versions("about"),
  experience: versions("experience"),
  projects: versions("projects"),
  blog: versions("blog"),
  contact: versions("contact"),
})

export const serializePages = (pages: SitePages): string => `${JSON.stringify(pages, null, 2)}\n`

/** A build without a valid list must not start: its sitemap would be silently wrong. */
export const readPages = (serverDir: string): SitePages => {
  try {
    return sitePagesSchema.parse(JSON.parse(readFileSync(join(serverDir, PAGES_FILE), "utf8")))
  } catch {
    throw new Error(`Invalid dist/server/${PAGES_FILE}: rebuild the web with WEB_ADAPTER=node`)
  }
}

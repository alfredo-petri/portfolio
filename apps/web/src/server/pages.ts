import { readFileSync } from "node:fs"
import { join } from "node:path"

import { z } from "zod"

import type { SitePages } from "../i18n/routes.ts"

/** Written by the Node build in `dist/server`: the image has no `content/` to read (RX3). */
export const PAGES_FILE = "pages.json"

const path = z.string().regex(/^\/(?!\/)/)
const versions = z.strictObject({ en: path.optional(), "pt-BR": path.optional() })
const sitePagesSchema = z.strictObject({
  home: versions.required(),
  about: versions,
  experience: versions,
  projects: versions,
  blog: versions,
  contact: versions,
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

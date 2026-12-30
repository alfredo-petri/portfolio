import type { RouteId } from "../src/i18n/routes.ts"
import type { PageState } from "./page-state.ts"

/** One Lighthouse run, with the page that it measured, read in the same navigation. */
export interface Rf1Sample {
  readonly id: string
  readonly run: number
  readonly lighthouse: string
  readonly browser: string
  readonly formFactor: string
  readonly requestedUrl: string
  readonly finalUrl: string
  readonly error: string | null
  readonly performance: number | null
  readonly accessibility: number | null
  readonly cls: number | null
  readonly page: PageState | null
}

export interface ScriptBytes {
  readonly bytes: number
  readonly gzip: number
  readonly sha256: string
}
/** `name` is the whole path, with the hash of the file. */
export type ExternalScript = ScriptBytes & { readonly name: string }
/** `position` counts every script of the page, so a change of order shows. */
export type InlineScript = ScriptBytes & { readonly position: number; readonly type: string }

/** One load in a clean context: the bodies that the browser received, and no other request. */
export interface Rf2Sample {
  readonly id: string
  readonly requestedUrl: string
  readonly external: readonly ExternalScript[]
  readonly inline: readonly InlineScript[]
  /** JSON-LD and other data blocks, which never run. */
  readonly inert: readonly InlineScript[]
  /** Scripts that the page or another script needs, and that did not arrive as JavaScript. */
  readonly missing: readonly string[]
  readonly page: PageState | null
}

/** Compressed JavaScript of a page, with the RUM (RF2). */
export const RF2_BUDGETS: Readonly<Record<RouteId, number>> = {
  home: 105_624,
  about: 105_624,
  experience: 105_624,
  blog: 105_624,
  projects: 107_672,
  contact: 150_000,
}

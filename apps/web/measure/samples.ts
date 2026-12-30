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
/**
 * `name` is the whole path, with the hash of the file. The budget counts each body that arrived, and not
 * one that the browser had kept. `runs` only counts in the comparison.
 */
export type ExternalScript = ScriptBytes & {
  readonly name: string
  readonly received: number
  readonly runs: number
}
/** `position` counts every script of the page, so a change of order shows. */
export type InlineScript = ScriptBytes & {
  readonly position: number
  readonly type: string
  /** 0 when the browser refused it, as a content policy does. */
  readonly runs: number
}

/** Code that ran without a file or a place in the document, such as a script that another one inserts. */
export type AddedScript = ScriptBytes & { readonly type: "classic" | "module" }

/** What the measurement cannot tell, and how the report says it. */
export const UNMEASURED = {
  worker: "a worker started, and what it ran was not measured",
  "shared worker": "a shared worker started, and what it ran was not measured",
  "service worker": "a service worker started, and what it ran was not measured",
  process: "the workers of the page are not known",
  untraced: "a script ran or arrived, and its origin is not known",
} as const
export type Unmeasured = keyof typeof UNMEASURED

/** One load in a clean context: the bodies that the browser received, and no other request. */
export interface Rf2Sample {
  readonly id: string
  readonly requestedUrl: string
  readonly external: readonly ExternalScript[]
  readonly inline: readonly InlineScript[]
  readonly added: readonly AddedScript[]
  /** JSON-LD and other data blocks, which never run. */
  readonly inert: readonly InlineScript[]
  /** Scripts that the page or another script needs, and that did not arrive as JavaScript or run. */
  readonly missing: readonly string[]
  /** What ran and is in no list. Any of them refuses the sample. */
  readonly unmeasured: readonly Unmeasured[]
  readonly page: PageState | null
}

/** What the RUM of a page sent when the page was left, in a visit apart from the samples. */
export interface RumProof {
  readonly id: string
  readonly requestedUrl: string
  readonly sent: number
  /** The version and the commit that it says, as in the page. */
  readonly build: string
  readonly route: string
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

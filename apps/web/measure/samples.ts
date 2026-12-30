import type { RouteId } from "../src/i18n/routes.ts"
import type { Text } from "./evidence.ts"
import type { PageState } from "./page-state.ts"

/** One Lighthouse run, with the page that it measured, read in the same navigation. */
export interface Rf1Sample {
  readonly id: string
  readonly run: number
  readonly lighthouse: Text
  readonly browser: Text
  readonly formFactor: Text
  readonly requestedUrl: Text
  readonly finalUrl: Text
  readonly error: Text | null
  readonly performance: number | null
  readonly accessibility: number | null
  readonly cls: number | null
  readonly page: PageState | null
}

/**
 * Where a script is, told by its kind and by the digest of the whole address. A blob has an address made
 * for each page, and code that another script only inserts has none: neither has a digest.
 */
export interface ScriptAddress {
  /** `own` is a file of the measured server, whatever its port, and `foreign` one of any other. */
  readonly kind: "own" | "foreign" | "data" | "blob" | "bare" | "other" | "none"
  readonly sha256: string | null
}

/** How many times the browser began to evaluate a script. It may have failed after that. */
export interface Modes {
  readonly classic: number
  readonly module: number
}
/** In one document: the page, or a frame of it, told by its address. */
export type Runs = Modes & { readonly frame: ScriptAddress | null }

export interface ScriptBytes {
  readonly bytes: number
  readonly gzip: number
  readonly sha256: string
}
/**
 * `from` has the addresses that led to it, when it moved. The budget counts each body that arrived, and
 * not one that the browser had kept. `runs` only counts in the comparison, and tells apart the documents
 * and the two ways of running a file: as a module once in each document, and as a classic script each time.
 */
export type ExternalScript = ScriptBytes & {
  readonly address: ScriptAddress
  readonly from: readonly ScriptAddress[]
  readonly received: number
  readonly runs: readonly Runs[]
}
/** `position` counts every script of the page, so a change of order shows. */
export type InlineScript = ScriptBytes & {
  readonly position: number
  readonly type: string
  /** 0 when the browser refused it, as a content policy does. */
  readonly runs: number
}

/** Code that ran without a file or a place in the document, such as a script that another one inserts. */
export type AddedScript = ScriptBytes & {
  readonly type: "classic" | "module"
  readonly address: ScriptAddress
  /** The frame that ran it, or nothing for the page. */
  readonly frame: ScriptAddress | null
}

/** What the measurement cannot tell, and how the report says it. */
export const UNMEASURED = {
  worker: "a worker started, and what it ran was not measured",
  "shared worker": "a shared worker started, and what it ran was not measured",
  "service worker": "a service worker started, and what it ran was not measured",
  process: "the workers of the page are not known",
  untraced: "a script ran or arrived, and its origin is not known",
  idle: "a script was read and did not run",
  error: "the page did not handle an error while it started",
  unready: "the page was not ready before its limit",
} as const
export type Unmeasured = keyof typeof UNMEASURED

/** One load in a clean context: the bodies that the browser received, and no other request. */
export interface Rf2Sample {
  readonly id: string
  readonly requestedUrl: Text
  readonly external: readonly ExternalScript[]
  readonly inline: readonly InlineScript[]
  readonly added: readonly AddedScript[]
  /** JSON-LD and other data blocks, which never run. */
  readonly inert: readonly InlineScript[]
  /** Scripts that the page or another script needs, and that did not arrive as JavaScript or run. */
  readonly missing: readonly ScriptAddress[]
  /** What no list tells of the scripts of the page. Any of them refuses the sample. */
  readonly unmeasured: readonly Unmeasured[]
  readonly page: PageState | null
}

/** What the RUM of a page sent when the page was left, in a visit apart from the samples. */
export interface RumProof {
  readonly id: string
  readonly requestedUrl: Text
  /** Messages that the endpoint of the RUM accepts, by its own contract. */
  readonly sent: number
  /** Messages to it that break that contract. */
  readonly refused: number
  /** The version and the commit that it says, as in the page. */
  readonly build: Text
  readonly route: Text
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

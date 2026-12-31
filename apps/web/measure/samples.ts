import type { RouteId } from "../src/i18n/routes.ts"
import type { PageEvidence, Text } from "./evidence.ts"
import type { PageState } from "./page-state.ts"
import type { CategoryScore } from "./scores.ts"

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
  readonly performance: CategoryScore | null
  readonly accessibility: CategoryScore | null
  readonly cls: number | null
  readonly page: PageEvidence | null
}
/** The same run before evidence.ts, with the page as the browser read it. */
export type Rf1Capture = Omit<Rf1Sample, "page"> & { readonly page: PageState | null }

/**
 * Where a script is, told by its kind and by the digest of the whole address, with its fragment. Code that
 * another script only inserts has none, and a blob has a part made for each page, which is left out.
 */
export interface ScriptAddress {
  /** `own` is a file of the measured server, whatever its port, and `foreign` one of any other. */
  readonly kind: "own" | "foreign" | "data" | "blob" | "bare" | "other" | "none"
  readonly sha256: string | null
  /**
   * Only for a file whose address has a fragment, even an empty one: the digest of the address that goes
   * to the network, which has none. It is what ties a run or a step to what arrived.
   */
  readonly transport?: string
}

/** How many times the browser began to evaluate a script. It may have failed after that. */
export interface Modes {
  readonly classic: number
  readonly module: number
}

export interface ScriptBytes {
  readonly bytes: number
  readonly gzip: number
  readonly sha256: string
}
/**
 * What arrived for an address, which has no fragment on the network. `from` has the addresses that led to
 * it, when it moved. The budget counts each body that arrived, and not one that the browser had kept.
 */
export type ExternalScript = ScriptBytes & {
  readonly address: ScriptAddress
  readonly from: readonly ScriptAddress[]
  readonly received: number
  /**
   * The digest of the code as the browser reads it in a classic script, written in UTF-8. `sha256` is of the
   * bytes: the same code may come in other bytes, as with a mark at its start, and the same bytes be another
   * code in another encoding.
   */
  readonly textSha256: string
  /** The same one in a module, which is always read in UTF-8, so the same bytes always have the same one. */
  readonly moduleTextSha256: string
}
/** A script tag of the page with an address, in its place and as it is written, whether it ran or not. */
export interface DeclaredTag {
  readonly position: number
  readonly type: "classic" | "module"
  readonly address: ScriptAddress
}
/** One of the files of `external`: what arrived there, by which way, and with which charset it is read. */
export type ArrivedFile = Pick<ExternalScript, "address" | "from" | "sha256" | "textSha256">
/**
 * How a document asked for one of the files of `external`: each address of the way with its fragment, which
 * only the document has, ending in the one of the file. One that did not move has a single address. It is
 * not one more body.
 */
export interface AskedFile {
  readonly way: readonly ScriptAddress[]
  readonly file: ArrivedFile
  /** The requests of something that runs it, and the ones that only had it ready. */
  readonly times: number
  readonly ahead: number
}
/** A file that a document ran: as a module once, and as a classic script each time. */
export type FileRun = Modes & {
  /** The address that the browser gave it, with the fragment when that is known for certain. */
  readonly address: ScriptAddress
  readonly file: ArrivedFile
  /** The digest of the code that the browser said it ran, and not one that the file has. */
  readonly textSha256: string
}
/**
 * All that one document ran, and how it asked for each file: the page, or a frame of it, told by its address. Two frames may have the same one, so each document is compared whole.
 */
export interface DocumentScripts {
  readonly frame: ScriptAddress | null
  readonly files: readonly FileRun[]
  readonly asked: readonly AskedFile[]
  readonly added: readonly AddedScript[]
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
  integrity: "the browser refused a file for its integrity",
} as const
export type Unmeasured = keyof typeof UNMEASURED

/** One load in a clean context: the bodies that the browser received, and no other request. */
export interface Rf2Sample {
  readonly id: string
  readonly requestedUrl: Text
  readonly external: readonly ExternalScript[]
  readonly inline: readonly InlineScript[]
  readonly declared: readonly DeclaredTag[]
  /** The page and each frame that ran something. */
  readonly documents: readonly DocumentScripts[]
  /** JSON-LD and other data blocks, which never run. */
  readonly inert: readonly InlineScript[]
  /** Scripts that the page or another script needs, and that did not arrive as JavaScript or run. */
  readonly missing: readonly ScriptAddress[]
  /** What no list tells of the scripts of the page. Any of them refuses the sample. */
  readonly unmeasured: readonly Unmeasured[]
  readonly page: PageEvidence | null
}
/** Only what a load says of the scripts, which is the same before and after evidence.ts. */
export type Rf2Scripts = Omit<Rf2Sample, "page">
/** The same load before evidence.ts, with the page as the browser read it. */
export type Rf2Capture = Rf2Scripts & { readonly page: PageState | null }

/** What the RUM of a page sent when the page was left, in a visit apart from the samples. */
export interface RumProof {
  readonly id: string
  readonly requestedUrl: Text
  /** Messages of the page itself that the endpoint of the RUM accepts, by its own contract. */
  readonly sent: number
  /** Any other request that is not a read, of any document of the visit. */
  readonly refused: number
  /** The version and the commit that it says, as in the page. */
  readonly build: Text
  readonly route: Text
  /** The one that the page had when it was told that it was left, and not the one that was asked for. */
  readonly theme: Text
  /** What the browser of the visit showed to the page, and not what it was asked to be. */
  readonly profile: Text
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

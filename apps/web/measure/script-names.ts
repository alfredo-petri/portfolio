import { createHash } from "node:crypto"

import type { ScriptAddress } from "./samples.ts"

// The scripts go to an artifact and to the log of the CI without any address: the page may write anything
// in one. The last job checks this form without installed packages.

const digest = (parts: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex")

/**
 * How the report tells an address: by its kind and by the digest of all of it, with the hash in the name
 * of a file, its query and its fragment, even if they are empty, and, in a `data:` one, its type and its
 * encoding. The port of each image is another one, so the origin only counts in a file of another server.
 * The one of a file with a fragment also has the digest of what goes to the network (`transport`).
 */
export const addressOf = (origin: string, address: string): ScriptAddress => {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(address)?.[1]?.toLowerCase()
  if ((scheme === "http" || scheme === "https") && URL.canParse(address)) {
    const { origin: server, href, username, password } = new URL(address)
    const kind = server === origin ? "own" : "foreign"
    const rest = href.replace(/^[^/]*\/\/[^/?#]*/, "")
    const digestOf = (part: string) =>
      digest([kind, kind === "own" ? "" : server, part, username, password])
    const transport = rest.replace(/#.*$/s, "")
    return {
      ...{ kind, sha256: digestOf(rest) },
      ...(transport === rest ? {} : { transport: digestOf(transport) }),
    }
  }
  if (scheme === "blob") {
    // The identifier in the middle is made for each page.
    const [, server = "", more = ""] = /^blob:(.*?)(?:\/[^/?#]*)?([?#].*)?$/i.exec(address) ?? []
    return { kind: "blob", sha256: digest(["blob", server === origin ? "" : server, more]) }
  }
  const kind = scheme === "data" ? "data" : scheme ? "other" : "bare"
  return { kind, sha256: digest([kind, address]) }
}
/** The address as it goes to the network, which is the one that has what arrives. */
export const transportOf = ({ kind, sha256, transport }: ScriptAddress): ScriptAddress => ({
  kind,
  sha256: transport ?? sha256,
})
/** Code that ran without any address. */
export const NO_ADDRESS: ScriptAddress = { kind: "none", sha256: null }

/** The build names the client of the RUM by the digest of its code, so no other file can pass for it. */
export const isRumClient = (address: ScriptAddress, sha256: string): boolean => {
  const own = "http://127.0.0.1"
  const client = addressOf(own, `${own}/_astro/rum-client.${sha256.slice(0, 10)}.js`)
  return address.kind === client.kind && address.sha256 === client.sha256
}

export const labelOf = ({ kind, sha256 }: ScriptAddress): string =>
  sha256 === null ? kind : `${kind} sha256:${sha256}`

/** The data blocks that a page may have. The type of any other is what the page wrote. */
export const INERT_TYPES = [
  "application/ld+json",
  "application/json",
  "importmap",
  "speculationrules",
  "other",
] as const
export const inertType = (type: string | null): string =>
  INERT_TYPES.find((known) => known === type?.trim().toLowerCase()) ?? "other"

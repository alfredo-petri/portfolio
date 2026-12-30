import { createHash } from "node:crypto"

// The names of the scripts go to an artifact and to the log of the CI, and the last job checks their
// form without installed packages.

const digest = (text: string): string => createHash("sha256").update(text).digest("hex")

/**
 * How the report calls a script: a file by its whole path, with the hash of its name. What a page can
 * write in an address, such as code or a key, is only told by a digest, which still compares.
 */
export const publicName = (origin: string, address: string): string => {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(address)?.[1]?.toLowerCase()
  if ((scheme === "http" || scheme === "https") && URL.canParse(address)) {
    const url = new URL(address)
    const { username, password, search } = url
    const own = url.origin === origin ? "" : url.origin
    const more = username + password + search
    return (
      own +
      url.pathname +
      (more ? ` (sha256:${digest(JSON.stringify([username, password, search]))})` : "")
    )
  }
  // It has an identifier made for each page, so its digest would tell nothing.
  if (scheme === "blob") return "a blob script"
  const kind = scheme === "data" ? "data" : scheme ? "other" : "bare"
  return `a ${kind} script (sha256:${digest(address)})`
}

const FILE = /^(?:https?:\/\/[^/\s?#@]+)?\/[^\s?#]*(?: \(sha256:[0-9a-f]{64}\))?$/
const WITHOUT_FILE = /^a (?:blob script|(?:data|bare|other) script \(sha256:[0-9a-f]{64}\))$/

export const isFileName = (name: string): boolean => FILE.test(name)
export const isScriptName = (name: string): boolean => isFileName(name) || WITHOUT_FILE.test(name)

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

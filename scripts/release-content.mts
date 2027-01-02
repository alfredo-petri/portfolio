// The hashes of the content of the site and of its SEO texts, taken from the commit before a Docker build
// copies the working tree. The build compares them with what it reads (Spec 005, CA-40 and CA-48).
import { execFileSync } from "node:child_process"

import { digestsOf, serializeDigests } from "../apps/web/src/content/origin.ts"
import { LOCALES } from "../apps/web/src/i18n/routes.ts"
import { seoDigestsOf, serializeSeoDigests } from "../apps/web/src/site/seo-origin.ts"
import { seoError } from "../apps/web/src/site/seo-texts.ts"

const committed = (root: string, path: string): Buffer =>
  execFileSync("git", ["-C", root, "show", `HEAD:${path}`], { stdio: ["ignore", "pipe", "pipe"] })

// Every file of a folder, as the build reads it. A refusal only names files of the repository: the error of
// Git has the folder of the machine. Bytes that are not a text are refused here too, because replaced by a
// character they would have the hash of another file.
const textsOf = <Name extends string>(
  what: string,
  folder: string,
  names: readonly Name[],
  read: (path: string) => Buffer
): Record<Name, string> => {
  const unread: string[] = []
  const text = (name: Name): string => {
    const path = `${folder}/${name}.json`
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read(path))
    } catch {
      unread.push(path)
      return ""
    }
  }
  const texts = Object.fromEntries(names.map((name) => [name, text(name)])) as Record<Name, string>
  if (unread.length > 0) {
    throw seoError(`The ${what} of the commit cannot be read: ${unread.join(", ")}`)
  }
  return texts
}

const CONTENT = ["profile", "experience", "projects", "site"] as const

export const checkoutContentSha256 = (root: string, show = committed): string =>
  serializeDigests(
    digestsOf(textsOf("content", "apps/web/content", CONTENT, (path) => show(root, path)))
  )

export const checkoutSeoSha256 = (root: string, show = committed): string =>
  serializeSeoDigests(
    seoDigestsOf(textsOf("SEO texts", "apps/web/seo", LOCALES, (path) => show(root, path)))
  )

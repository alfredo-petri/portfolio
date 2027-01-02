// What the web of an image has to deliver and may not have (Spec 005, CA-48): the files that its build wrote
// and what it answers over HTTP. Only for tests where the packages are installed. A problem is a route or the
// kind of a file, and a place: never a name of a file, a body or what a parser said.
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { isDeepStrictEqual } from "node:util"

import { repeatedKeyPositions } from "../../../../apps/web/src/content/repeated-keys.ts"
import { commonValues, filePathProblems } from "../../../../apps/web/src/content/text-matches.ts"
import { type Locale, LOCALES, localizePath } from "../../../../apps/web/src/i18n/routes.ts"
import { PAGES_FILE, readPages } from "../../../../apps/web/src/server/pages.ts"
import { urlPage } from "../../../../apps/web/src/site/data-urls.ts"
import {
  DISCOVERY_FILES,
  withoutDiscoveryAddresses,
} from "../../../../apps/web/src/site/discovery-files.ts"
import { htmlSearchValues } from "../../../../apps/web/src/site/html.ts"
import {
  notFoundSeoProblems,
  seoResidue,
  withoutThemeMetadata,
} from "../../../../apps/web/src/site/seo-html.ts"
import { seoProblems } from "../../../../apps/web/src/site/seo-output.ts"
import type { SiteSeo } from "../../../../apps/web/src/site/seo-texts.ts"
import { pathsIn, unpublishedParts } from "../../../../apps/web/src/test/published.ts"
import { placesInValues } from "../../../../scripts/page-texts.mts"
import type { Answer } from "./web-answer.mts"
import {
  contentTexts,
  MARKS,
  messageOf,
  type Origin,
  type Sought,
  soughtOf,
  placesIn,
  seoTexts,
  withWholeValues,
} from "./web-texts.mts"

// What an image has to show and may not have, by its own origin and the other one.
export type Expected = {
  seo: SiteSeo
  site: string
  // The SEO of both, also when it is the same: no file has it, and a home only in its places. Of the content,
  // only the one of the other: its own is in no page yet, and nothing forbids it.
  sought: readonly Sought[]
  // The marks that no byte of the image may have.
  marks: readonly OwnMark[]
  // The places whose text could be there by itself, and that have no field to be found by.
  free: readonly string[]
}
type OwnMark = (typeof MARKS)[number]

export const expectedOf = (
  own: Origin,
  other: Origin,
  common: readonly string[],
  site: string
): Expected => {
  const ownContent = contentTexts(own).map(({ text }) => text)
  const anywhere = [...common, ...ownContent]
  const [ofContent, ofSeo] = MARKS
  const isOther = other.source === "test"
  const content = contentTexts(other).filter(
    ({ text }) => !ownContent.some((one) => one.includes(text))
  )
  const seo = [...seoTexts(own), ...seoTexts(other)]
  const { sought, free } = soughtOf(
    [
      ...seo,
      ...content,
      // Out of its places, the one of the SEO is wrong in both images.
      ...(ofSeo ? [ofSeo] : []),
      ...(isOther && ofContent ? [ofContent] : []),
    ],
    anywhere
  )
  const whole = withWholeValues(sought, seo, [...commonValues(common, site), ...ownContent])
  return { seo: own.seo, site, sought: whole, marks: isOther ? MARKS : [], free }
}

export const HOMES: readonly (readonly [file: string, locale: Locale])[] = [
  ["client/index.html", "en"],
  ["client/pt-br/index.html", "pt-BR"],
]
export const NOT_FOUND = "client/404.html"
const PAGES = `server/${PAGES_FILE}`

const residueOf = (html: string, seo: SiteSeo[Locale], site: string): string | undefined => {
  try {
    return seoResidue(html, seo, "home", site)
  } catch {
    return undefined
  }
}

/** Adds the browser's reading to the byte search. Only callers of a Home may take out its proven positions. */
export const htmlTextPlaces = (html: Buffer | string, sought: readonly Sought[]): string[] => {
  function* surfaces() {
    for (const file of html.toString().split("\0")) {
      const page = urlPage()
      const bytes = { text: file, rawHtml: true, writes: page, urlContext: "page" } as const
      const values = Array.from(htmlSearchValues(file, page), (value) => ({
        ...value,
        wholeValue: true,
      }))
      yield [bytes, ...values]
    }
  }
  return placesInValues(surfaces(), sought)
}

// A home, or any page when there is no language: what is wrong in its places, and each text that is anywhere
// else in it. Bytes that are not a text have no place that is right.
export const pageTextProblems = (
  bytes: Buffer,
  { seo, site, sought }: Pick<Expected, "seo" | "site" | "sought">,
  locale?: Locale
): string[] => {
  if (!locale) return htmlTextPlaces(bytes, sought)
  let html: string
  try {
    html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return ["is not UTF-8", ...htmlTextPlaces(bytes, sought)]
  }
  const residue = residueOf(html, seo[locale], site)
  const rest =
    residue === undefined
      ? html
      : withoutThemeMetadata(residue, {
          label: messageOf(locale, "theme", "label"),
          light: messageOf(locale, "theme", "light"),
          dark: messageOf(locale, "theme", "dark"),
          system: messageOf(locale, "theme", "system"),
        })
  return [
    ...seoProblems(html, seo[locale], "home", site),
    ...(residue === undefined ? ["places that overlap"] : []),
    ...htmlTextPlaces(rest, sought).map((place) => `${place}, out of its places`),
  ]
}

// The page that is not found is only of the interface, in both languages. Its title is told by the catalogs and
// not by what it may not have: a SEO text of a single word could be there, and nobody would look for it.
export const notFoundProblems = (bytes: Buffer): string[] =>
  notFoundSeoProblems(
    bytes.toString("utf8"),
    LOCALES.map((locale) => messageOf(locale, "notFound", "title"))
  )

const pageProblems = (
  bytes: Buffer,
  expected: Expected,
  isPublished: (path: string) => boolean,
  locale?: Locale
): string[] => {
  const html = bytes.toString("utf8")
  return [
    ...pageTextProblems(bytes, expected, locale),
    ...(locale ? [] : notFoundProblems(bytes)),
    ...unpublishedParts(html, expected.site, isPublished).map((part) => `${part}: not published`),
  ]
}

const kindOf = (file: string): string => {
  const [side = ""] = file.split("/")
  if (file.endsWith(".map")) return "source map"
  if (file.endsWith(".css")) return "style"
  if (/\.m?js$/.test(file)) return side === "client" ? "browser script" : "server script"
  if (file.endsWith(".html")) return "other page"
  return file === PAGES ? "list of pages" : "other file"
}

const filesOf = (root: string): { files: string[]; others: number } => {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true }).filter(
    (entry) => !entry.isDirectory()
  )
  const files = entries.filter((entry) => entry.isFile())
  return {
    files: files.map(({ parentPath, name }) => relative(root, join(parentPath, name))).sort(),
    others: entries.length - files.length,
  }
}

const publishedBy = (files: readonly string[]) => {
  const homes = LOCALES.map((locale) => localizePath("home", locale))
  return (path: string) => homes.includes(path) || files.includes(`client${path}`)
}

// The pages that every image has for now.
const IMAGE_PAGES = {
  home: { en: "/", "pt-BR": "/pt-br" },
  ...{ about: {}, experience: {}, projects: {}, blog: {}, contact: {} },
}
const isListOfPages = (server: string): boolean => {
  try {
    const text = readFileSync(join(server, PAGES_FILE), "utf8")
    return (
      isDeepStrictEqual(readPages(server), IMAGE_PAGES) && repeatedKeyPositions(text).length === 0
    )
  } catch {
    return false
  }
}

// The whole answer: only the last value of a repeated key would be compared.
const isHealth = (body: Buffer, version: string): boolean => {
  const text = body.toString("utf8")
  try {
    const said: unknown = JSON.parse(text)
    return (
      isDeepStrictEqual(said, { status: "ok", version }) && repeatedKeyPositions(text).length === 0
    )
  } catch {
    // The parser quotes what it read.
    return false
  }
}

// What is searched in a file of the folder `dist`: all of it, but for the addresses of a file of discovery that is,
// byte by byte, the one of this origin.
export const searchedBytes = (
  file: string,
  bytes: Buffer,
  { site }: Pick<Expected, "site">
): Buffer => {
  const name = DISCOVERY_FILES.find((one) => file === `client/${one}`)
  const text = name && withoutDiscoveryAddresses(name, bytes, site, IMAGE_PAGES)
  return text === undefined ? bytes : Buffer.from(text)
}

// The folder `dist` that an image delivers.
export const buildProblems = (dist: string, expected: Expected): string[] => {
  const { files, others } = filesOf(dist)
  const read = (file: string) => readFileSync(join(dist, file))
  const problems = others > 0 ? ["something that is not a file"] : []
  const isPublished = publishedBy(files)
  for (const [file, locale] of [...HOMES, [NOT_FOUND, undefined] as const]) {
    if (!files.includes(file)) {
      problems.push(`${file}: is not there`)
      continue
    }
    const found = pageProblems(read(file), expected, isPublished, locale)
    problems.push(...found.map((problem) => `${file}: ${problem}`))
    const label = locale ? `home ${locale}` : "404"
    problems.push(
      ...filePathProblems(file, expected.sought).map((problem) => `${label}: ${problem}`)
    )
  }
  if (!isListOfPages(join(dist, "server"))) {
    problems.push("list of pages: is not the one of the build")
  }
  // Without them, nothing would be said of them.
  const counts = new Map<string, number>()
  for (const file of files) {
    if (file === NOT_FOUND || HOMES.some(([home]) => home === file)) continue
    const kind = kindOf(file)
    const count = (counts.get(kind) ?? 0) + 1
    counts.set(kind, count)
    if (kind === "other page") problems.push(`${kind} ${count}: not published`)
    const search = kind === "other page" ? htmlTextPlaces : placesIn
    const found = [
      ...search(searchedBytes(file, read(file), expected), expected.sought),
      ...filePathProblems(file, expected.sought),
    ]
    problems.push(...found.map((one) => `${kind} ${count}: ${one}`))
  }
  for (const kind of ["browser script", "server script", "style"]) {
    if (!counts.has(kind)) problems.push(`${kind}: there is none`)
  }
  return problems
}

export const ROUTES = ["/", "/pt-br", "/missing", "/health/ready", "/health/live"] as const
export type Route = (typeof ROUTES)[number]
const PAGE_OF: Partial<Record<Route, readonly [file: string, locale?: Locale]>> = {
  "/": HOMES[0] ?? [""],
  "/pt-br": HOMES[1] ?? [""],
  "/missing": [NOT_FOUND],
}

// What the web answers, against the files that it was built with.
export const answerProblems = (
  answers: Readonly<Record<Route, Answer>>,
  dist: string,
  expected: Expected,
  { version, indexed }: { version: string; indexed: boolean }
): string[] => {
  const isPublished = publishedBy(filesOf(dist).files)
  return ROUTES.flatMap((route) => {
    const { status, headers, body } = answers[route]
    const [file, locale] = PAGE_OF[route] ?? []
    const wanted = route === "/missing" ? 404 : 200
    const problems = [
      ...(status === wanted ? [] : [`status ${status} instead of ${wanted}`]),
      ...placesIn(JSON.stringify(headers), expected.sought).map((place) => `${place}, in a header`),
    ]
    if (file === undefined) {
      if (!isHealth(body, version)) problems.push("is not the expected health")
    } else {
      if (headers["x-robots-tag"] !== (indexed ? undefined : "noindex")) {
        problems.push("another x-robots-tag")
      }
      if (!body.equals(readFileSync(join(dist, file))))
        problems.push("is not the page of the image")
      problems.push(...pageProblems(body, expected, isPublished, locale))
    }
    return problems.map((problem) => `${route}: ${problem}`)
  })
}

// Every address of the site that its pages lead to or ask for, each once.
export const pathsOfPages = (dist: string, site: string): string[] => {
  const files = [...HOMES.map(([file]) => file), NOT_FOUND]
  return [
    ...new Set(
      files.flatMap((file) => pathsIn(readFileSync(join(dist, file)).toString("utf8"), site))
    ),
  ].sort()
}

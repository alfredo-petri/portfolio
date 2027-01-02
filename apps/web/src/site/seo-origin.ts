import { dirname, join, resolve } from "node:path"

import {
  type BuildPlugin,
  checkedFiles,
  type CheckPlugin,
  consumedFiles,
  named,
  openText,
  sha256,
} from "../content/consumed.ts"
import type { ContentSource } from "../content/source.ts"
import { type Locale, LOCALES } from "../i18n/routes.ts"
import { readSeo, seoError, type SeoFileText, type SiteSeo } from "./seo-texts.ts"

type SeoFiles = Readonly<Record<Locale, SeoFileText>>
/** The SHA-256 of the file of each language. */
export type SeoDigests = Readonly<Record<Locale, string>>

/** Written on purpose in every invented text, followed by its language and field, and nowhere else. */
export const TEST_SEO_SENTINEL = "fixture-5e0a47-"

/** A file that is not there, or that is not a text, has no text. */
export const openSeoFiles = (folder: string): SeoFiles => ({
  en: openText(join(folder, "en.json")),
  "pt-BR": openText(join(folder, "pt-BR.json")),
})

export const seoDigestsOf = (files: Readonly<Record<Locale, string>>): SeoDigests => ({
  en: sha256(files.en),
  "pt-BR": sha256(files["pt-BR"]),
})

/** The form of WEB_SEO_SHA256, always with the two files and in the same order. */
export const serializeSeoDigests = (digests: SeoDigests): string =>
  LOCALES.map((locale) => `${locale}:${digests[locale]}`).join(",")

/** The files of the commit, when the build of the site runs on a copy of the checkout. */
export const checkoutSeoDigests = (
  env: Readonly<Record<string, string | undefined>>
): SeoDigests | undefined => {
  const value = env.WEB_SEO_SHA256
  if (value === undefined) return undefined
  const [, en, portuguese] = /^en:([0-9a-f]{64}),pt-BR:([0-9a-f]{64})$/.exec(value) ?? []
  if (!en || !portuguese) {
    throw seoError("Invalid WEB_SEO_SHA256: it needs the SHA-256 of the two files")
  }
  return { en, "pt-BR": portuguese }
}

/** Whether a file that has the right form is of a content. The mark counts however it is written. */
export const isSeoOf = (
  source: ContentSource,
  locale: Locale,
  text: string,
  test: SeoDigests
): boolean =>
  source === "test"
    ? sha256(text) === test[locale]
    : !JSON.stringify(JSON.parse(text)).includes(TEST_SEO_SENTINEL)

const refuse = (problem: string, wrong: readonly Locale[]): void => {
  if (wrong.length > 0) throw seoError(named(problem, wrong))
}

/**
 * The texts and the hashes of the files, unless they are wrong or of another content. The error names files,
 * never what is in them.
 */
export const acceptedSeo = (
  source: ContentSource,
  files: SeoFiles,
  { test, checkout }: { test: SeoDigests; checkout: SeoDigests | undefined }
): { texts: SiteSeo; digests: SeoDigests } => {
  if (source === "test" && checkout) {
    throw seoError("Invalid WEB_SEO_SHA256: test SEO texts are not of the checkout")
  }
  const texts = readSeo(files)
  const { en = "", "pt-BR": portuguese = "" } = files
  const read = { en, "pt-BR": portuguese }
  refuse(
    source === "test"
      ? "WEB_CONTENT=test needs the files of apps/web/test/seo in place of seo"
      : "Test SEO texts were read without WEB_CONTENT=test",
    LOCALES.filter((locale) => !isSeoOf(source, locale, read[locale], test))
  )
  const digests = seoDigestsOf(read)
  refuse(
    "The SEO texts are not the ones of the checkout",
    LOCALES.filter((locale) => checkout && digests[locale] !== checkout[locale])
  )
  return { texts, digests }
}

/**
 * The texts that the pages are built from are the ones that the configuration checked. They only go to the
 * pages that are generated: a script of the server or of the browser that asked for them would be delivered
 * with them.
 */
export const consumedSeo = (folder: string, checked: SeoDigests): { plugin: BuildPlugin } => {
  const fixtureFolder = resolve(folder, "../test/seo")
  const { plugin } = consumedFiles({
    ...{ name: "portfolio-consumed-seo", what: "SEO texts", onlyForPages: true },
    ...{ folder, checked, names: LOCALES },
    fixtureFolder,
    strange: "SEO texts were imported from another place or in another way",
  })
  const fileOf = (id: string) => id.split(/[?#]/, 1)[0] ?? ""
  const fixtures = new Set(LOCALES.map((locale) => resolve(fixtureFolder, `${locale}.json`)))
  return {
    plugin: {
      ...plugin,
      resolveId(source, importer) {
        const known = plugin.resolveId(source, importer)
        if (known || !importer || !source.startsWith(".")) return known
        const id = resolve(dirname(fileOf(importer)), source)
        return fixtures.has(fileOf(id)) ? id : undefined
      },
      load(id) {
        if (fixtures.has(fileOf(id))) {
          // Do not ask Vite to load a forbidden fixture, even when it is missing.
          return plugin.transform.call({ environment: { name: "prerender" } }, "", id)
        }
        return plugin.load(id)
      },
    },
  }
}

/** Takes the place of `seo-checked.ts`. No other script may have these texts, so there it refuses them. */
export const checkedSeo = (folder: string, checked: SeoDigests): { plugin: CheckPlugin } =>
  checkedFiles({
    ...{ name: "portfolio-checked-seo", source: resolve(folder, "../src"), checked },
    ...{ user: "site/seo-files.ts", place: "site/seo-checked.ts", exported: "differentSeo" },
    elsewhere: "refused",
  })

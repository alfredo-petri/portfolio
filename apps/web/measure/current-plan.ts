import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { sitePages } from "../src/content/pages.ts"
import { repeatedKeyPositions } from "../src/content/repeated-keys.ts"
import type { SiteContent } from "../src/content/schema.ts"
import { type Locale, LOCALES, type SitePages } from "../src/i18n/routes.ts"
import { isSeoOf, openSeoFiles, type SeoDigests } from "../src/site/seo-origin.ts"
import { readSeo, readSeoFile, type SiteSeo } from "../src/site/seo-texts.ts"
import { MeasurementError } from "./failures.ts"
import { type Messages, type Plan, planOf } from "./plan.ts"

const APP = resolve(import.meta.dirname, "..")

const SOURCES = { real: "content", test: "test/content" } as const
const SEO_SOURCES = { real: "seo", test: "test/seo" } as const

/**
 * The builds validate the files and say where one is wrong; here only their pages count, and nothing has to
 * be installed. The parser would repeat a part of the text and the system its path, so an error only says
 * which of the two contents it is of.
 */
const pagesOf = (app: string, source: keyof typeof SOURCES): SitePages => {
  const read = (file: string): unknown => {
    const text = readFileSync(join(app, SOURCES[source], `${file}.json`), "utf8")
    const value: unknown = JSON.parse(text)
    // The last one would silently decide the pages, and the builds refuse the file.
    if (repeatedKeyPositions(text).length > 0) throw new Error("a key is repeated")
    return value
  }
  try {
    return sitePages({
      profile: read("profile"),
      experience: read("experience"),
      projects: read("projects"),
      site: read("site"),
    } as SiteContent)
  } catch {
    throw new MeasurementError(`the ${source} content cannot be read to plan the pages`)
  }
}

/** Which files the invented texts are, by the record of the same folder. Without it, no file is one of them. */
const recordedSeo = (app: string): SeoDigests => {
  try {
    const { en, "pt-BR": portuguese } = JSON.parse(
      readFileSync(join(app, "src/site/test-seo-digests.json"), "utf8")
    ) as SeoDigests
    return { en, "pt-BR": portuguese }
  } catch {
    return { en: "", "pt-BR": "" }
  }
}

/** The builds say what is wrong and where; here, only the content and the language. */
const seoOf = (app: string, source: keyof typeof SEO_SOURCES): SiteSeo => {
  const files = openSeoFiles(join(app, SEO_SOURCES[source]))
  const recorded = recordedSeo(app)
  for (const locale of LOCALES) {
    const text = files[locale]
    const name = `the ${source} SEO texts in ${locale}`
    if (text === undefined || "problems" in readSeoFile(text, locale)) {
      throw new MeasurementError(`${name} cannot be read to plan the pages`)
    }
    if (!isSeoOf(source === "test" ? "test" : "site", locale, text, recorded)) {
      throw new MeasurementError(`${name} are not of that content`)
    }
  }
  return readSeo(files)
}

const messagesOf = (app: string, locale: Locale): unknown => {
  try {
    // Read as text because Node, unlike Vite, needs an attribute to import JSON.
    return JSON.parse(readFileSync(join(app, "src/i18n/messages", `${locale}.json`), "utf8"))
  } catch {
    throw new MeasurementError(`the messages in ${locale} cannot be read to plan the pages`)
  }
}

export const readMessages = (app = APP): Messages => ({
  en: messagesOf(app, "en"),
  "pt-BR": messagesOf(app, "pt-BR"),
})

/** Everything is read again each time, and from the same folder. */
export const currentPlan = (app = APP): Plan =>
  planOf(
    { real: pagesOf(app, "real"), test: pagesOf(app, "test") },
    { seo: { real: seoOf(app, "real"), test: seoOf(app, "test") }, messages: readMessages(app) }
  )

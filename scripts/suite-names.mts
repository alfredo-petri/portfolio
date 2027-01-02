// The report of a job is published even when the job fails, and the inventory is made of it. So a report is only
// written after no name of its tests has a text of the pages (Spec 005, CA-48), whatever the result of the test.
// The message of a failure may quote one, so only that line of it is left out. Nothing here repeats what was found,
// and no package is needed: some jobs install none.
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { openContentFiles } from "../apps/web/src/content/origin.ts"
import { readJson } from "../apps/web/src/content/json-text.ts"
import type { SiteContent } from "../apps/web/src/content/schema.ts"
import { openSeoFiles } from "../apps/web/src/site/seo-origin.ts"
import { readSeo } from "../apps/web/src/site/seo-texts.ts"
import {
  commonTexts,
  contentTexts,
  isAlone,
  MARKS,
  placesIn,
  seoTexts,
  soughtOf,
} from "./page-texts.mts"
import { type Close, closedText, formsOf, readClose, referencesOf } from "./suite-output.mts"
import type { JobReport } from "./suite-report.mts"

const UNREAD = "the texts of the pages cannot be read, so the names of the tests cannot be kept"
const HAS_TEXT = "has a text of the pages"
// Between the names of a failure, as suite-report.mts writes them.
const BETWEEN = " > "

type PageTexts = {
  // A sentence of a page, or the mark of an invented one, anywhere in what is said.
  isIn: (said: string) => boolean
  // A name that is only a text of a page: a single word may be inside another name by itself.
  isName: (name: string) => boolean
  // Also a single word, by itself anywhere: for what may have a name without any mark around it.
  isMentioned: (said: string) => boolean
}

// The builds validate the files and say what is wrong; here their texts are enough, and any failure is the same.
const readPageTexts = (root: string): PageTexts => {
  try {
    const common = commonTexts(root)
    const own = (["site", "test"] as const).flatMap((source) => {
      const base = join(root, "apps/web", source === "test" ? "test" : "")
      const files = Object.entries(openContentFiles(join(base, "content"))).map(([name, text]) => {
        const json = readJson(text)
        if ("problems" in json) throw new Error(UNREAD)
        return [name, json.value] as const
      })
      const content = Object.fromEntries(files) as unknown as SiteContent
      const seo = readSeo(openSeoFiles(join(base, "seo")))
      return [...seoTexts({ source, seo }), ...contentTexts({ source, content })]
    })
    const texts = [...MARKS, ...own].flatMap((one) =>
      referencesOf(one.text).map((text) => ({ ...one, text }))
    )
    const { sought } = soughtOf(texts, common)
    const whole = new Set(
      texts.map(({ text }) => text).filter((text) => !common.some((one) => one.includes(text)))
    )
    // Vitest cuts a long value of a table and ends it with this character.
    const isCut = (said: string): boolean =>
      said
        .split("…")
        .slice(0, -1)
        .some((piece) =>
          [...whole].some((text) => {
            const start = text.slice(0, 16)
            if (start.length < 16) return false
            for (let at = piece.indexOf(start); at >= 0; at = piece.indexOf(start, at + 1)) {
              const cut = piece.slice(at)
              if (text.startsWith(cut) && !common.some((one) => one.includes(cut))) return true
            }
            return false
          })
        )
    const known = new Map<string, boolean>()
    const isIn = (said: string): boolean => {
      const before = known.get(said)
      if (before !== undefined) return before
      const found = [said, ...formsOf(said)].some(
        (form) =>
          placesIn(form, sought).length > 0 || isCut(form) || isCut(form.replaceAll(/\\(.)/g, "$1"))
      )
      known.set(said, found)
      return found
    }
    // A name may have a word as an address or a script writes it, which anybody can read back.
    return {
      isIn,
      isName: (name) =>
        formsOf(name).some((form) => whole.has(form.replaceAll(/^["'`]|["'`]$/g, ""))) ||
        isIn(name),
      // Any message may have a mark of punctuation by itself, but not a letter or a drawing of a page.
      isMentioned: (said) =>
        isIn(said) ||
        formsOf(said).some((form) =>
          [...whole].some((text) => /[\p{L}\p{So}]/u.test(text) && isAlone(form, text))
        ),
    }
  } catch {
    // The system would say a path, and a parser what it reads.
    throw new Error(UNREAD)
  }
}

// Everything that a report says besides the messages of the failures, which are closed by their lines.
const saidIn = (value: unknown): string[] => {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(saidIn)
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, own]) =>
    key === "message" ? [key] : [key, ...saidIn(own)]
  )
}

const placeOf = (file: unknown, known: readonly string[]): string =>
  known.find((one) => one === file) ?? "a file that is not of this part"

// The final job reads the reports as they come, and says later what is malformed: here it is only not a name.
const listIn = (value: unknown, key: string): unknown[] => {
  const list: unknown = typeof value === "object" && value !== null ? Reflect.get(value, key) : []
  return Array.isArray(list) ? list : []
}
const textIn = (value: unknown, key: string): string[] => {
  const text: unknown =
    typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined
  return typeof text === "string" ? [text] : []
}
const namesIn = (file: unknown): string[] => {
  const outcomes = listIn(file, "outcomes").map((outcome) => {
    const groups = listIn(outcome, "groups").filter((group) => typeof group === "string")
    return [...groups, ...textIn(outcome, "title")]
  })
  // A group that failed without any test has no outcome, and its name comes with the ones around it. Any other
  // failure already has each of its names above, where a longer title may have the same sign.
  const known = new Set(outcomes.map((names) => names.join(BETWEEN)))
  const failures = listIn(file, "failures").flatMap((failure) => textIn(failure, "name"))
  return [
    ...outcomes.flatMap((names) => [...names, names.join(" ")]),
    ...failures.flatMap((name) => (known.has(name) ? [name] : [name, ...name.split(BETWEEN)])),
  ]
}

const problemsOf = (report: JobReport, texts: PageTexts, known: readonly string[]): string[] => {
  const wrong = listIn(report, "units")
    .flatMap((unit) => listIn(unit, "files"))
    .filter((file) => namesIn(file).some(texts.isName))
    .map((file) => `the name of a test in ${placeOf(textIn(file, "file")[0], known)} ${HAS_TEXT}`)
  if (wrong.length > 0) return wrong
  return saidIn(report).some(texts.isIn) ? [`what a runner told of its tests ${HAS_TEXT}`] : []
}

const withClosedMessages = <Value,>(value: Value, close: Close): Value => {
  const visit = (own: unknown, key = ""): unknown => {
    if (typeof own === "string") return key === "message" ? closedText(own, close) : own
    if (Array.isArray(own)) return own.map((item) => visit(item))
    if (typeof own !== "object" || own === null) return own
    return Object.fromEntries(Object.entries(own).map(([name, item]) => [name, visit(item, name)]))
  }
  return visit(value) as Value
}

/** The reports that may be shown, and what is wrong with the names of the others, by the known file of each one. */
export const closeReports = (
  root: string,
  reports: readonly JobReport[],
  known: readonly string[]
): { problems: string[]; reports: JobReport[] } => {
  let texts: PageTexts
  try {
    texts = readPageTexts(root)
  } catch {
    return { problems: [UNREAD], reports: [] }
  }
  const close = readClose(root)
  const read = reports.map((report) => ({ report, problems: problemsOf(report, texts, known) }))
  return {
    problems: [...new Set(read.flatMap(({ problems }) => problems))],
    reports: read
      .filter(({ problems }) => problems.length === 0)
      .map(({ report }) => withClosedMessages(report, close)),
  }
}

/** Without it, a run that ends before its report would publish the one of an earlier run. */
export const dropReport = (root: string, path: string): void => {
  rmSync(join(root, path), { force: true })
}

/** Writes the report of a job as it may be shown, or says why there is none, with the files that failed. */
export const keepReport = (
  root: string,
  path: string,
  document: JobReport,
  known: readonly string[]
): { problems: string[]; report?: JobReport } => {
  dropReport(root, path)
  const {
    problems,
    reports: [report],
  } = closeReports(root, [document], known)
  if (!report) {
    const failed = document.units.flatMap(({ files }) =>
      files
        .filter(({ failures }) => failures.length > 0)
        .map(({ file }) => `${placeOf(file, known)} failed`)
    )
    return { problems: [...problems, ...new Set(failed)] }
  }
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), `${JSON.stringify(report, null, 2)}\n`)
  return { problems, report }
}

// Without the texts, nobody knows, and the report is refused as well.
const mayMention = (root: string, reason: string): boolean => {
  try {
    return readPageTexts(root).isMentioned(reason)
  } catch {
    return true
  }
}

/** The error of a parser of results may quote a name, and it is printed. */
export const withoutPageTexts = <Result,>(root: string, read: () => Result): Result => {
  try {
    return read()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (closedText(reason, readClose(root)) === reason && !mayMention(root, reason)) throw error
    // eslint-disable-next-line preserve-caught-error -- the cause is what cannot be printed
    throw new Error(`the results of the tests were refused, and the reason ${HAS_TEXT}`)
  }
}

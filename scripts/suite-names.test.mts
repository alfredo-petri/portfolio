// What the report of a job may keep of the names of its tests (Spec 005, CA-48). It only uses files of its own and
// reads the sources, so it may run anywhere; the runner itself is started by suite-report.test.mts.
import assert from "node:assert/strict"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { after, describe, it } from "node:test"

import { modulesIn } from "./suite-files.mts"
import { closeReports, dropReport, keepReport, withoutPageTexts } from "./suite-names.mts"
import { LEFT_OUT } from "./suite-output.mts"
import type { JobReport } from "./suite-report.mts"

const ROOT = resolve(import.meta.dirname, "..")
const FILE = "apps/web/e2e/theme.spec.ts"
const OTHER = "scripts/a.test.mts"
const KNOWN = [FILE, OTHER]
const REPORT = "test-reports/e2e.json"

const holder = mkdtempSync(join(tmpdir(), "suite-names-"))
after(() => {
  rmSync(holder, { recursive: true, force: true })
})

// The files of the texts in a folder of its own, with an invented text wherever the site has one.
const TITLE = "Invented title of a page that nobody has"
const HEADING = "Quokka"
const NEWEST = "Invented summary\nof two  lines"
const root = join(holder, "checkout")
for (const folder of ["content", "seo", "test/content", "test/seo", "src/i18n/messages"]) {
  cpSync(join(ROOT, "apps/web", folder), join(root, "apps/web", folder), { recursive: true })
}
const change = (file: string, edit: (value: Record<string, unknown>) => object): void => {
  const path = join(root, "apps/web", file)
  const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
  writeFileSync(path, JSON.stringify(edit(value)))
}
for (const locale of ["en", "pt-BR"]) {
  change(`seo/${locale}.json`, (value) => ({
    ...value,
    home: { heading: HEADING, title: TITLE, description: NEWEST },
  }))
}
const testSeo = JSON.parse(readFileSync(join(root, "apps/web/test/seo/en.json"), "utf8")) as {
  home: { title: string }
}
const messages = JSON.parse(
  readFileSync(join(root, "apps/web/src/i18n/messages/en.json"), "utf8")
) as object
const leaves = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(leaves)
      : []

type Case = { title?: string; groups?: string[]; status?: string; file?: string }
const reportOf = (cases: readonly Case[], unit: object = {}): JobReport =>
  ({
    job: "images",
    units: [
      {
        project: "e2e",
        part: "1/1",
        exitCode: 0,
        durationMs: 1,
        context: { runner: "playwright", environment: [] },
        files: cases.map(({ title = "a title", groups = [], status = "passed", file = FILE }) => ({
          file,
          durationMs: 1,
          outcomes: [{ file, groups, title, status, context: { runner: "playwright" } }],
          failures:
            status === "failed" ? [{ name: [...groups, title].join(" > "), message: "x" }] : [],
        })),
        ...unit,
      },
    ],
  }) as unknown as JobReport

// A failure of these tests may not say what a report has, so it is only compared here.
const keep = (document: JobReport, at = root) => {
  const { problems, report } = keepReport(at, REPORT, document, KNOWN)
  const path = join(at, REPORT)
  const text = existsSync(path) ? readFileSync(path, "utf8") : undefined
  // What is summarized later is what was kept, or nothing.
  const isSame = text === (report && `${JSON.stringify(report, null, 2)}\n`)
  assert.equal(isSame, true)
  return {
    problems,
    isKept: text !== undefined,
    isWhole: text === `${JSON.stringify(document, null, 2)}\n`,
    has: (part: string) => text?.includes(part) === true,
  }
}

describe("names of the tests in the report of a job (CA-48)", () => {
  it("leaves no report behind when a title or a group has a text of the pages, whatever its result", () => {
    const wrong: Record<string, Case> = {
      "a title of the site": { title: TITLE },
      "an invented title": { title: testSeo.home.title },
      "the mark of an invented text": { title: "shows fixture-7c1e90-profile" },
      "a title inside another one": { title: `shows ${TITLE} in dark` },
      "a group": { groups: ["pages", TITLE] },
      "a group inside another one": { groups: [`of ${TITLE}:`] },
      "a skip that nobody declared": { title: TITLE, status: "skipped" },
      "a todo": { groups: [TITLE], status: "todo" },
      "a failure": { title: TITLE, status: "failed" },
      "a text in a group and in its title": {
        groups: [TITLE.slice(0, 18).trim()],
        title: TITLE.slice(18).trim(),
      },
      "a text written with escapes": { title: JSON.stringify(TITLE).replace("I", "\\u0049") },
      "a text of two lines in one": { title: NEWEST.replaceAll(/\s+/g, " ") },
      "a text that the runner cuts": { title: `takes '${TITLE.slice(0, 30)}…'` },
      "a single word, as the whole title": { title: HEADING },
      "a single word, as the runner quotes it": { groups: [`'${HEADING}'`] },
    }
    for (const [name, one] of Object.entries(wrong)) {
      // One that was already there would be published in the place of the refused one.
      mkdirSync(dirname(join(root, REPORT)), { recursive: true })
      writeFileSync(join(root, REPORT), "{}")
      const { problems, isKept } = keep(reportOf([{ file: OTHER }, one]))
      assert.equal(isKept, false, name)
      assert.ok(problems.includes(`the name of a test in ${FILE} has a text of the pages`), name)
      const said = problems.join("\n")
      assert.equal(/Invented|Quokka|Fictional|fixture|\/tmp\//.test(said), false, name)
      assert.ok(!said.includes(OTHER), name)
    }
  })

  it("leaves no report behind for a short sentence inside a name, and keeps its words", () => {
    const short = mkdtempSync(join(holder, "short-"))
    cpSync(root, short, { recursive: true })
    const path = join(short, "apps/web/seo/en.json")
    const { home, ...seo } = JSON.parse(readFileSync(path, "utf8")) as { home: object }
    writeFileSync(path, JSON.stringify({ ...seo, home: { ...home, heading: "Rá Ix" } }))
    for (const one of [
      { title: "shows Rá Ix in dark" },
      { groups: ["of Rá Ix:"] },
      { title: "takes R\\u00e1 Ix" },
      { groups: ["shows Rá"], title: "Ix" },
    ]) {
      const { problems, isKept } = keep(reportOf([one]), short)
      assert.equal(isKept, false)
      assert.deepEqual(problems, [`the name of a test in ${FILE} has a text of the pages`])
    }
    const words = { title: "shows DeRá Ixion", groups: ["Rá", "takes Ix"] }
    assert.equal(keep(reportOf([words]), short).isWhole, true)
  })

  it("refuses a name that is only a single word, however it is written, when it is kept and read", () => {
    const own = mkdtempSync(join(holder, "encoded-"))
    cpSync(root, own, { recursive: true })
    const path = join(own, "apps/web/seo/en.json")
    const { home, ...seo } = JSON.parse(readFileSync(path, "utf8")) as { home: object }
    writeFileSync(path, JSON.stringify({ ...seo, home: { ...home, heading: "Cajuí" } }))

    // Inside another name, with more letters, or a word of the interface, it is there by itself.
    const legitimate = reportOf([
      { title: "opens Caju%C3%AD by the keys", groups: ["Caju%C3%ADs", "a Caju\\u00ed"] },
      { title: "%41bout", groups: ["100%25 of them"] },
    ])
    const kept = keep(legitimate, own)
    assert.deepEqual([kept.problems, kept.isWhole], [[], true])
    assert.deepEqual(closeReports(own, [legitimate], KNOWN).problems, [])

    const names: Record<string, string> = {
      "as it is": "Cajuí",
      "with its accent apart": "Caju\u0069\u0301",
      "an address": "Caju%C3%AD",
      "an address in small letters": "Caju%c3%ad",
      "an address twice": "Caju%25C3%25AD",
      "an address with all of its letters": "%43%61%6A%75%C3%AD",
      "an escape of JSON": "Caju\\u00ed",
      "an escape of a script": "Caju\\xed",
      "a number of HTML": "Caju&#237;",
      "another number of HTML": "Caju&#xED;",
      "an address between marks": "'Caju%C3%AD'",
      "marks inside the address": "%22Caju%C3%AD%22",
    }
    const wrong = [`the name of a test in ${FILE} has a text of the pages`]
    const refuses = (one: Case): boolean => {
      const document = reportOf([one])
      const { problems, isKept } = keep(document, own)
      // The final job reads the report again, and makes the inventory only of the ones that are left.
      const read = closeReports(own, [document], KNOWN)
      return (
        !isKept &&
        read.reports.length === 0 &&
        [problems, read.problems].every((said) => said.length === 1 && said[0] === wrong[0])
      )
    }
    const open = Object.entries(names).flatMap(([name, text]) => [
      ...(refuses({ title: text }) ? [] : [`${name}, as a title`]),
      ...(refuses({ groups: [text] }) ? [] : [`${name}, as a group`]),
    ])
    assert.deepEqual(open, [])

    for (const name of ["Caju%C3%AD", "a group > Caju&#237;"]) {
      const message = `retry is not authorized for a.test.ts ${name}: ran 2 attempts`
      const read = () =>
        withoutPageTexts(own, () => {
          throw new Error(message)
        })
      assert.throws(read, {
        message: "the results of the tests were refused, and the reason has a text of the pages",
      })
    }
  })

  it("refuses a text with no letter or with sequences of a terminal, in a name and in a message", () => {
    const signs = "\u{1F680}\u2728"
    const colored = "\u001b[31mQuo\u001b[1mkka\u001b[0m"
    const sentence = "Invented \u001b[1mtitle\u001b[0m of a page that nobody has"
    const own = mkdtempSync(join(holder, "signs-"))
    cpSync(root, own, { recursive: true })
    for (const [locale, home] of [
      ["en", { heading: signs, title: sentence, description: "\u001b[32m \u001b[39m" }],
      ["pt-BR", { heading: colored, title: sentence, description: NEWEST }],
    ] as const) {
      writeFileSync(join(own, `apps/web/seo/${locale}.json`), JSON.stringify({ locale, home }))
    }
    const legitimate = reportOf([
      { title: "\u001b[32mshows a title\u001b[39m", groups: [`launches ${signs} at the end`] },
      { title: "\u001b[32m \u001b[39m", groups: ["\u2728", "opens Quokka by the keys"] },
    ])
    const isKept = keep(legitimate, own).isWhole
    const isRead = closeReports(own, [legitimate], KNOWN).problems.length === 0

    const escaped = (text: string) => JSON.stringify(text).slice(1, -1)
    const names: Record<string, string> = {
      signs,
      "signs, escaped": String.raw`\ud83d\ude80\u2728`,
      "a word without its sequences": "Quokka",
      "a word with them": colored,
      "a word with other ones": "\u001b[4mQuokka\u001b[24m",
      "a word with them, escaped": escaped(colored),
      "a sentence without its sequences": `shows ${TITLE}`,
      "a sentence with them": `shows ${sentence}`,
      "a sentence with them, escaped": `shows ${escaped(sentence)}`,
    }
    const wrong = `the name of a test in ${FILE} has a text of the pages`
    const open = Object.entries(names).flatMap(([name, title]) => {
      const document = reportOf([{ title }])
      const { problems, isKept: isLeft } = keep(document, own)
      const read = closeReports(own, [document], KNOWN)
      return !isLeft && problems[0] === wrong && read.reports.length === 0 ? [] : [name]
    })
    for (const text of [signs, "Quokka", colored]) {
      const message = `retry is not authorized for a.test.ts a group > ${text}: ran 2 attempts`
      try {
        withoutPageTexts(own, () => {
          throw new Error(message)
        })
      } catch (error) {
        if (error instanceof Error && error.message === message) open.push("an error of a parser")
      }
    }
    // A failure whose message is one of them keeps its name and its other lines.
    for (const text of [signs, "Quokka", colored, escaped(colored)]) {
      const document = reportOf([{ title: "a legitimate title", status: "failed" }])
      const [failure] = document.units[0]?.files[0]?.failures ?? []
      assert.ok(failure)
      failure.message = `Error: ${text}\n    at a.test.ts:1:2`
      const { problems, has } = keep(document, own)
      assert.deepEqual(problems, [])
      if (!has(JSON.stringify(`${LEFT_OUT}\n    at a.test.ts:1:2`))) open.push("a message")
    }
    assert.deepEqual({ open, isKept, isRead }, { open: [], isKept: true, isRead: true })
  })

  it("refuses a group that failed without any test, by each part of its name", () => {
    // It has no outcome: only the name of the failure, with the ones of the groups around it.
    const failing = (name: string, cases: readonly Case[] = []): JobReport => {
      const document = reportOf(cases.length > 0 ? cases : [{}])
      const [file] = document.units[0]?.files ?? []
      assert.ok(file)
      if (cases.length === 0) file.outcomes = []
      file.failures = [{ name, message: "Error: a safe reason" }]
      return document
    }
    const title = `opens > ${HEADING}`
    for (const document of [
      failing(`a group > opens ${HEADING} by the keys`),
      failing(`${HEADING}s > a group`),
      failing("a group > About"),
      failing("(the file)"),
      // One with its outcome is told by its groups and its title, and this title is a longer one.
      failing(`a group > ${title}`, [{ groups: ["a group"], title, status: "failed" }]),
    ]) {
      const { problems, isWhole } = keep(document)
      assert.deepEqual([problems, isWhole], [[], true])
      assert.deepEqual(closeReports(root, [document], KNOWN).problems, [])
    }
    const names: Record<string, string> = {
      "inside another one": `a group > ${HEADING}`,
      "around another one": `${HEADING} > a group`,
      "between two": `a group > ${HEADING} > another`,
      "as an address": `a group > ${HEADING.replace("Q", "%51")}`,
      "between marks": `a group > '${HEADING}'`,
      "beside an outcome of another test": `a group > ${HEADING}`,
    }
    const wrong = [`the name of a test in ${FILE} has a text of the pages`, `${FILE} failed`]
    const open = Object.entries(names).flatMap(([name, text]) => {
      const document = failing(text, name.startsWith("beside") ? [{ title: "a title" }] : [])
      const { problems, isKept } = keep(document)
      const read = closeReports(root, [document], KNOWN)
      const isRefused = !isKept && problems.join() === wrong.join()
      return isRefused && read.reports.length === 0 && read.problems[0] === wrong[0] ? [] : [name]
    })
    assert.deepEqual(open, [])
  })

  it("looks at what the runner told as well, and never repeats a file that is not of the part", () => {
    const playwright = (evidence: unknown) => ({
      evidence: { playwright: { documents: [{ mode: "production", evidence }] } },
    })
    for (const evidence of [
      { occurrences: [{ file: FILE, groups: [TITLE], title: "a title" }] },
      { occurrences: [], [TITLE]: 1 },
      `not JSON, with ${TITLE}`,
    ]) {
      const { problems, isKept } = keep(reportOf([{}], playwright(evidence)))
      assert.equal(isKept, false)
      assert.deepEqual(problems, ["what a runner told of its tests has a text of the pages"])
    }
    for (const [title, problem] of [
      ["a title", "what a runner told of its tests has a text of the pages"],
      [TITLE, "the name of a test in a file that is not of this part has a text of the pages"],
    ] as const) {
      const { problems, isKept } = keep(reportOf([{ file: `${TITLE}.spec.ts`, title }]))
      assert.equal(isKept, false)
      assert.deepEqual(problems, [problem])
    }
  })

  it("still says which files failed, by their paths", () => {
    const document = reportOf([
      { title: TITLE },
      { file: OTHER, status: "failed" },
      { file: `${TITLE}.ts`, status: "failed" },
    ])
    const { problems } = keep(document)
    assert.ok(problems.includes(`${OTHER} failed`))
    assert.ok(problems.includes("a file that is not of this part failed"))
    assert.equal(/Invented/.test(problems.join("\n")), false)
  })

  it("keeps every other name as it is, with the words of the interface too", () => {
    const words = leaves(messages)
    assert.ok(words.length > 20)
    const document = reportOf([
      ...words.map((title) => ({ title, groups: [`shows ${title}`] })),
      { title: "takes %s … and 'the title of a page'", groups: ["Sobre — /pt-br/", "a  b"] },
      // A word of a text, and a longer word that has it.
      {
        title: "Invented title",
        groups: [`${HEADING}s of the zoo`, `opens ${HEADING} by the keys`],
      },
      { title: "a skip", status: "skipped" },
      { title: "a failure", status: "failed" },
    ])
    const { problems, isWhole } = keep(document)
    assert.deepEqual(problems, [])
    assert.equal(isWhole, true)
  })

  it("keeps a failure whose message quotes a text, with its name and every other line", () => {
    const text = `AssertionError: expected '${TITLE}' to be 'a'\n\n- ${testSeo.home.title}\n+ a\n    at a.test.ts:1:2`
    const document = reportOf([{ title: "a legitimate title", status: "failed" }, { file: OTHER }])
    const [failure] = document.units[0]?.files[0]?.failures ?? []
    assert.ok(failure)
    failure.message = text
    const { problems, isKept, has } = keep(document)
    assert.deepEqual([problems, isKept], [[], true])
    assert.equal(has(JSON.stringify(`${LEFT_OUT}\n\n${LEFT_OUT}\n+ a\n    at a.test.ts:1:2`)), true)
    assert.equal(has("a legitimate title"), true)
    for (const part of [TITLE, testSeo.home.title, "Invented", "fixture"]) {
      assert.equal(has(part), false)
    }
    // Whoever has the report of the run still has it as it was.
    assert.equal(failure.message === text, true)
  })

  it("keeps a failure whose message is only a single word of a page, without that word", () => {
    const stack = "    at a.test.ts:1:2"
    const document = reportOf([{ title: "a legitimate title", status: "failed" }, { file: OTHER }])
    const [failure] = document.units[0]?.files[0]?.failures ?? []
    assert.ok(failure)
    failure.message = `Error: ${HEADING}\n${stack}\nError: opens ${HEADING}s`
    const { problems, isKept, has } = keep(document)
    assert.deepEqual([problems, isKept], [[], true])
    assert.equal(has(JSON.stringify(`${LEFT_OUT}\n${stack}\nError: opens ${HEADING}s`)), true)
    assert.equal(has("a legitimate title"), true)
    assert.equal(has(`Error: ${HEADING}\\n`), false)
  })

  it("keeps nothing when the texts cannot be read, and says no path", () => {
    for (const [file, text] of [
      ["seo/en.json", undefined],
      ["content/profile.json", `{ "${TITLE}": `],
      ["content/site.json", undefined],
      ["test/seo/pt-BR.json", "{}"],
      ["src/i18n/messages/en.json", `{ "${TITLE}": `],
    ] as const) {
      const broken = mkdtempSync(join(holder, "broken-"))
      cpSync(root, broken, { recursive: true })
      const path = join(broken, "apps/web", file)
      if (text === undefined) rmSync(path)
      else writeFileSync(path, text)
      const { problems, isKept } = keep(reportOf([{}]), broken)
      assert.equal(isKept, false, file)
      assert.deepEqual(problems, [
        "the texts of the pages cannot be read, so the names of the tests cannot be kept",
      ])
    }
  })

  it("has no report of an earlier run while the tests run", () => {
    keep(reportOf([{}]))
    assert.ok(existsSync(join(root, REPORT)))
    dropReport(root, REPORT)
    assert.equal(existsSync(join(root, REPORT)), false)
    dropReport(root, REPORT)
  })

  it("closes an error that would quote a name, and only that one", () => {
    const failing = (message: string) => () =>
      withoutPageTexts(root, () => {
        throw new Error(message)
      })
    assert.throws(failing(`missing evidence for a.test.ts ${TITLE}`), (error) => {
      assert.ok(error instanceof Error)
      assert.equal(
        error.message,
        "the results of the tests were refused, and the reason has a text of the pages"
      )
      assert.equal(error.cause, undefined)
      return true
    })
    // A name of a single word has no mark around it there.
    for (const name of [HEADING, `a group > ${HEADING}`]) {
      assert.throws(failing(`retry is not authorized for a.test.ts ${name}: ran 2 attempts`), {
        message: "the results of the tests were refused, and the reason has a text of the pages",
      })
    }
    for (const message of [
      "missing evidence for a.test.ts a title",
      `missing evidence for a.test.ts ${HEADING}s of the zoo`,
    ]) {
      assert.throws(failing(message), { message })
    }
    assert.equal(
      withoutPageTexts(root, () => 1),
      1
    )
  })

  it("takes out of the final job only the reports that it refuses", () => {
    const good = reportOf([{}])
    const quoting = reportOf([{ file: OTHER, status: "failed" }])
    const [failure] = quoting.units[0]?.files[0]?.failures ?? []
    assert.ok(failure)
    failure.message = `expected '${TITLE}'`
    const wrong = reportOf([{ groups: [TITLE] }])
    const closed = closeReports(root, [good, wrong, quoting], KNOWN)
    assert.deepEqual(closed.problems, [`the name of a test in ${FILE} has a text of the pages`])
    assert.equal(closed.reports.length, 2)
    assert.equal(JSON.stringify(closed.reports[0]) === JSON.stringify(good), true)
    assert.equal(JSON.stringify(closed.reports).includes(LEFT_OUT), true)
    assert.equal(JSON.stringify(closed.reports).includes(TITLE), false)
    // What is malformed has its own problems later, unless it has a text of the pages.
    for (const [document, problems] of [
      [{}, []],
      [{ job: 1, units: [{}, null, { files: [null, { outcomes: [{ groups: 1 }] }] }] }, []],
      [{ units: TITLE }, ["what a runner told of its tests has a text of the pages"]],
    ] as const) {
      const own = closeReports(root, [document as unknown as JobReport], KNOWN)
      assert.deepEqual(own.problems, problems)
      assert.equal(own.reports.length, problems.length === 0 ? 1 : 0)
    }
    // Without the texts, none of them can be told.
    const none = mkdtempSync(join(holder, "none-"))
    assert.deepEqual(closeReports(none, [good], KNOWN), {
      problems: ["the texts of the pages cannot be read, so the names of the tests cannot be kept"],
      reports: [],
    })
  })
})

describe("the runner and the names of its tests (CA-48)", () => {
  const runner = readFileSync(join(ROOT, "scripts/suite-run.mts"), "utf8")
  const part = (start: string, end: string): string => {
    const from = runner.indexOf(start)
    assert.ok(from >= 0, start)
    const to = runner.indexOf(end, from + start.length)
    assert.ok(to >= 0, end)
    return runner.slice(from, to)
  }
  const inOrder = (text: string, steps: readonly string[]): void => {
    const places = steps.map((step) => {
      assert.equal(text.split(step).length, 2, `once: ${step}`)
      return text.indexOf(step)
    })
    assert.deepEqual(
      places,
      [...places].sort((a, b) => a - b)
    )
  }

  it("keeps a report only by the check, before anything is summarized or annotated", () => {
    // By their targets: the summary, the inventory, after the check of the final job, and the durations.
    const written = [...runner.matchAll(/(?:writeFileSync|appendFileSync)\(\s*([^\n]*)/g)]
    assert.deepEqual(
      written.map(([, target = ""]) => target.split(",")[0]),
      ["path", "join(ROOT", "join(ROOT"]
    )
    assert.doesNotMatch(runner, /createWriteStream|writeSync|copyFileSync|renameSync/)
    const report = part("\nconst report = ", "\n}\n")
    inOrder(report, [
      "const kept = keepReport(",
      "if (!kept.report) {",
      "annotate(kept.problems)",
      "return false",
      "summarize(renderReport([kept.report], problems))",
      "annotate(problems)",
    ])
    // The two ways to a report are the same one, which takes away the report of an earlier run before any test.
    inOrder(part("\nconst runReport = ", "\n}\n"), [
      "assertRunbookSweepAllowed(units)",
      "dropReport(ROOT, reportPath(name))",
      "const own = reportUnits(units)",
      "return report(name, own, await runUnits(own, readClose(ROOT)))",
    ])
    for (const start of ["\nconst runProjects = ", "\nconst runJob = "]) {
      const way = part(start, "\n}\n")
      assert.match(way, /\n {2}return runReport\([^\n]+\)$/)
      assert.doesNotMatch(way, /runUnits\(|dropReport\(|readClose\(|\breport\(/)
    }
    assert.equal(runner.split("runReport(").length, 3)
    // A local run has no report to keep, and is the only other one that starts tests.
    const local = part("\nconst runLocal = ", "\n}\n")
    assert.match(local, /await runUnits\(units\)/)
    assert.doesNotMatch(local, /runReport\(|dropReport\(|keepReport\(|readClose\(|\breport\(/)
    assert.equal(runner.split("await runUnits(").length, 3)
    assert.match(
      part("\nconst runUnit = ", "\n}\n"),
      /withoutPageTexts\(ROOT, \(\) =>\s*parseVitest\(/
    )
    // The final job goes on with what it may say: the jobs and the measurements, and never a refused report.
    const verify = part('    case "verify": {', '    case "durations": {')
    inOrder(verify, [
      "const { problems: refused, reports } = closeReports(",
      "const isRefused = refused.length > 0",
      "...refused,",
      "...jobProblems(needs),",
      "...(isRefused ? [] : planProblems(plan(), reports, exceptions)),",
      "= verifyMeasurements({",
      "if (!isRefused && head !== undefined && repository !== undefined) {",
      "inventory = compileInventory(reports, {",
      "renderReport(reports, problems, plan())",
    ])
    assert.equal(verify.split("readReports(").length, 2)
    assert.doesNotMatch(verify.slice(0, verify.indexOf("verifyMeasurements({")), /return false/)
  })

  it("closes what Vitest and Node say only when there is a report, and never waits for all of it", () => {
    const execute = part("\nconst execute = ", "\n  })\n")
    assert.match(execute, /stdio: close \? \["inherit", "pipe", "pipe"\] : "inherit"/)
    assert.match(execute, /closeOutput\(child, close\)/)
    const unit = part("\nconst runUnit = ", "\n}\n")
    const starts = [...unit.matchAll(/exitCode = await execute\(([^]*?)\n {6}\)/g)].map(
      ([, call = ""]) => call
    )
    assert.equal(starts.length, 2)
    for (const call of starts) assert.match(call, /,\n\s+close$/)
    // The one of GitHub writes its own summary, with the names of the tests that passed after a retry.
    inOrder(unit, [
      'const summary = join(directory, "summary")',
      "{ GITHUB_STEP_SUMMARY: summary }",
      'closedText(readFileSync(summary, "utf8"), close)',
    ])
    assert.match(part("\nconst runLocal = ", "\n}\n"), /await runUnits\(units\)/)
  })

  it("starts with no package installed", () => {
    const seen = new Set<string>()
    const packages = new Set<string>()
    const visit = (file: string): void => {
      if (seen.has(file)) return
      seen.add(file)
      for (const name of modulesIn(readFileSync(join(ROOT, file), "utf8"))) {
        if (name.startsWith("node:")) continue
        if (name.startsWith(".")) visit(relative(ROOT, resolve(ROOT, dirname(file), name)))
        else packages.add(`${file}: ${name}`)
      }
    }
    visit("scripts/suite-run.mts")
    assert.ok(seen.has("scripts/page-texts.mts"))
    assert.deepEqual([...packages], [])
  })
})

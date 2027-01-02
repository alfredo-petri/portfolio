import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { after, describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { inspect } from "node:util"

import {
  describePage,
  PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION,
  PLAYWRIGHT_PAGE_ANNOTATION,
} from "../apps/web/e2e/playwright-proof.ts"
import { LOCALES, localizePath, ROUTE_IDS } from "../apps/web/src/i18n/routes.ts"
import { runDirect } from "./suite-playwright-direct.mts"
import SafeReporter, {
  openDiagnosticRun,
  OUTPUT_ENV,
  parseReportJson,
  playwrightStart,
  privacyOptions,
  REPORTS_ENV,
  requestReports,
  RUN_ENV,
  safeEnvironment,
} from "./suite-playwright-privacy.mts"
import EvidenceReporter from "./suite-playwright-reporter.mts"

const ROOT = resolve(import.meta.dirname, "..")
// Invented: it stands for a text of a page, and nothing that the jobs print or keep may have it.
const SENTINEL = "SENTINEL-7d1f3a"
const SPEC = "apps/web/e2e/theme.spec.ts"
const HELPER = "apps/web/e2e/fixtures.ts"

const UNKNOWN = "route=unknown language=unknown theme=unknown"

const created: string[] = []
const temporary = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "privacy-test-"))
  created.push(directory)
  return directory
}
after(() => {
  for (const directory of created) rmSync(directory, { recursive: true, force: true })
})

const hostileTest = (project = "desktop", browser = "chromium", page: string = SENTINEL) => ({
  title: SENTINEL,
  location: { file: join(ROOT, SPEC), line: 12, column: 3 },
  annotations: [
    { type: PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION, description: browser },
    { type: PLAYWRIGHT_PAGE_ANNOTATION, description: page },
    { type: SENTINEL, description: SENTINEL },
  ],
  parent: { title: SENTINEL, project: () => ({ name: project }) },
})

const hostileError = (file = HELPER) => ({
  message: `Expected: "${SENTINEL}"\nReceived: "${SENTINEL}"`,
  stack: `Error: ${SENTINEL}`,
  snippet: SENTINEL,
  value: SENTINEL,
  location: { file: join(ROOT, file), line: 20, column: 5 },
})

const hostileResult = (status: string, duration = 1234) => ({
  status,
  duration,
  ...(status === "failed" || status === "timedOut" ? { error: hostileError() } : {}),
  stdout: [SENTINEL],
  stderr: [SENTINEL],
  attachments: [{ name: SENTINEL, path: SENTINEL, body: Buffer.from(SENTINEL) }],
})

const open = (overrides: { githubActions?: boolean; mode?: string; reports?: string } = {}) => {
  const temporaryRoot = temporary()
  const diagnosticsDirectory = join(temporary(), "safe-diagnostics")
  let printed = ""
  const run = openDiagnosticRun({
    mode: overrides.mode ?? "production",
    suite: "release",
    reports: overrides.reports,
    diagnosticsDirectory,
    temporaryRoot,
    githubActions: overrides.githubActions ?? false,
    write: (text) => {
      printed += text
    },
  })
  return {
    run,
    temporaryRoot,
    diagnosticsDirectory,
    printed: () => printed,
    stored: () => readFileSync(join(diagnosticsDirectory, "release-production.log"), "utf8"),
  }
}

type Run = ReturnType<typeof openDiagnosticRun>
// The reporter as Playwright runs it: in the child, whose output goes to the file of the runner.
const reporterFor = (run: Run) =>
  new SafeReporter({
    write: (text) => {
      writeSync(run.stdout, text)
    },
  })

const MAIN = ["node", "/modules/@playwright/test/cli.js", "test"]
const WORKER = ["node", "/modules/playwright/lib/worker/workerProcessEntry.js"]
// The configuration as the main process of Playwright loads it, with the variables of the runner.
const load = (env: NodeJS.ProcessEnv, options: string[] = []) =>
  privacyOptions(env, [...MAIN, ...options])

const filesOf = (directory: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((file) => [file, readFileSync(file, "utf8")])
  )

describe("Playwright options that keep the texts of the pages", () => {
  it("leaves no built-in console reporter, and the reports only when the suite asks", () => {
    const own = join(ROOT, "scripts/suite-playwright-privacy.mts")
    const asked = load({ ...open({ reports: temporary() }).run.env })
    const root = dirname(asked.outputDir)
    assert.deepEqual(asked.reporter, [
      [own],
      ["json", { outputFile: join(root, "report.json") }],
      [
        join(ROOT, "scripts/suite-playwright-reporter.mts"),
        { outputFile: join(root, "report.evidence") },
      ],
    ])
    const inherited = { PORTFOLIO_E2E_REPORT_DIR: temporary(), PORTFOLIO_E2E_MODE: "../x" }
    assert.deepEqual(load({ ...open().run.env, ...inherited }).reporter, [[own]])
  })

  it("records no trace, screenshot, video or output, also of a failure", () => {
    const options = load({ ...open().run.env })
    assert.deepEqual(options.use, { trace: "off", screenshot: "off", video: "off" })
    assert.equal(options.preserveOutput, "never")
  })

  it("always clears a directory that it has just made, the same for its workers", () => {
    const { run } = open()
    const env: NodeJS.ProcessEnv = { ...run.env }
    const { outputDir } = load(env)
    assert.equal(dirname(dirname(outputDir)), run.env[RUN_ENV])
    assert.equal(statSync(dirname(outputDir)).mode & 0o777, 0o700)
    // Playwright gives these to its workers.
    const worker = { ...env, DEBUG_COLORS: "1", PLAYWRIGHT_TEST: "1" }
    assert.equal(privacyOptions(worker, WORKER).outputDir, outputDir)
    assert.notEqual(load(env).outputDir, outputDir, "another start has another one")
  })

  it("takes no directory of the environment, even with the whole structure of a run", () => {
    // Everything that a run has, with the names, the modes and the owner of a real one.
    const { run } = open({ reports: temporary() })
    const env: NodeJS.ProcessEnv = { ...run.env }
    const previous = load(env).outputDir
    mkdirSync(join(previous, "a-test"), { recursive: true })
    for (const file of ["output/a-test/kept", "report.json", "report.evidence", "owner"]) {
      writeFileSync(join(dirname(previous), file), "kept")
    }
    const before = filesOf(run.env[RUN_ENV])
    assert.equal(Object.keys(before).length, 5)
    const again = load({ ...env })
    assert.notEqual(dirname(again.outputDir), dirname(previous))
    assert.doesNotMatch(JSON.stringify(again.reporter), new RegExp(dirname(previous)))
    assert.deepEqual(filesOf(run.env[RUN_ENV]), before, "nothing is cleared or written")
  })

  it("does not start without a runner that keeps what is printed", () => {
    const temporaryRoot = temporary()
    const closed = open()
    closed.run.close()
    for (const env of [
      {},
      { [OUTPUT_ENV]: join(temporaryRoot, "output") },
      { [RUN_ENV]: "/another" },
    ]) {
      assert.throws(
        () => privacyOptions({ ...env }, MAIN),
        /^Error: Playwright was not started: use `pnpm test:e2e`/
      )
    }
    const { env } = open().run
    assert.throws(
      () => privacyOptions({ ...env }, ["node", "cli.js", "test-server"]),
      /Playwright was not started/
    )
    assert.throws(() => load({ ...closed.run.env }), "a run that is over has no directory")
    assert.deepEqual(readdirSync(temporaryRoot), [])
  })

  it("refuses the variables and options that would print or keep more, without repeating them", () => {
    const refused = (work: () => unknown, name: string): void => {
      assert.throws(
        work,
        (error) =>
          error instanceof Error &&
          error.message.startsWith("Playwright was not started: ") &&
          !inspect(error).includes(SENTINEL),
        name
      )
    }
    const { env } = open().run
    // DEBUG is read before the configuration, so removing it there would be too late.
    for (const name of ["DEBUG", "NODE_DEBUG", "PW_TEST_REPORTER", "PLAYWRIGHT_HTML_OUTPUT_DIR"]) {
      refused(() => load({ ...env, [name]: SENTINEL }), name)
    }
    for (const options of [
      ["--reporter=list"],
      ["--reporter", "html"],
      ["--add-reporter=json"],
      ["--output", "/given"],
      ["--trace", "on"],
      ["--debug"],
      ["--ui"],
      ["--ui-port=0"],
      ["-u"],
      ["-xu"],
      ["--last-failed-file=/given"],
      ["--project=desktop", "e2e/theme.spec.ts", "--reporter=line"],
      [`--${SENTINEL}`],
    ]) {
      refused(() => load({ ...env }, options), options.join(" "))
    }
    assert.deepEqual(readdirSync(env[RUN_ENV]), ["stdout"])
    for (const options of [
      ["--config", "playwright.content.config.ts"],
      ["e2e/release-rum.spec.ts", "e2e/release-t33.spec.ts", "--project=desktop"],
      ["-c", "playwright.content.config.ts", "e2e-content/rf2.spec.ts"],
      ["--grep", "a title", "-j2", "-x", "--headed", "--project", "desktop", "mobile"],
    ]) {
      assert.doesNotThrow(
        () => load({ ...env, PLAYWRIGHT_BROWSERS_PATH: "/browsers" }, options),
        options.join(" ")
      )
    }
  })

  it("accepts only the two configurations of the repository, however they are written", () => {
    const { env } = open().run
    const spellings = (name: string): string[][] => [
      ["-c", name],
      [`-c${name}`],
      ["--config", name],
      [`--config=${name}`],
    ]
    for (const name of ["playwright.config.ts", "playwright.content.config.ts"]) {
      for (const path of [name, `./${name}`, join(ROOT, "apps/web", name)]) {
        for (const options of spellings(path)) {
          assert.doesNotThrow(() => load({ ...env }, [...options, "a.spec.ts"]), options.join(" "))
        }
      }
    }
    const before = readdirSync(env[RUN_ENV])
    for (const options of [
      ...["other.config.ts", `${SENTINEL}.ts`, "../playwright.config.ts", ".", "e2e"].flatMap(
        spellings
      ),
      ["-c"],
      ["--config"],
      ["--config="],
      ["-c=playwright.config.ts"],
      ["--config", "--grep", "playwright.config.ts"],
      ["-c", "playwright.config.ts", "--config=other.config.ts"],
      ["a.spec.ts", "-xc", "playwright.config.ts"],
    ]) {
      assert.throws(
        () => load({ ...env }, options),
        (error) =>
          error instanceof Error &&
          error.message.startsWith("Playwright was not started: ") &&
          !inspect(error).includes(SENTINEL),
        options.join(" ")
      )
    }
    assert.deepEqual(readdirSync(env[RUN_ENV]), before)
  })

  it("writes no reference that a test does not find", () => {
    assert.equal(Reflect.get(load({ ...open().run.env }), "updateSnapshots"), "none")
    // Whatever is fixed here reaches the shared configuration, and the other one copies it.
    const source = (name: string): string => readFileSync(join(ROOT, "apps/web", name), "utf8")
    assert.match(source("playwright.config.ts"), /^ {2}\.\.\.privacy,$/m)
    assert.match(source("playwright.content.config.ts"), /^ {2}\.\.\.base,$/m)
    assert.doesNotMatch(source("playwright.content.config.ts"), /Snapshot|reporter|output/)
  })

  it("starts Playwright without the variables that print values or redirect a report", () => {
    const removed = {
      DEBUG: "pw:api",
      DEBUG_FILE: "/tmp/x",
      NODE_DEBUG: "http",
      SELENIUM_REMOTE_URL: "http://127.0.0.1:1",
      PWDEBUG: "1",
      PW_TEST_REPORTER: "list",
      PW_TEST_HTML_REPORT_OPEN: "always",
      PWTEST_WATCH: "1",
      PLAYWRIGHT_JSON_OUTPUT_NAME: "other.json",
      PLAYWRIGHT_FORCE_TTY: "1",
      [RUN_ENV]: "/inherited",
      [REPORTS_ENV]: "1",
      [OUTPUT_ENV]: "/inherited",
    }
    const kept = {
      PATH: "/bin",
      PLAYWRIGHT_BROWSERS_PATH: "/browsers",
      PORTFOLIO_E2E_MODE: "isolated",
      LD_LIBRARY_PATH: "/libraries",
    }
    const ambient = { ...removed, ...kept }
    assert.deepEqual(safeEnvironment(ambient), kept)
    assert.equal(ambient.DEBUG, "pw:api", "the environment of the runner is not changed")
  })
})

describe("diagnosis of a Playwright run", () => {
  it("tells where and how a test failed, and nothing of what it said", () => {
    const { run, printed, stored } = open({ githubActions: true })
    const reporter = reporterFor(run)
    reporter.onStdOut(`${SENTINEL}\n`, hostileTest())
    reporter.onTestEnd(hostileTest(), hostileResult("failed"))
    reporter.onTestEnd(hostileTest("webkit-rum", "webkit"), hostileResult("timedOut", 30000))
    reporter.onTestEnd(hostileTest("mobile"), hostileResult("passed", 7))
    reporter.onTestEnd(hostileTest("tablet"), hostileResult("skipped", 0))
    reporter.onError(hostileError())
    reporter.onError({ message: SENTINEL })
    reporter.onEnd({ status: "failed" })
    run.close()
    for (const text of [printed(), stored()]) {
      assert.doesNotMatch(text, new RegExp(SENTINEL))
      const at = `${SPEC}:12 at ${HELPER}:20:5`
      for (const line of [
        `playwright production desktop chromium failed 1234ms ${at} ${UNKNOWN} reason=other`,
        `playwright production webkit-rum webkit timedOut 30000ms ${at} ${UNKNOWN} reason=timeout`,
        `playwright production mobile chromium passed 7ms ${SPEC}:12`,
        `playwright production tablet chromium skipped 0ms ${SPEC}:12`,
        `playwright production global-error at ${HELPER}:20:5`,
        "playwright production global-error",
        `::error file=${SPEC},line=12::Playwright failed (production desktop) ${UNKNOWN} reason=other`,
        `::error file=${SPEC},line=12::Playwright timedOut (production webkit-rum) ${UNKNOWN} reason=timeout`,
        `::error file=${HELPER},line=20::Playwright global error (production)`,
        "::error::Playwright global error (production)",
      ]) {
        assert.ok(text.split("\n").includes(line), `${line}\n---\n${text}`)
      }
      assert.match(
        text,
        /^playwright production total=4 passed=1 failed=1 timedOut=1 skipped=1 interrupted=0 errors=2 end=failed elapsed=\d+ms$/m
      )
    }
  })

  it("tells the route, the language and the theme of the page that failed", () => {
    const { run, printed } = open()
    const reporter = reporterFor(run)
    const pages = [
      ...ROUTE_IDS.flatMap((id) => LOCALES.map((locale) => [localizePath(id, locale), locale])),
      ["/missing-page", "en"],
    ] as const
    for (const [route = "", language = ""] of pages) {
      for (const theme of ["light", "dark"]) {
        const url = `https://127.0.0.1:8443${route}?a=${SENTINEL}#${SENTINEL}`
        const page = describePage({ url, language, theme })
        reporter.onTestEnd(hostileTest("desktop", "chromium", page), hostileResult("failed"))
        const known = route === "/missing-page" ? "other" : route
        assert.equal(page, `${known} ${language} ${theme}`)
      }
    }
    for (const [url, language, theme] of [
      [`https://example.com/${SENTINEL}`, SENTINEL, SENTINEL],
      [SENTINEL, "", ""],
    ] as const) {
      const page = describePage({ url, language, theme })
      assert.doesNotMatch(page, new RegExp(SENTINEL))
      reporter.onTestEnd(hostileTest("desktop", "chromium", page), hostileResult("failed"))
    }
    run.close()
    assert.doesNotMatch(printed(), new RegExp(SENTINEL))
    for (const [route, language] of pages.slice(0, -1)) {
      const line = ` route=${route} language=${language} theme=light reason=other\n`
      assert.ok(printed().includes(line), line)
    }
    for (const line of [
      "route=/pt-br/sobre language=pt-BR theme=dark",
      "route=/contact language=en theme=light",
      "route=other language=en theme=dark",
      "route=other language=unknown theme=unknown",
      UNKNOWN,
    ]) {
      assert.ok(printed().includes(` ${line} reason=other\n`), line)
    }
  })

  it("tells the kind of a failure, and nothing of its message", () => {
    const reasonOf = (message: string, status = "failed"): string | undefined => {
      const { run, printed } = open()
      const error = { ...hostileError(), message }
      reporterFor(run).onTestEnd(hostileTest(), { ...hostileResult(status), error })
      run.close()
      assert.doesNotMatch(printed(), new RegExp(SENTINEL))
      return / reason=(\S+)$/m.exec(printed())?.[1]
    }
    const colors = "\u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).\u001b[22m"
    for (const [message, reason] of [
      [`Error: ${colors}toBe\u001b[2m(\u001b[22mexpected\u001b[2m)\u001b[22m\n${SENTINEL}`, "toBe"],
      [`Error: ${SENTINEL}\n\nexpect(received).toEqual(expected) // deep equality`, "toEqual"],
      [`Error: expect(locator).not.toHaveText(expected) failed\n${SENTINEL}`, "not.toHaveText"],
      [`Error: expect(page).toHaveURL(expected) failed\nTimeout: 5000ms`, "toHaveURL"],
      [`Error: expect(received).to${SENTINEL}(expected)`, "other"],
      [`Error: page.goto: net::ERR_CONNECTION_REFUSED at https://a/${SENTINEL}`, "network"],
      [`Error: locator.click: strict mode violation: ${SENTINEL}`, "strict-mode"],
      [`TimeoutError: locator.click: Timeout 5000ms exceeded.\n${SENTINEL}`, "timeout"],
      ["Error: page.evaluate: Target page, context or browser has been closed", "closed"],
      [`TypeError: ${SENTINEL}`, "other"],
    ] as const) {
      assert.equal(reasonOf(message), reason, reason)
    }
    assert.equal(reasonOf("Test timeout of 30000ms exceeded.", "timedOut"), "timeout")
    // The ones that passed have no failure to explain.
    assert.equal(reasonOf(SENTINEL, "passed"), undefined)
  })

  it("writes no annotation outside GitHub Actions", () => {
    const { run, printed } = open()
    const reporter = reporterFor(run)
    reporter.onTestEnd(hostileTest(), hostileResult("failed"))
    reporter.onError(hostileError())
    run.close()
    assert.match(printed(), /^playwright production desktop chromium failed /m)
    assert.doesNotMatch(printed(), /^::/m)
  })

  it("rebuilds every line from closed values, whatever the child printed", () => {
    const { run, printed, stored } = open({ githubActions: true })
    const forged = {
      kind: "test",
      project: `desktop ${SENTINEL}`,
      browser: SENTINEL,
      status: "failed",
      durationMs: SENTINEL,
      test: { file: `${SPEC}\n::add-mask::${SENTINEL}`, line: 1, column: 1 },
      at: { file: SPEC, line: `1${SENTINEL}`, column: 1 },
      page: `/${SENTINEL} ${SENTINEL} ${SENTINEL}`,
      reason: `toBe ${SENTINEL}`,
      title: SENTINEL,
    }
    writeSync(
      run.stdout,
      [
        SENTINEL,
        `::error::${SENTINEL}`,
        `{"kind":"test","status":"${SENTINEL}"}`,
        JSON.stringify(forged),
        JSON.stringify({ ...forged, test: { file: `apps/web/e2e/${SENTINEL}.ts`, line: 1 } }),
        JSON.stringify({ kind: SENTINEL }),
        JSON.stringify({ kind: "budget", name: SENTINEL, bytes: 1, files: 1 }),
        JSON.stringify({ kind: "budget", name: "home-js", bytes: SENTINEL, files: 1 }),
        JSON.stringify({ kind: "end", status: SENTINEL }),
        "null",
        "[]",
        `"${SENTINEL}"`,
        "x".repeat(100_000),
        "",
      ].join("\n")
    )
    run.close()
    for (const text of [printed(), stored()]) {
      assert.doesNotMatch(text, new RegExp(`${SENTINEL}|add-mask|xxxx`))
      assert.match(
        text,
        /^playwright production unknown unknown failed \?ms unknown-location route=unknown language=unknown theme=unknown reason=unknown$/m,
        text
      )
      assert.match(
        text,
        /^::error::Playwright failed \(production unknown\) route=unknown language=unknown theme=unknown reason=unknown$/m
      )
      assert.match(text, / total=2 passed=0 failed=2 .* end=missing /m)
    }
  })

  it("keeps the proofs of the JavaScript budgets, rebuilt from their numbers", () => {
    const { run, printed } = open()
    const reporter = reporterFor(run)
    reporter.onStdOut("home JS (gzip): 4321 bytes in 3 files\n", hostileTest())
    reporter.onStdOut(
      Buffer.from(
        `${SENTINEL}\nhome JS with RUM (gzip): 99 bytes in 2 files and 1 inline scripts\n`
      ),
      hostileTest("mobile")
    )
    reporter.onStdOut(`home JS (gzip): 1 bytes in 1 files ${SENTINEL}\n`, hostileTest())
    reporter.onStdOut(`${SENTINEL} home JS (gzip): 1 bytes in 1 files\n`, hostileTest())
    reporter.onStdOut(`home JS (gzip): ${SENTINEL} bytes in 1 files\n`, hostileTest())
    run.close()
    assert.doesNotMatch(printed(), new RegExp(SENTINEL))
    assert.deepEqual(
      printed()
        .split("\n")
        .filter((line) => line.includes("home JS")),
      [
        `playwright production desktop ${SPEC}:12 home JS (gzip): 4321 bytes in 3 files`,
        `playwright production mobile ${SPEC}:12 home JS with RUM (gzip): 99 bytes in 2 files and 1 inline scripts`,
      ]
    )
  })

  it("reads its records after an output that does not end its line", () => {
    const { run, printed } = open()
    // As a spec that prints when it is loaded, before there is a reporter.
    writeSync(run.stdout, SENTINEL)
    const reporter = reporterFor(run)
    assert.equal(reporter.printsToStdio(), true)
    reporter.onTestEnd(hostileTest(), hostileResult("passed", 7))
    writeSync(run.stdout, SENTINEL)
    reporter.onEnd({ status: "passed" })
    run.close()
    assert.doesNotMatch(printed(), new RegExp(SENTINEL))
    assert.match(printed(), /^playwright production desktop chromium passed 7ms /m)
    assert.match(printed(), / total=1 passed=1 .* end=passed /m)
  })

  it("says that there is no diagnosis when the reporter never ran", () => {
    const { run, printed, stored } = open()
    writeSync(run.stdout, `${SENTINEL}\n`)
    run.close()
    assert.doesNotMatch(printed(), new RegExp(SENTINEL))
    assert.match(printed(), /^playwright production no diagnosis: the reporter wrote nothing$/m)
    assert.equal(stored(), printed())
  })

  it("removes only its own directory and keeps what others left", () => {
    const first = open()
    writeFileSync(join(first.temporaryRoot, "of-others"), "kept")
    mkdirSync(first.diagnosticsDirectory, { recursive: true })
    writeFileSync(join(first.diagnosticsDirectory, "of-others.log"), "kept")
    const second = openDiagnosticRun({
      mode: "preview",
      suite: "release",
      diagnosticsDirectory: first.diagnosticsDirectory,
      temporaryRoot: first.temporaryRoot,
      githubActions: false,
      write: () => {},
    })
    const own = first.run.env[RUN_ENV]
    const other = second.env[RUN_ENV]
    assert.notEqual(own, other)
    assert.equal(resolve(own, ".."), first.temporaryRoot)
    assert.equal(statSync(own).mode & 0o777, 0o700)
    // What a failure leaves in the output goes with the run.
    mkdirSync(join(own, "output", "a-test"), { recursive: true })
    writeFileSync(join(own, "output", "a-test", "error-context.md"), SENTINEL)
    first.run.close()
    first.run.close()
    assert.equal(existsSync(own), false)
    assert.equal(existsSync(other), true)
    assert.equal(readFileSync(join(first.temporaryRoot, "of-others"), "utf8"), "kept")
    assert.equal(readFileSync(join(first.diagnosticsDirectory, "of-others.log"), "utf8"), "kept")
    assert.equal(first.printed().match(/no diagnosis/g)?.length, 1, "closed once")
    second.close()
    assert.deepEqual(readdirSync(first.diagnosticsDirectory).sort(), [
      "of-others.log",
      "release-preview.log",
      "release-production.log",
    ])
  })

  it("never hides the result of a run behind its own failure", () => {
    const occupied = join(temporary(), "a-file")
    writeFileSync(occupied, "not a directory")
    let printed = ""
    const run = openDiagnosticRun({
      mode: "production",
      suite: "test-image",
      diagnosticsDirectory: occupied,
      temporaryRoot: temporary(),
      githubActions: false,
      write: (text) => {
        printed += text
      },
    })
    assert.doesNotThrow(() => run.close())
    assert.match(printed, /no diagnosis/)
    assert.match(printed, /^playwright production diagnosis not stored$/m)
  })
})

describe("reports of a Playwright run", () => {
  // What Playwright writes: the raw report by its own reporter, and the evidence by the one here.
  const write = (run: Run): void => {
    for (const [, options] of load({ ...run.env }).reporter) {
      if (options?.outputFile.endsWith(".json")) writeFileSync(options.outputFile, "raw")
      else if (options) new EvidenceReporter(options).onEnd()
    }
  }

  it("go to the directory of the suite, by the mode of the run", () => {
    const reports = temporary()
    const { run, printed, temporaryRoot } = open({ reports })
    write(run)
    run.close()
    assert.equal(readFileSync(join(reports, "production.json"), "utf8"), "raw")
    const evidence = JSON.parse(readFileSync(join(reports, "production.evidence"), "utf8")) as {
      occurrences: unknown[]
    }
    assert.deepEqual(evidence.occurrences, [])
    assert.doesNotMatch(printed(), /not stored/)
    assert.deepEqual(readdirSync(temporaryRoot), [])
  })

  it("never go over a file that is there", () => {
    const reports = temporary()
    for (const kind of ["json", "evidence"]) {
      writeFileSync(join(reports, `production.${kind}`), "kept")
    }
    const before = filesOf(reports)
    const { run, printed } = open({ reports })
    write(run)
    run.close()
    assert.deepEqual(filesOf(reports), before)
    assert.match(printed(), /^playwright production reports not stored$/m)
  })

  it("are not made for an inherited directory, whoever starts Playwright", () => {
    const inherited = temporary()
    writeFileSync(join(inherited, "production.json"), "kept")
    const before = filesOf(inherited)
    const saved = process.env.PORTFOLIO_E2E_REPORT_DIR
    process.env.PORTFOLIO_E2E_REPORT_DIR = inherited
    try {
      const { run } = open()
      assert.equal(REPORTS_ENV in run.env, false)
      write(run)
      new EvidenceReporter().onEnd()
      run.close()
    } finally {
      if (saved === undefined) delete process.env.PORTFOLIO_E2E_REPORT_DIR
      else process.env.PORTFOLIO_E2E_REPORT_DIR = saved
    }
    assert.deepEqual(filesOf(inherited), before)
  })

  it("are asked for only in the memory of the process that the suite starts", async () => {
    const reports = temporary()
    const entry = join(temporary(), "entry.mts")
    // As an entry: it runs only when it is the program, and then opens a run of Playwright.
    writeFileSync(
      entry,
      `import { pathToFileURL } from "node:url"
      import { openDiagnosticRun } from ${JSON.stringify(pathToFileURL(join(ROOT, "scripts/suite-playwright-privacy.mts")).href)}
      const run = openDiagnosticRun({
        mode: "production",
        suite: "release",
        diagnosticsDirectory: ${JSON.stringify(temporary())},
        temporaryRoot: ${JSON.stringify(temporary())},
        write: () => {},
      })
      run.close()
      globalThis.startedAsProgram = import.meta.url === pathToFileURL(process.argv[1] ?? "").href
      globalThis.askedForReports = ${JSON.stringify(REPORTS_ENV)} in run.env`
    )
    const [, , code = "", path = "", ...rest] = playwrightStart("scripts/release-e2e.mts", reports)
    assert.equal(path, join(ROOT, "scripts/release-e2e.mts"))
    assert.deepEqual(rest, [], "the entry gets no argument")
    const program = code.replaceAll(pathToFileURL(path).href, pathToFileURL(entry).href)
    const saved = process.argv
    process.argv = ["node", entry]
    try {
      await import(`data:text/javascript,${encodeURIComponent(program)}`)
    } finally {
      process.argv = saved
      requestReports(undefined)
    }
    assert.equal(Reflect.get(globalThis, "startedAsProgram"), true)
    assert.equal(Reflect.get(globalThis, "askedForReports"), true)
    assert.equal(REPORTS_ENV in open().run.env, false)
  })
})

describe("Playwright started by hand", () => {
  const start = async (
    options: string[],
    code: number | null,
    act: (child: EventEmitter, env: NodeJS.ProcessEnv, signals: EventEmitter) => void = () => {},
    ambient: NodeJS.ProcessEnv = {}
  ) => {
    const inherited = temporary()
    for (const file of ["production.json", "production.evidence"]) {
      writeFileSync(join(inherited, file), "kept")
    }
    const before = filesOf(inherited)
    const temporaryRoot = temporary()
    const signals = new EventEmitter()
    const killed: string[] = []
    let printed = ""
    let command: string[] = []
    const result = await runDirect(options, {
      env: {
        PATH: "/bin",
        DEBUG: "pw:api",
        PW_TEST_REPORTER: "list",
        PORTFOLIO_E2E_MODE: "production",
        PORTFOLIO_E2E_BASE_URL: "https://127.0.0.1:1",
        PORTFOLIO_E2E_REPORT_DIR: inherited,
        [REPORTS_ENV]: "1",
        [RUN_ENV]: inherited,
        [OUTPUT_ENV]: inherited,
        ...ambient,
      },
      signals,
      open: (own) =>
        openDiagnosticRun({
          ...own,
          temporaryRoot,
          diagnosticsDirectory: temporary(),
          githubActions: false,
          write: (text) => {
            printed += text
          },
        }),
      start: (args, { env, stdio }) => {
        command = args
        assert.deepEqual([stdio[0], stdio[2]], ["ignore", "ignore"])
        assert.equal(env.PORTFOLIO_E2E_BASE_URL, "https://127.0.0.1:1")
        assert.equal(REPORTS_ENV in env, false)
        const { reporter, outputDir } = privacyOptions(env, ["node", ...args])
        assert.equal(reporter.length, 1)
        assert.equal(dirname(dirname(dirname(outputDir))), temporaryRoot)
        // A spec that prints when it is loaded, before any reporter.
        writeSync(stdio[1], `${SENTINEL}\n::error::${SENTINEL}\n`)
        const child = Object.assign(new EventEmitter(), {
          kill: (signal: string) => killed.push(signal),
        })
        queueMicrotask(() => {
          act(child, env, signals)
          child.emit("close", code)
        })
        return child
      },
    })
    assert.deepEqual(filesOf(inherited), before)
    assert.deepEqual(readdirSync(temporaryRoot), [])
    assert.equal(signals.eventNames().length, 0)
    assert.doesNotMatch(printed, new RegExp(SENTINEL))
    return { result, command, killed, printed }
  }

  it("keeps what a spec prints when it is loaded, the options and the exit code", async () => {
    for (const code of [0, 1, 130]) {
      const options = ["-c", "playwright.content.config.ts", "a.spec.ts"]
      const { result, command, printed } = await start(options, code)
      assert.equal(result, code)
      assert.deepEqual(command.slice(1), ["test", ...options])
      assert.equal(command[0], join(ROOT, "apps/web/node_modules/@playwright/test/cli.js"))
      assert.match(printed, /^playwright production no diagnosis/)
    }
    assert.equal((await start([], null)).result, 1, "ended by a signal")
  })

  it("leaves the temporary directory of the specs as it was, for their sockets and the cache", async () => {
    // The limit of the path of a Unix socket is 107 bytes, and a runner may have a long root.
    const root = "/tmp".padEnd(70, "/long-root")
    let seen: string | undefined
    await start(
      [],
      0,
      (_child, env) => {
        seen = env.TMPDIR
      },
      { TMPDIR: root }
    )
    assert.equal(seen, root)
    const specs = join(ROOT, "apps/web/e2e")
    const prefixes = readdirSync(specs)
      .filter((name) => name.endsWith(".spec.ts"))
      .flatMap((name) => [
        ...readFileSync(join(specs, name), "utf8").matchAll(/tempSocket\([`"]([^`"]+)[`"]\)/g),
      ])
      .map(([, prefix = ""]) => prefix.replaceAll(/\$\{\w+\}/g, "production"))
    assert.ok(prefixes.length > 0)
    for (const prefix of prefixes) {
      assert.ok(Buffer.byteLength(join(seen ?? "", `${prefix}XXXXXX`, "a.sock")) <= 107, prefix)
    }
  })

  it("hands an interruption over as the one that Playwright ends in order", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const { killed, result } = await start([], 130, (_child, _env, signals) => {
        signals.emit(signal)
      })
      assert.deepEqual([killed, result], [["SIGINT"], 130], signal)
    }
  })

  it("refuses an unsafe option before anything is made", async () => {
    for (const options of [["--reporter=list"], ["-c", "other.config.ts"]]) {
      await assert.rejects(
        runDirect(options, {
          open: () => assert.fail("a run was opened"),
          start: () => assert.fail("Playwright was started"),
        }),
        /^Error: Playwright was not started: /
      )
    }
  })
})

describe("Playwright JSON report", () => {
  it("is refused without repeating it or keeping the cause", () => {
    let thrown: unknown
    try {
      parseReportJson(`{"suites": [${SENTINEL}`, "production")
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown instanceof Error)
    assert.equal(thrown.message, "Playwright production: invalid JSON report")
    assert.equal(thrown.cause, undefined)
    assert.doesNotMatch(inspect(thrown), new RegExp(SENTINEL))
    assert.deepEqual(parseReportJson(`{"suites":[]}`, "production"), { suites: [] })
  })
})

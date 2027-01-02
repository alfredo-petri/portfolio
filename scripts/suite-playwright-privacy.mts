// Keeps the texts of the pages out of what the jobs with Playwright print and publish (Spec 005,
// CA-48). What the child prints goes to a private file, also what a spec prints when it is loaded.
// Its reporter prints records, and the runner rebuilds each line from closed values. Only builtins: the job ci imports this
// without installing anything, and copies of the scripts come without the folder of the specs.
import {
  closeSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// From the runner to its Playwright: that its output is captured, with the directory where it makes
// the one of its output, and that the reports were asked for. Nothing there is read or cleared.
export const RUN_ENV = "PORTFOLIO_E2E_RUN_DIRECTORY"
export const REPORTS_ENV = "PORTFOLIO_E2E_RUN_REPORTS"
// From the main process of Playwright to its workers, which load the configuration too.
export const OUTPUT_ENV = "PORTFOLIO_E2E_OUTPUT_DIR"
const OWN_VARIABLES: readonly string[] = [RUN_ENV, REPORTS_ENV, OUTPUT_ENV]

const ROOT = resolve(import.meta.dirname, "..")
const WEB = join(ROOT, "apps/web")
// What the jobs publish when they fail. Only rebuilt lines are written here.
export const DIAGNOSTICS_DIRECTORY = join(ROOT, "apps/web/test-results/safe-diagnostics")
// Where a test or a failure may be. A name that is not a file of these folders is never repeated.
const SOURCE_DIRECTORIES = ["apps/web/e2e", "apps/web/e2e-content", "apps/web/measure"]
const MODES = ["production", "preview", "isolated", "development"]
const PROJECTS = ["desktop", "tablet", "mobile", "firefox-rum", "webkit-rum"]
const BROWSERS = ["chromium", "firefox", "webkit"]
const STATUSES = ["passed", "failed", "timedOut", "skipped", "interrupted"] as const
const FAILURES: readonly string[] = ["failed", "timedOut", "interrupted"]
const END_STATUSES = ["passed", "failed", "timedout", "interrupted"]
// Same value as in apps/web/e2e/playwright-proof.ts.
const BROWSER_ANNOTATION = "portfolio.e2e.effective-browser"
const PAGE_ANNOTATION = "portfolio.e2e.page"
// Where a test failed, by the words that `describePage` of that file gives. The routes are the ones of
// apps/web/src/i18n/routes.ts, and any other page, as the one that is not found, is "other".
const ROUTES = [
  ...["/", "/about", "/experience", "/projects", "/blog", "/contact"],
  ...["/pt-br", "/pt-br/sobre", "/pt-br/experiencia", "/pt-br/projetos", "/pt-br/blog"],
  ...["/pt-br/contato", "other"],
]
const LANGUAGES = ["en", "pt-BR"]
const THEMES = ["light", "dark"]
// Why it failed: the assertion, by its name, or the kind of the error. The message has what was read of the page, so
// it is only matched with these, and never repeated.
const ASSERTIONS = [
  ...["toBe", "toBeCloseTo", "toBeDefined", "toBeFalsy", "toBeGreaterThan"],
  ...["toBeGreaterThanOrEqual", "toBeInstanceOf", "toBeLessThan", "toBeLessThanOrEqual"],
  ...["toBeNaN", "toBeNull", "toBeTruthy", "toBeUndefined", "toContain", "toContainEqual"],
  ...["toEqual", "toHaveLength", "toHaveProperty", "toMatch", "toMatchObject", "toPass"],
  ...["toStrictEqual", "toThrow", "toBeAttached", "toBeChecked", "toBeDisabled", "toBeEditable"],
  ...["toBeEmpty", "toBeEnabled", "toBeFocused", "toBeHidden", "toBeInViewport", "toBeOK"],
  ...["toBeVisible", "toContainText", "toHaveAccessibleDescription", "toHaveAccessibleName"],
  ...["toHaveAttribute", "toHaveClass", "toHaveCount", "toHaveCSS", "toHaveId"],
  ...["toHaveJSProperty", "toHaveRole", "toHaveText", "toHaveTitle", "toHaveURL", "toHaveValue"],
]
const REASONS = [
  ...ASSERTIONS.flatMap((name) => [name, `not.${name}`]),
  ...["timeout", "network", "strict-mode", "closed", "other"],
]
// The lines that the specs print about the JavaScript budgets, told again by their numbers only.
const BUDGETS = [
  {
    name: "home-js",
    pattern: /^home JS \(gzip\): (\d{1,9}) bytes in (\d{1,4}) files$/,
    text: ([bytes, files]: number[]) => `home JS (gzip): ${bytes} bytes in ${files} files`,
    size: 2,
  },
  {
    name: "home-js-rum",
    pattern:
      /^home JS with RUM \(gzip\): (\d{1,9}) bytes in (\d{1,4}) files and (\d{1,4}) inline scripts$/,
    text: ([bytes, files, inline]: number[]) =>
      `home JS with RUM (gzip): ${bytes} bytes in ${files} files and ${inline} inline scripts`,
    size: 3,
  },
]
// Variables of Playwright and of its debugging: they print values, add reporters, move a report or
// send the pages to another server.
const UNSAFE_VARIABLE =
  /^(?:(?:NODE_)?DEBUG(?:_.*)?|PWDEBUG.*|PW_.*|PWTEST_.*|SELENIUM_.*|PLAYWRIGHT_(?!BROWSERS_PATH$).*)$/
// The options that only choose what runs and how. The command line wins over the configuration, so
// any other, as --reporter, --output or --trace, would undo what is set here.
const SAFE_OPTION =
  /^(?:-x|-[gGj].*|--(?:forbid-only|fully-parallel|headed|no-deps|pass-with-no-tests)|--(?:global-timeout|grep|grep-invert|max-failures|project|repeat-each|shard|timeout|workers)(?:=.*)?)$/s

export const safeEnvironment = (ambient: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(ambient).filter(
      ([name]) => !UNSAFE_VARIABLE.test(name) && !OWN_VARIABLES.includes(name)
    )
  )

const RUN_PREFIX = "portfolio-playwright-"
const isRunName = (name: string): boolean =>
  name.startsWith(RUN_PREFIX) && /^[A-Za-z0-9]{6}$/.test(name.slice(RUN_PREFIX.length))
const ownDirectory = (parent: string): string => mkdtempSync(join(resolve(parent), RUN_PREFIX))

// The only configurations that have what is fixed here, named from their folder.
const CONFIGURATIONS = ["playwright.config.ts", "playwright.content.config.ts"]

export const refuseUnsafeOptions = (options: readonly string[]): void => {
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index] ?? ""
    let configuration = /^(?:-c|--config=)(.+)$/s.exec(option)?.[1]
    if (option === "-c" || option === "--config") {
      index += 1
      configuration = options[index] ?? ""
    }
    if (configuration !== undefined) {
      const path = relative(WEB, resolve(WEB, configuration))
      if (CONFIGURATIONS.includes(path)) continue
      throw new Error(
        `Playwright was not started: the configuration is ${CONFIGURATIONS.join(" or ")}`
      )
    }
    if (option.startsWith("-") && !SAFE_OPTION.test(option)) {
      throw new Error(
        "Playwright was not started: only the options that choose what runs are accepted. Reporters, output, trace, debug, UI and snapshots are fixed"
      )
    }
  }
}

// DEBUG is read before the configuration, and the options are applied after it: neither can be
// undone from here. The names and values are not told, as they may carry anything.
const refuseUnsafeStart = (
  env: NodeJS.ProcessEnv,
  [, , command, ...options]: readonly string[]
): void => {
  if (!isRunName(basename(env[RUN_ENV] ?? "")) || command !== "test") {
    throw new Error(
      "Playwright was not started: use `pnpm test:e2e`, here or in apps/web, which keeps what the specs print"
    )
  }
  if (Object.keys(env).some((name) => UNSAFE_VARIABLE.test(name))) {
    throw new Error("Playwright was not started: a variable prints values or moves a report")
  }
  refuseUnsafeOptions(options)
}

const outputRoot = (run: string): string => {
  try {
    return ownDirectory(run)
  } catch {
    throw new Error("Playwright was not started: its run is over")
  }
}

const WORKER_ENTRY = /^(?:worker|loader)ProcessEntry\.js$/

// What the configurations take from here. Playwright clears the output directory when it starts, so
// its main process always makes a new one, whatever the environment says. Only a worker, known by
// its own program, takes the one of the environment, which its main process has just written.
export const privacyOptions = (
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv
) => {
  if (!WORKER_ENTRY.test(basename(argv[1] ?? ""))) {
    refuseUnsafeStart(env, argv)
    env[OUTPUT_ENV] = join(outputRoot(env[RUN_ENV] ?? ""), "output")
  }
  const outputDir = env[OUTPUT_ENV]
  if (outputDir === undefined) throw new Error("Playwright was not started: no output directory")
  const report = join(dirname(outputDir), "report")
  const reporter: ([string] | [string, { outputFile: string }])[] = [
    [join(import.meta.dirname, "suite-playwright-privacy.mts")],
  ]
  // The raw report quotes the failures: it stays beside the output until the runner takes it.
  if (env[REPORTS_ENV] === "1") {
    reporter.push(
      ["json", { outputFile: `${report}.json` }],
      [
        join(import.meta.dirname, "suite-playwright-reporter.mts"),
        { outputFile: `${report}.evidence` },
      ]
    )
  }
  return {
    reporter,
    outputDir,
    preserveOutput: "never" as const,
    // A reference that is missing fails the test, and is not written beside it.
    updateSnapshots: "none" as const,
    use: { trace: "off" as const, screenshot: "off" as const, video: "off" as const },
  }
}

// The message of the parser quotes the text, and a cause would carry it along.
export const parseReportJson = (json: string, mode: string): unknown => {
  try {
    return JSON.parse(json) as unknown
  } catch {
    throw new Error(`Playwright ${mode}: invalid JSON report`)
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// Returns the constant of the list, never the value that came.
const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  values.find((item) => item === value)

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 999_999_999
    ? value
    : undefined

const sourceFiles = (): string[] =>
  SOURCE_DIRECTORIES.flatMap((directory) => {
    try {
      return readdirSync(join(ROOT, directory))
        .filter((name) => name.endsWith(".ts"))
        .map((name) => `${directory}/${name}`)
    } catch {
      return []
    }
  })

// What a refusal may say of a report: a name of these lists, never the one that came.
export const knownProject = (name: unknown): string => oneOf(PROJECTS, name) ?? "unknown project"
export const knownSource = (file: unknown): string => oneOf(sourceFiles(), file) ?? "unknown file"

const COLORS = new RegExp(`${String.fromCharCode(27)}\\[[\\d;]*m`, "g")
const ASSERTION = /\bexpect(?:\.\w+)?\([^()\n]*\)((?:\.(?:not|resolves|rejects))*)\.(\w+)\(/
const KINDS = [
  ["closed", /\bTarget (?:page, context or browser has been|closed)/],
  ["network", /\b(?:net::ERR_|NS_ERROR_)/],
  ["strict-mode", /\bstrict mode violation\b/],
  ["timeout", /\bTest timeout of \d+ms exceeded\b|\bTimeout \d+ms exceeded\b/],
] as const

// Returns a constant of the lists, never a part of the message.
const reasonOf = (status: unknown, message: unknown): string => {
  if (status === "timedOut") return "timeout"
  const text = typeof message === "string" ? message.replaceAll(COLORS, "") : ""
  const [, modifiers = "", name] = ASSERTION.exec(text) ?? []
  const assertion = oneOf(ASSERTIONS, name)
  if (assertion) return modifiers.includes(".not") ? `not.${assertion}` : assertion
  return KINDS.find(([, pattern]) => pattern.test(text))?.[0] ?? "other"
}

const renderer = (mode: unknown, annotate: boolean) => {
  const name = oneOf(MODES, mode) ?? "local"
  const files = sourceFiles()
  const totals = { total: 0, passed: 0, failed: 0, timedOut: 0, skipped: 0, interrupted: 0 }
  let errors = 0
  let end = "missing"

  const place = (value: unknown) => {
    if (!isRecord(value)) return undefined
    const file = oneOf(files, value.file)
    const line = count(value.line)
    if (file === undefined || line === undefined) return undefined
    const column = count(value.column)
    return { file, line, short: `${file}:${line}`, full: `${file}:${line}:${column ?? 0}` }
  }

  const lines = (record: unknown): string[] => {
    if (!isRecord(record)) return []
    const project = oneOf(PROJECTS, record.project) ?? "unknown"
    const test = place(record.test)
    const at = place(record.at)
    if (record.kind === "test") {
      const status = oneOf(STATUSES, record.status)
      if (!status) return []
      totals.total += 1
      totals[status] += 1
      const browser = oneOf(BROWSERS, record.browser) ?? "unknown"
      const duration = count(record.durationMs) ?? "?"
      const line =
        `playwright ${name} ${project} ${browser} ${status} ${duration}ms ` +
        `${test?.short ?? "unknown-location"}${at ? ` at ${at.full}` : ""}`
      if (!FAILURES.includes(status)) return [line]
      const words = typeof record.page === "string" ? record.page.split(" ") : []
      const why = [
        `route=${oneOf(ROUTES, words[0]) ?? "unknown"}`,
        `language=${oneOf(LANGUAGES, words[1]) ?? "unknown"}`,
        `theme=${oneOf(THEMES, words[2]) ?? "unknown"}`,
        `reason=${oneOf(REASONS, record.reason) ?? "unknown"}`,
      ].join(" ")
      if (!annotate) return [`${line} ${why}`]
      const where = test ? ` file=${test.file},line=${test.line}` : ""
      return [`${line} ${why}`, `::error${where}::Playwright ${status} (${name} ${project}) ${why}`]
    }
    if (record.kind === "error") {
      errors += 1
      const line = `playwright ${name} global-error${at ? ` at ${at.full}` : ""}`
      if (!annotate) return [line]
      const where = at ? ` file=${at.file},line=${at.line}` : ""
      return [line, `::error${where}::Playwright global error (${name})`]
    }
    if (record.kind === "budget") {
      const budget = BUDGETS.find((item) => item.name === record.name)
      const values = Array.isArray(record.values) ? record.values.map(count) : []
      if (!budget || values.length !== budget.size) return []
      const numbers = values.filter((value) => value !== undefined)
      if (numbers.length !== budget.size) return []
      return [
        `playwright ${name} ${project} ${test?.short ?? "unknown-location"} ${budget.text(numbers)}`,
      ]
    }
    if (record.kind === "end") end = oneOf(END_STATUSES, record.status) ?? end
    return []
  }

  const summary = (): string =>
    `playwright ${name} ${Object.entries(totals)
      .map(([key, value]) => `${key}=${value}`)
      .join(" ")} errors=${errors} end=${end}`

  return { name, lines, summary, ended: () => end !== "missing" }
}

const parseLine = (line: string): unknown => {
  try {
    return JSON.parse(line) as unknown
  } catch {
    return undefined
  }
}

// Where the suite wants the reports. It is told only within the process that the suite starts, and
// never by a variable, which any other start could inherit.
let requestedReports: string | undefined
export const requestReports = (directory: string | undefined): void => {
  requestedReports = directory
}

// Starts the entry of a Playwright project as `node <entry>` would, but first tells it, in its own
// memory, where this run wants the reports. The environment would take that to any other start.
export const playwrightStart = (entry: string, directory: string): string[] => {
  const privacy = import.meta.url
  const path = join(ROOT, entry)
  const code = [
    `import { requestReports } from ${JSON.stringify(privacy)}`,
    `requestReports(${JSON.stringify(directory)})`,
    `await import(${JSON.stringify(pathToFileURL(path).href)})`,
  ].join("\n")
  return ["--input-type=module", "--eval", code, path]
}

// Never over a file that is there.
const deliverReports = (own: string, directory: string, name: string): void => {
  const [root, ...others] = readdirSync(own).filter(isRunName)
  if (root === undefined || others.length > 0) throw new Error("no single output directory")
  for (const kind of ["json", "evidence"]) {
    copyFileSync(
      join(own, root, `report.${kind}`),
      join(directory, `${name}.${kind}`),
      constants.COPYFILE_EXCL
    )
  }
}

export type DiagnosticRunOptions = {
  mode: string
  suite: "release" | "test-image" | "direct"
  reports?: string | undefined
  diagnosticsDirectory?: string
  temporaryRoot?: string
  githubActions?: boolean
  write?: (text: string) => void
}

// One start of Playwright, seen from the runner. `env` and `stdout` go to the child; `close` prints
// and keeps what can be told of it, delivers the reports and removes the directory that was made
// here, with whatever the child left in it. It never throws: the result of the run is told by its exit code.
export const openDiagnosticRun = ({
  mode,
  suite,
  reports = requestedReports,
  diagnosticsDirectory = DIAGNOSTICS_DIRECTORY,
  temporaryRoot = tmpdir(),
  githubActions = process.env.GITHUB_ACTIONS === "true",
  write = (text) => {
    process.stdout.write(text)
  },
}: DiagnosticRunOptions) => {
  const own = ownDirectory(temporaryRoot)
  const captured = join(own, "stdout")
  const stdout = openSync(captured, "a", 0o600)
  const startedAt = Date.now()
  let closed = false

  const diagnosis = (): { name: string; text: string } => {
    const { name, lines, summary, ended } = renderer(mode, githubActions)
    let records = ""
    try {
      records = readFileSync(captured, "utf8")
    } catch {
      // Told below, as when nothing was written.
    }
    const rebuilt = records.split("\n").flatMap((line) => lines(parseLine(line)))
    if (rebuilt.length === 0 && !ended()) {
      return { name, text: `playwright ${name} no diagnosis: the reporter wrote nothing\n` }
    }
    return {
      name,
      text: `${[...rebuilt, `${summary()} elapsed=${Date.now() - startedAt}ms`].join("\n")}\n`,
    }
  }

  return {
    env: {
      [RUN_ENV]: own,
      ...(reports === undefined ? {} : { [REPORTS_ENV]: "1" }),
    },
    stdout,
    close: (): void => {
      if (closed) return
      closed = true
      closeSync(stdout)
      const { name, text } = diagnosis()
      write(text)
      try {
        mkdirSync(diagnosticsDirectory, { recursive: true, mode: 0o700 })
        writeFileSync(join(diagnosticsDirectory, `${suite}-${name}.log`), text, { mode: 0o600 })
      } catch {
        write(`playwright ${name} diagnosis not stored\n`)
      }
      if (reports !== undefined) {
        try {
          deliverReports(own, reports, name)
        } catch {
          write(`playwright ${name} reports not stored\n`)
        }
      }
      try {
        rmSync(own, { recursive: true, force: true })
      } catch {
        write(`playwright ${name} temporary output not removed\n`)
      }
    },
  }
}

type Location = { file: string; line: number; column: number }
type ReportedTest = {
  location?: Location
  annotations?: readonly { type?: string; description?: string }[]
  parent?: { project?: () => { name?: string } | undefined }
}
// The message is there, and only `reasonOf` reads it.
type ReportedError = { message?: string; location?: Location }
type ReportedResult = {
  status?: string
  duration?: number
  error?: ReportedError
  errors?: readonly ReportedError[]
}

const located = (location: Location | undefined) =>
  location && {
    file: relative(ROOT, location.file).replaceAll("\\", "/"),
    line: location.line,
    column: location.column,
  }

const identity = (test: ReportedTest | undefined) => ({
  project: test?.parent?.project?.()?.name,
  browser: test?.annotations?.find(({ type }) => type === BROWSER_ANNOTATION)?.description,
  test: located(test?.location),
})

// The reporter that takes the place of `list` and `github`: it never says a title, a message, a
// value, an output or an attachment. Its lines are for the runner, among whatever else is printed.
export default class SafeReporter {
  private readonly write: (text: string) => void

  constructor({
    write = (text: string) => {
      process.stdout.write(text)
    },
  }: { write?: (text: string) => void } = {}) {
    this.write = write
  }

  // Without this, Playwright would add a console reporter of its own.
  printsToStdio(): boolean {
    return true
  }

  onTestEnd(test: ReportedTest, result: ReportedResult): void {
    const failed = result.errors?.find(({ location }) => location) ?? result.error
    this.send({
      kind: "test",
      ...identity(test),
      status: result.status,
      durationMs: Math.round(result.duration ?? 0),
      at: located(failed?.location),
      page: test.annotations?.find(({ type }) => type === PAGE_ANNOTATION)?.description,
      reason: reasonOf(result.status, (failed ?? result.errors?.[0])?.message),
    })
  }

  onError(error: ReportedError): void {
    this.send({ kind: "error", at: located(error.location) })
  }

  onStdOut(chunk: string | Buffer, test?: ReportedTest): void {
    for (const line of String(chunk).split("\n")) {
      for (const { name, pattern } of BUDGETS) {
        const values = pattern.exec(line)?.slice(1).map(Number)
        if (values) this.send({ kind: "budget", name, values, ...identity(test) })
      }
    }
  }

  onEnd(result: { status?: string }): void {
    this.send({ kind: "end", status: result.status })
  }

  private send(record: object): void {
    this.write(`\n${JSON.stringify(record)}\n`)
  }
}

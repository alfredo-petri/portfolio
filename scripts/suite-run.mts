// Runs the test projects, here and in the CI. Usage and rules: aicontext/testes.md.
import { type ChildProcess, spawn } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { constants as osConstants, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import { failureOf, MeasurementError } from "../apps/web/measure/failures.ts"
import {
  ADOPTION_REFERENCE,
  type RecoveryDispatch,
  assertMainPushApproval,
  assertMainTip,
  isBootstrapBase,
  readBaseExceptions,
  readBaseInventory,
  reconfirmApproval,
  recoveryDispatch,
  repositoryOf,
  resolveBaseRef,
  testedCommit,
  type BaseRef,
} from "./suite-baseline.mts"
import { type Needs, readProducer, verifyMeasurements } from "./measurement.mts"
import { affectedTests, changedFiles, verifyPushCheckout } from "./suite-changes.mts"
import { leaveLinksUnread, pathKind } from "./suite-files.mts"
import { closeReports, dropReport, keepReport, withoutPageTexts } from "./suite-names.mts"
import { type Close, closedText, closeOutput, readClose } from "./suite-output.mts"
import { playwrightStart } from "./suite-playwright-privacy.mts"
import {
  classify,
  divide,
  type Durations,
  DURATIONS_FILE,
  type Exceptions,
  EXCEPTIONS_FILE,
  type Job,
  planJobs,
  type Project,
  PROJECTS,
  POSTGRES_IMAGE,
  readDurations,
  readExceptions,
  readSources,
  ROOT,
  RUNBOOK_FILE,
  slug,
  type Unit,
} from "./suite-projects.mts"
import {
  inProductCi,
  PUSH_FILES,
  pushFailureText,
  pushSelection,
  pushTree,
  reportUnits,
} from "./suite-push.mts"
import {
  compileInventory,
  exactInventoryProblems,
  filesWithoutCases,
  type Inventory,
  type InventoryProblem,
  inventoryProblems,
  type JobReport,
  localCommand,
  parseNode,
  parsePlaywright,
  parseVitest,
  planProblems,
  playwrightPlace,
  renderReport,
  unitContext,
  unitProblems,
  type UnitReport,
} from "./suite-report.mts"
import { certifiedRevert } from "./suite-revert.mts"

const USAGE = `Usage: node scripts/suite-run.mts <command>
  run [--part <part>] [<project or path>...]  Without arguments, every project without Docker.
  run --report <project>...                   Whole projects, with the report of the CI.
  changed [--base <ref>] [--quick]            Tests that the difference from main may affect.
  push                                        Pre-push: types and tests affected by the refs on stdin.
  list                                        Projects, parts and files.
  plan                                        Checks the division and prints the CI matrices.
  job <name>                                  One job of the CI, with its report.
  verify <directory> <measurements>           All the reports of the CI against the plan, and the
                                              measurements of the images against theirs.
  durations <directory>                       Updates ${DURATIONS_FILE} from the reports.`

const REPORTS = "test-reports"
const INVENTORY = "test-inventory"
// The jobs of the images need steps of their own in the workflow, so they stay out of the matrices.
const OWN_JOBS: ReadonlySet<string> = new Set(["images", "test-image"])
// Every job of the workflow, besides the one that decides. The list does not come from `needs`: one
// that was taken out of it would disappear without a failure.
export const REQUIRED_JOBS = ["plan", "static", "test", "db", "images", "test-image"] as const
const PUSH_CONFIG = "scripts/suite-push-vitest.config.mts"

const lightProjects = (): Project[] =>
  PROJECTS.filter(({ name, needs }) => !needs.docker && name !== "runbook")

let current: ChildProcess | undefined
let interruptedSignal: NodeJS.Signals | undefined
const interruptWaiters: (() => void)[] = []

class RunnerInterrupted extends Error {
  signal: NodeJS.Signals
  constructor(signal: NodeJS.Signals) {
    super(`suite runner interrupted by ${signal} after waiting for the current process to finish`)
    this.signal = signal
  }
}

const throwIfInterrupted = (): void => {
  if (interruptedSignal !== undefined) throw new RunnerInterrupted(interruptedSignal)
}

const waitOrInterrupt = (milliseconds: number): Promise<void> =>
  new Promise((resolveWait) => {
    if (interruptedSignal !== undefined) {
      resolveWait()
      return
    }
    const timer = setTimeout(() => {
      const index = interruptWaiters.indexOf(wake)
      if (index >= 0) interruptWaiters.splice(index, 1)
      resolveWait()
    }, milliseconds)
    const wake = (): void => {
      clearTimeout(timer)
      resolveWait()
    }
    interruptWaiters.push(wake)
  })

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  // The runner forward the signal to its current process, waits for it to close and then exits
  // with failure before starting another unit or filtered file.
  process.on(signal, () => {
    if (interruptedSignal === undefined) interruptedSignal = signal
    if (current) {
      try {
        current.kill(signal)
      } catch {
        // The child closed between the lookup and kill; the awaited close event still decides.
      }
    }
    for (const wake of interruptWaiters.splice(0)) wake()
  })
}

// With `close`, what the process says goes on line by line, without the texts of the pages.
const execute = (args: readonly string[], env: Record<string, string | undefined>, close?: Close) =>
  new Promise<number>((done, reject) => {
    throwIfInterrupted()
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: Object.fromEntries(
        Object.entries({ ...process.env, ...env }).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string"
        )
      ),
      stdio: close ? ["inherit", "pipe", "pipe"] : "inherit",
    })
    current = child
    const said = close ? closeOutput(child, close) : Promise.resolve()
    // It is told when the process ends, and not before.
    said.catch(() => {})
    child.once("error", reject)
    child.once("close", (code) => {
      current = undefined
      said.then(() => done(code ?? 1), reject)
    })
  })

const runnerOf = (unit: Unit): Project => {
  const project = PROJECTS.find(({ name }) => name === unit.project)
  if (!project) throw new Error(`unknown project ${unit.project}`)
  return project
}

// Only the download of a pinned image is retried; the tests are never retried.
const pulled = new Set<string>()
export const pullPinned = async (image: string): Promise<void> => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT?.trim() ?? ""
  if (context.length === 0) {
    throw new Error(
      "PORTFOLIO_DOCKER_CONTEXT must be set to a non-empty Docker context before pulling pinned images"
    )
  }
  if (pulled.has(image)) return
  const env = { ...process.env }
  delete env.DOCKER_HOST
  delete env.DOCKER_CONTEXT
  const docker = (args: string[]) =>
    new Promise<{ status: number | null; stderr: string }>((done, reject) => {
      throwIfInterrupted()
      const child = spawn("docker", ["--context", context, ...args], {
        cwd: ROOT,
        env,
        stdio: ["ignore", "ignore", "pipe"],
      })
      current = child
      let stderr = ""
      let settled = false
      const finish = (): void => {
        clearTimeout(timer)
        if (current === child) current = undefined
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), 300_000)
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      child.once("error", (error) => {
        if (settled) return
        settled = true
        finish()
        reject(error)
      })
      child.once("close", (status) => {
        if (settled) return
        settled = true
        finish()
        done({ status, stderr })
      })
    })
  throwIfInterrupted()
  const present = await docker(["image", "inspect", image])
  throwIfInterrupted()
  if (present.status !== 0) {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      throwIfInterrupted()
      const result = await docker(["pull", image])
      throwIfInterrupted()
      if (result.status === 0) break
      if (attempt === 4) {
        throw new Error(`docker pull ${image} failed after ${attempt} attempts:
${result.stderr}`)
      }
      await waitOrInterrupt(attempt * 5000)
      throwIfInterrupted()
    }
  }
  pulled.add(image)
}

// The environment of a unit: its own variables, no inherited runner-control variables and no Docker
// or database that the project does not declare. Undefined entries are removed before spawning.
export const childEnv = (
  project: Project,
  unit: Unit,
  ambient: NodeJS.ProcessEnv = process.env
): Record<string, string | undefined> => ({
  ...unit.env,
  ASTRO_TELEMETRY_DISABLED:
    unit.env.ASTRO_TELEMETRY_DISABLED ?? ambient.ASTRO_TELEMETRY_DISABLED ?? "1",
  PORTFOLIO_MACHINE: unit.env.PORTFOLIO_MACHINE,
  PORTFOLIO_NGINX_IMAGE: unit.env.PORTFOLIO_NGINX_IMAGE,
  PORTFOLIO_RUNBOOK_MUTANTS: unit.env.PORTFOLIO_RUNBOOK_MUTANTS,
  PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: unit.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX,
  PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: unit.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL,
  [PUSH_FILES]: unit.env[PUSH_FILES],
  ...(project.needs.docker
    ? {}
    : {
        PORTFOLIO_DOCKER_CONTEXT: undefined,
        DOCKER_HOST: "unix:///nonexistent/docker.sock",
        DOCKER_CONTEXT: undefined,
      }),
  ...(project.needs.postgres ? {} : { TEST_DATABASE_URL: undefined }),
})

const evidenceLines = (path: string): unknown[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => {
          try {
            return JSON.parse(line) as unknown
          } catch {
            return line
          }
        })
    : []

const evidenceJson = (path: string): unknown => {
  if (!existsSync(path)) return undefined
  const text = readFileSync(path, "utf8")
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

const runUnit = async (unit: Unit, close?: Close): Promise<UnitReport> => {
  throwIfInterrupted()
  const project = runnerOf(unit)
  const context = unitContext(project, unit)
  if (project.needs.postgresImage) await pullPinned(POSTGRES_IMAGE)
  throwIfInterrupted()
  const directory = mkdtempSync(join(tmpdir(), "portfolio-suite-"))
  const output = join(directory, "results")
  // The reporter of Vitest for GitHub writes in it by itself, with names of tests.
  const summary = join(directory, "summary")
  const env = {
    ...childEnv(project, unit),
    ...(close && process.env.GITHUB_STEP_SUMMARY ? { GITHUB_STEP_SUMMARY: summary } : {}),
  }
  const startedAt = Date.now()
  console.log(`\n${unit.project} ${unit.part}: ${unit.files.length} files`)
  try {
    let exitCode = 0
    const outputs: string[] = []
    if (project.runner === "vitest") {
      const protectedUnit = unit.env[PUSH_FILES] !== undefined
      if (protectedUnit && pathKind(ROOT, PUSH_CONFIG) !== "file") {
        throw new Error(`${PUSH_CONFIG} is missing or is not a regular file without links`)
      }
      const config = protectedUnit ? resolve(ROOT, PUSH_CONFIG) : "vitest.config.mts"
      const reporters = [
        "default",
        "json",
        ...(process.env.GITHUB_ACTIONS ? ["github-actions"] : []),
        "./scripts/suite-vitest-reporter.mts",
      ]
      exitCode = await execute(
        [
          ...["apps/api/node_modules/vitest/vitest.mjs", "run", "--config", config],
          ...["--project", project.name, `--outputFile.json=${output}`],
          ...reporters.map((name) => `--reporter=${name}`),
          ...unit.files,
        ],
        {
          ...env,
          PORTFOLIO_SUITE_VITEST_SETUP_EVIDENCE: join(directory, "vitest-setup.jsonl"),
          PORTFOLIO_SUITE_VITEST_REPORTER_EVIDENCE: join(directory, "vitest-reporter.jsonl"),
          PORTFOLIO_SUITE_VITEST_CASE_EVIDENCE: join(directory, "vitest-cases.jsonl"),
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
        },
        close
      )
    } else if (project.runner === "node") {
      const destination = `${output}-${outputs.length}`
      exitCode = await execute(
        [
          ...["--test", `--test-concurrency=${project.concurrency ?? 1}`],
          ...["--test-reporter=spec", "--test-reporter-destination=stdout"],
          ...["--test-reporter=./scripts/suite-reporter.mts"],
          ...[`--test-reporter-destination=${destination}`, ...unit.files],
        ],
        env,
        close
      )
      throwIfInterrupted()
      outputs.push(existsSync(destination) ? readFileSync(destination, "utf8") : "")
    } else {
      if (!project.playwright) throw new Error(`${project.name} does not say what starts it`)
      exitCode = await execute(playwrightStart(project.playwright.entry, directory), env)
    }
    if (close && existsSync(summary)) {
      summarize(closedText(readFileSync(summary, "utf8"), close))
    }
    throwIfInterrupted()
    const read = () => (existsSync(output) ? readFileSync(output, "utf8") : undefined)
    const documents = readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({
        mode: name.slice(0, -".json".length),
        json: readFileSync(join(directory, name), "utf8"),
      }))
    const text = project.runner === "node" ? outputs.join("") : read()
    let evidence: UnitReport["evidence"] | undefined
    let files: UnitReport["files"]
    if (project.runner === "playwright") {
      const evidenceModes = readdirSync(directory)
        .filter((name) => name.endsWith(".evidence"))
        .map((name) => name.slice(0, -".evidence".length))
      const modes = [...new Set([...documents.map(({ mode }) => mode), ...evidenceModes])].sort()
      const playwrightEvidence = modes.map((mode) => ({
        mode,
        evidence: evidenceJson(join(directory, `${mode}.evidence`)),
      }))
      evidence = { playwright: { documents: playwrightEvidence } }
      const { directory: specs = "", modes: declared } = project.playwright ?? {}
      files = parsePlaywright(documents, specs, context, playwrightEvidence, declared)
    } else if (project.runner === "vitest") {
      const vitestEvidence = {
        setup: evidenceLines(join(directory, "vitest-setup.jsonl")),
        reporter: evidenceLines(join(directory, "vitest-reporter.jsonl")),
        cases: evidenceLines(join(directory, "vitest-cases.jsonl")),
      }
      evidence = { vitest: vitestEvidence }
      files =
        text === undefined
          ? []
          : withoutPageTexts(ROOT, () => parseVitest(text, context, vitestEvidence))
    } else {
      files = text === undefined ? [] : parseNode(text, context)
    }
    const { project: name, part } = unit
    return {
      project: name,
      part,
      exitCode,
      durationMs: Date.now() - startedAt,
      context,
      files,
      ...(evidence === undefined ? {} : { evidence }),
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// Every unit runs, even after a failure, so that one round shows all of them.
const runUnits = async (units: readonly Unit[], close?: Close): Promise<UnitReport[]> => {
  const reports: UnitReport[] = []
  throwIfInterrupted()
  for (const unit of units) {
    throwIfInterrupted()
    const report = await runUnit(unit, close)
    throwIfInterrupted()
    reports.push(report)
  }
  return reports
}

const summarize = (text: string): void => {
  const path = process.env.GITHUB_STEP_SUMMARY
  if (path) appendFileSync(path, `${text}\n`)
}

const annotate = (problems: readonly string[]): void => {
  for (const problem of problems) {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${problem}` : problem)
  }
}

export const errorText = (error: unknown): string => {
  const text = (error instanceof Error ? error.message : String(error)).replaceAll(
    // The parser quotes what it reads, as an inventory with the titles of Playwright.
    /(?:Unexpected token|")[^]* is not valid JSON/g,
    "invalid JSON"
  )
  return text.trim().length > 0 ? text : "unknown error"
}

// The runbook mutation sweep is reserved to the Product CI jobs. Locally only the directed
// one-process sample is available; neither --report nor the CI job runner may start all slices.
export const assertRunbookSweepAllowed = (
  units: readonly Unit[],
  env: NodeJS.ProcessEnv = process.env
): void => {
  if (inProductCi(env)) return
  if (units.some(({ project }) => project === "runbook")) {
    throw new Error(
      "the runbook mutation sweep runs only in GitHub Actions Product CI; locally use pnpm test runbook or pnpm test <file> for one directed sample process"
    )
  }
}

const reportPath = (name: string): string => join(REPORTS, `${slug(name)}.json`)

const runReport = async (name: string, units: readonly Unit[]): Promise<boolean> => {
  assertRunbookSweepAllowed(units)
  const own = reportUnits(units)
  const ran = new Set(own.flatMap(({ files }) => files))
  for (const file of units.flatMap(({ files }) => files)) {
    if (!ran.has(file)) console.log(`${file} is not in this report: only the Product CI runs it`)
  }
  dropReport(ROOT, reportPath(name))
  return report(name, own, await runUnits(own, readClose(ROOT)))
}

const runProjects = async (jobs: readonly Job[], names: readonly string[]): Promise<boolean> => {
  const units = jobs.flatMap((job) => job.units).filter(({ project }) => names.includes(project))
  if (units.length === 0) throw new Error(`unknown projects: ${names.join(", ")}`)
  return runReport(names.join(" "), units)
}

const runJob = async (jobs: readonly Job[], name: string): Promise<boolean> => {
  const job = jobs.find((item) => item.name === name)
  if (!job) throw new Error(`unknown job ${name}: ${jobs.map((item) => item.name).join(", ")}`)
  return runReport(name, job.units)
}

const report = (name: string, planned: readonly Unit[], units: UnitReport[]): boolean => {
  const exceptions = readExceptions()
  const declarations = exceptions.skips
  const problems = planned.flatMap((unit, index) => {
    const own = units[index]
    const project = runnerOf(unit)
    return own ? unitProblems(unit, own, declarations, project, unitContext(project, unit)) : []
  })
  const document: JobReport = { job: name, units }
  // The problems and the summary have the names too, so none of them is said when the report is refused.
  const kept = keepReport(
    ROOT,
    reportPath(name),
    document,
    planned.flatMap(({ files }) => files)
  )
  if (!kept.report) {
    annotate(kept.problems)
    return false
  }
  summarize(renderReport([kept.report], problems))
  annotate(problems)
  return problems.length === 0
}

const runLocal = async (units: readonly Unit[], quick = false): Promise<boolean> => {
  const reports = await runUnits(units)
  const failed = reports.flatMap((unit) =>
    unit.files
      .filter((file) => file.failures.length > 0)
      .map(({ file }) => ({ file, command: localCommand(unit, file) }))
  )
  const empty = units.flatMap((unit, index) => {
    const own = reports[index]
    if (!own) return []
    return filesWithoutCases(unit, own).map((file) => ({ file, command: localCommand(own, file) }))
  })
  if (failed.length + empty.length > 0) {
    const names = (items: typeof failed): string[] => items.map(({ file }) => file)
    const repeat = [
      ...failed.map(({ file, command }) => `${file}: ${command}`),
      ...empty.map(({ file, command }) => `${file} ran no test: ${command}`),
    ]
    console.error(
      quick
        ? pushFailureText(names(failed), names(empty))
        : `\nRepeat only what failed:\n${repeat.join("\n")}`
    )
  }
  return empty.length === 0 && reports.every(({ exitCode }) => exitCode === 0)
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const normalizeSelector = (raw: string): string => raw.replace(/^\.\//, "").replace(/\/+$/, "")

// Local selection is deliberately separate from the CI plan. The runbook mutation sweep is never
// implicit (neither an empty selection, changed/quick nor a broad directory), and an explicit local
// runbook selection runs only one ordinary sample process without the full-sweep environment.
export const selectUnits = (
  targets: readonly string[],
  part: string | undefined,
  durations: Durations,
  projects: readonly Project[] = PROJECTS,
  files: ReadonlyMap<string, string[]> = classify(readSources(), projects)
): Unit[] => {
  const names = new Set(projects.map(({ name }) => name))
  const named = new Set(targets.filter((target) => names.has(target)))
  const selectors = targets.filter((target) => !names.has(target)).map(normalizeSelector)
  const ownOf = (project: Project): string[] => files.get(project.name) ?? []
  const selected = new Map<string, Set<string>>()
  const choose = (projectName: string, own: readonly string[]): void => {
    const set = selected.get(projectName) ?? new Set<string>()
    for (const file of own) set.add(file)
    selected.set(projectName, set)
  }
  const isExactRunbook = (raw: string): boolean => raw === RUNBOOK_FILE
  const runbookExplicit = named.has("runbook") || selectors.some(isExactRunbook)

  if (selectors.length === 0) {
    if (targets.length === 0) {
      for (const project of projects) {
        if (!project.needs.docker && project.name !== "runbook")
          choose(project.name, ownOf(project))
      }
    } else {
      for (const project of projects) {
        if (!named.has(project.name)) continue
        if (project.name === "runbook") {
          if (ownOf(project).length === 0) continue
          choose(
            project.name,
            [RUNBOOK_FILE].filter((file) => ownOf(project).includes(file))
          )
        } else {
          choose(project.name, ownOf(project))
        }
      }
    }
  } else {
    for (const raw of selectors) {
      if (raw.length === 0) throw new Error("empty test selection")
      const candidates = projects
        .filter((project) =>
          named.size > 0
            ? named.has(project.name)
            : project.name !== "runbook" || isExactRunbook(raw)
        )
        .flatMap((project) => ownOf(project).map((file) => ({ project, file })))
      const exact = candidates.filter(({ file }) => file === raw)
      let matched = exact
      if (matched.length === 0) {
        const directoryPath = resolve(ROOT, raw)
        if (isDirectory(directoryPath)) {
          matched = candidates.filter(({ file }) => file.startsWith(`${raw}/`))
        } else {
          matched = candidates.filter(({ file }) => file.includes(raw))
        }
      }
      if (matched.length === 0) {
        if (named.size > 0) throw new Error(`no file of ${[...named].join(", ")} matches "${raw}"`)
        throw new Error(`no test matches ${raw}`)
      }
      if (matched.length > 1 && !isDirectory(resolve(ROOT, raw))) {
        const where = named.size > 0 ? [...named].join(", ") : "the workspace"
        throw new Error(
          `selection "${raw}" is ambiguous in ${where} and would run several files without a directory path:\n${matched.map(({ file }) => `  ${file}`).join("\n")}`
        )
      }
      for (const { project, file } of matched) choose(project.name, [file])
    }
  }

  const units: Unit[] = []
  for (const project of projects) {
    const own = ownOf(project)
    const picked = [...(selected.get(project.name) ?? [])]
    if (picked.length === 0) continue
    if (project.name === "runbook") {
      if (!runbookExplicit) continue
      const file = picked.includes(RUNBOOK_FILE) ? RUNBOOK_FILE : picked[0]
      if (file !== undefined) {
        units.push({ project: project.name, part: "local", files: [file], env: {} })
      }
      continue
    }
    if (project.runner === "playwright" && selectors.length > 0) {
      throw new Error(
        "Playwright e2e runs the whole release suite; a partial file selection would run every spec and mode. Use pnpm test:e2e (whole) or select another project."
      )
    }
    if (project.division.kind === "shards" && part === undefined) {
      units.push({ project: project.name, part: "local", files: picked, env: {} })
      continue
    }
    const divided = divide(project, own, durations)
      .filter((unit) => part === undefined || unit.part === part)
      .map((unit) => ({ ...unit, files: unit.files.filter((file) => picked.includes(file)) }))
      .filter((unit) => unit.files.length > 0)
    if (part !== undefined && divided.length === 0) {
      throw new Error(`no part ${part} in ${project.name}`)
    }
    units.push(...divided)
  }
  if (units.length === 0) throw new Error("no test to run")
  return units
}

const readStdin = (): string => readFileSync(0, "utf8")

const runChangedFiles = async (changed: readonly string[], quick: boolean): Promise<boolean> => {
  if (quick) {
    leaveLinksUnread()
    for (const file of [DURATIONS_FILE, EXCEPTIONS_FILE]) {
      if (pathKind(ROOT, file) !== "file") throw new Error(`${file} is a link or is missing`)
    }
  }
  const files = classify(readSources())
  const durations = readDurations()
  const affected = affectedTests(changed, [...files.values()].flat())
  const candidates = lightProjects().filter(({ name }) => !quick || name !== "infra")
  const ofProject = (name: string) =>
    (files.get(name) ?? []).filter((file) => affected.includes(file))
  const ordered = candidates.flatMap(({ name }) => ofProject(name))
  const projectOf = (file: string) => [...files].find(([, own]) => own.includes(file))?.[0]
  const quickChoice = quick
    ? pushSelection(ordered, durations, pushTree(ROOT, projectOf))
    : { chosen: ordered, left: [] as { file: string; reason: string }[] }
  const chosen = new Set(quickChoice.chosen)
  const quickReasons = new Map(quickChoice.left.map(({ file, reason }) => [file, reason]))
  const candidateSet = new Set(ordered)
  const left = affected.filter((file) => !chosen.has(file))
  if (left.length > 0) {
    console.log(`Left to the CI (${left.length}):`)
    for (const file of left) {
      const reason = quick
        ? !candidateSet.has(file)
          ? "CI-only project or runbook"
          : (quickReasons.get(file) ??
            (durations[file] === undefined
              ? "no measured duration"
              : durations[file] <= 0
                ? "rounded zero duration is not a measurement"
                : "over the quick budget"))
        : "not selected"
      // What a push leaves out may need a server, a socket, a process or a signal: the CI runs it.
      const direct = quick ? "" : ` — run directly: pnpm test ${file}`
      console.log(`  ${file} (${reason})${direct}`)
    }
  }
  if (chosen.size === 0) {
    console.log("No test to run here.")
    return true
  }
  return runLocal(
    candidates.flatMap(({ name }) => {
      const own = ofProject(name).filter((file) => chosen.has(file))
      const env: Unit["env"] = quick ? { [PUSH_FILES]: JSON.stringify(own) } : {}
      return own.length > 0 ? [{ project: name, part: "local", files: own, env }] : []
    }),
    quick
  )
}

const runChanged = async (base: string, quick: boolean): Promise<boolean> =>
  runChangedFiles(changedFiles(base), quick)

const runPush = async (): Promise<boolean> => {
  const input = readStdin()
  // Git invokes the hook with empty stdin when a push has no ref updates; there is nothing to
  // check and the pushed tree already exists. Malformed non-empty lines still fail below.
  if (input.trim().length === 0) return true
  let changed: string[]
  try {
    changed = verifyPushCheckout(input).changed
  } catch (error) {
    console.error(errorText(error))
    return false
  }
  const typecheck = await new Promise<number>((done, reject) => {
    const child = spawn("pnpm", ["type-check"], { cwd: ROOT, stdio: "inherit" })
    current = child
    child.once("error", reject)
    child.once("close", (code) => {
      current = undefined
      done(code ?? 1)
    })
  })
  if (typecheck !== 0) return false
  return runChangedFiles(changed, true)
}

export const readReports = (directory: string): JobReport[] =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) => {
          try {
            return JSON.parse(readFileSync(join(directory, name), "utf8")) as JobReport
          } catch {
            // The parser quotes the text, which may have the one of a page.
            throw new Error("a report of this run cannot be read as JSON")
          }
        })
    : []

// `needs` of the final job: exactly the required ones, and anything but success, a skipped job
// included, is a failure.
export const jobProblems = (
  needs: Record<string, { result: string }>,
  required: readonly string[] = REQUIRED_JOBS
): string[] => [
  ...required
    .filter((name) => !Object.hasOwn(needs, name))
    .map((name) => `the job ${name} is not among the ones that the final job needs`),
  ...Object.keys(needs)
    .filter((name) => !required.includes(name))
    .map((name) => `the job ${name} is not a known one`),
  ...Object.entries(needs)
    .filter(([, { result }]) => result !== "success")
    .map(([name, { result }]) => `the job ${name} ended as ${result}`),
]

export const contextRuleFor = (context: {
  runner?: string
  environment?: [string, string][]
  variant?: string
  mode?: string
  project?: string
  slice?: string
  browser?: string
  database?: string
  vitestProject?: string
  workerEnvironment?: string
}): unknown => {
  const environment = context.environment ?? []
  return context.variant !== undefined ||
    context.mode !== undefined ||
    context.project !== undefined ||
    context.slice !== undefined ||
    context.browser !== undefined ||
    context.database !== undefined ||
    context.vitestProject !== undefined ||
    context.workerEnvironment !== undefined ||
    environment.length > 0
    ? {
        ...(context.runner !== undefined ? { runner: context.runner } : {}),
        ...(context.variant !== undefined ? { variant: context.variant } : {}),
        ...(context.mode !== undefined ? { mode: context.mode } : {}),
        ...(context.project !== undefined ? { project: context.project } : {}),
        ...(context.slice !== undefined ? { slice: context.slice } : {}),
        ...(context.browser !== undefined ? { browser: context.browser } : {}),
        ...(context.database !== undefined ? { database: context.database } : {}),
        ...(context.vitestProject !== undefined ? { vitestProject: context.vitestProject } : {}),
        ...(context.workerEnvironment !== undefined
          ? { workerEnvironment: context.workerEnvironment }
          : {}),
        ...(environment.length > 0 ? { environment } : {}),
      }
    : undefined
}

const identityLabel = (problem: InventoryProblem): string =>
  playwrightPlace(problem) ??
  `${problem.file} ${[...problem.groups, problem.title].join(" > ")}${problem.context.variant ? ` (variant ${problem.context.variant})` : ""}${problem.context.mode ? ` (mode ${problem.context.mode}, project ${problem.context.project ?? "?"})` : ""}${problem.context.slice ? ` (slice ${problem.context.slice})` : ""}`

export const inventoryProblemText = (problems: readonly InventoryProblem[]): string[] =>
  problems.map((problem) => {
    const label = identityLabel(problem)
    const place = playwrightPlace(problem)
    if (problem.kind === "expired-removal") {
      return `removal declaration for ${label} is already in the base; an old authorization cannot be reused for a new removal`
    }
    if (problem.kind === "unused-removal") {
      return `removal declaration for ${label} matches no removed test in this change; remove it`
    }
    if (problem.kind === "ambiguous-removal") {
      return `removal declaration for ${label} cannot target homonyms while ${problem.count} occurrence(s) still remain; remove all declared occurrences or keep the test`
    }
    if (problem.kind === "new-skip") {
      if (place !== undefined) {
        return `${place} has ${problem.count} test(s) skipped/todo without being skipped at the base; a new skip or todo does not count as executed`
      }
      return `${problem.file} skipped/todo "${[...problem.groups, problem.title].join(" > ")}" without being skipped at the base; a new skip or todo does not count as executed`
    }
    if (place !== undefined) return `${place} no longer runs ${problem.count} test(s)`
    return `${problem.file} no longer runs "${[...problem.groups, problem.title].join(" > ")}" (${problem.count} occurrence(s), ${problem.context.runner})`
  })

export const removedEntriesText = (problems: readonly InventoryProblem[]): string => {
  const removed = problems.filter(({ kind }) => kind === "removed" || kind === "ambiguous-removal")
  const entries = removed
    .filter((problem) => playwrightPlace(problem) === undefined)
    .map((problem) => {
      const context = contextRuleFor(problem.context)
      return JSON.stringify({
        file: problem.file,
        groups: problem.groups,
        title: problem.title,
        ...(context === undefined ? {} : { context }),
        reason: "",
      })
    })
  if (removed.length === 0) return ""
  const declare = ` If they were removed on purpose, declare them with a reason in "removals" of ${EXCEPTIONS_FILE}`
  // The identities of Playwright are read where they are kept, and never printed.
  const kept =
    entries.length < removed.length
      ? "; copy the identities of the Playwright tests from the inventory of the base"
      : ""
  return `${declare}${kept}${entries.length > 0 ? `: ${entries.join(", ")}` : ""}`
}

const printPlan = (jobs: readonly Job[]): void => {
  const matrix = (postgres: boolean): string =>
    JSON.stringify(
      jobs
        .filter((job) => !OWN_JOBS.has(job.name) && job.postgres === postgres)
        .map(({ name, install, timeout }) => ({ name, slug: slug(name), install, timeout }))
    )
  console.log(`tests=${matrix(false)}\ndb=${matrix(true)}`)
}

const main = async (args: string[]): Promise<boolean> => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      part: { type: "string" },
      base: { type: "string", default: "origin/main" },
      quick: { type: "boolean", default: false },
      report: { type: "boolean", default: false },
    },
  })
  const [command, ...targets] = positionals
  const [target = ""] = targets
  const plan = () => planJobs(readSources(), readDurations())
  switch (command) {
    case "run":
      if (values.report) return runProjects(plan(), targets)
      return runLocal(selectUnits(targets, values.part, readDurations()))
    case "changed":
      return runChanged(values.base, values.quick)
    case "push":
      return runPush()
    case "list":
      for (const { name, units } of plan()) {
        for (const unit of units) {
          const files = unit.files.map((file) => `  ${file}`)
          console.log(`${unit.project} ${unit.part} (job ${name})\n${files.join("\n")}`)
        }
      }
      return true
    case "plan":
      printPlan(plan())
      return true
    case "job":
      return runJob(plan(), target)
    case "verify": {
      const planned = plan().flatMap(({ units }) => units.flatMap(({ files }) => files))
      // A refused report is not shown nor counted, and the jobs and the measurements still say what is wrong.
      const { problems: refused, reports } = closeReports(
        ROOT,
        readReports(resolve(target)),
        planned
      )
      const isRefused = refused.length > 0
      const needs = JSON.parse(process.env.NEEDS ?? "{}") as Needs
      if (Object.keys(needs).length === 0) throw new Error("NEEDS has no job")
      const exceptions = readExceptions()
      const problems: string[] = [
        ...refused,
        ...jobProblems(needs),
        ...(isRefused ? [] : planProblems(plan(), reports, exceptions)),
      ]
      let measured = ""
      try {
        const [, directory] = targets
        if (!directory) throw new MeasurementError("verify needs the directory of the measurements")
        const { problems: own, report } = verifyMeasurements({
          directory: resolve(directory),
          needs,
          current: readProducer(),
        })
        problems.push(...own)
        measured = report
      } catch (error) {
        problems.push(`the measurements cannot be verified: ${failureOf(error)}`)
      }
      const dispatch = process.env.GITHUB_EVENT_NAME === "workflow_dispatch"
      let baseRef: BaseRef | undefined
      let recovery: RecoveryDispatch | undefined
      let repository: string | undefined
      let baseInventory: Inventory | undefined
      let baseExceptions: Exceptions | undefined
      let baseFailure: string | undefined
      let revertInventory: Inventory | undefined
      // What authorizes the result is read again right before it is published.
      let confirm: (() => void) | undefined
      if (dispatch) {
        try {
          const found = recoveryDispatch()
          if (found === undefined) throw new Error("workflow_dispatch did not request recovery")
          const approval = assertMainPushApproval(found.repository, found.sha)
          confirm = () => {
            reconfirmApproval(found.repository, approval)
            assertMainTip(found.repository, found.sha)
          }
          recovery = found
          repository = found.repository
          console.log(
            `Manual recovery: validating the complete tree of exact main SHA ${found.sha} for the inventory artifact.`
          )
        } catch (error) {
          baseFailure = errorText(error)
          problems.push(`the manual recovery request is invalid: ${baseFailure}`)
          repository = repositoryOf()
        }
      } else {
        baseRef = resolveBaseRef()
        repository = baseRef.repository
        if (isBootstrapBase(baseRef.baseSha)) {
          console.log(
            `Adoption transition reference: base ${baseRef.baseSha} predates the suite gate and has no own inventory; validating the fixed r5 Product CI reference run ${ADOPTION_REFERENCE.runId}, artifact ${ADOPTION_REFERENCE.artifactId}, head ${ADOPTION_REFERENCE.headSha}, tree ${ADOPTION_REFERENCE.tree} of ${ADOPTION_REFERENCE.repository} (independently checked against job logs ${ADOPTION_REFERENCE.logsId}); this is not an inventory of ${baseRef.baseSha}.`
          )
        }
        try {
          const base = readBaseInventory(baseRef)
          const { approval } = base
          baseInventory = base.inventory
          const { repository: owner } = baseRef
          if (approval) confirm = () => reconfirmApproval(owner, approval)
          baseExceptions = isBootstrapBase(baseRef.baseSha)
            ? undefined
            : readBaseExceptions(baseRef.baseSha)
        } catch (error) {
          baseFailure = errorText(error)
        }
        if (baseInventory === undefined && !isBootstrapBase(baseRef.baseSha)) {
          try {
            const { revert, failure, pull, inventory, ...last } = certifiedRevert(baseRef)
            revertInventory = inventory
            confirm = last.confirm
            baseFailure = undefined
            console.log(
              `Exact revert: ${revert.failed}, the squash of pull request ${pull}, failed in attempts ${failure.attempts.join(" and ")} of run ${failure.runId} (${failure.failures.join(", ")}); ${revert.head.commit} restores the tree of its certified parent ${revert.certified.baseSha} plus ${revert.note} and must match that inventory exactly.`
            )
          } catch (error) {
            problems.push(`the exact revert exception does not apply: ${errorText(error)}`)
          }
        }
      }
      if (baseFailure !== undefined) {
        problems.push(`the base inventory is required and invalid: ${baseFailure}`)
      }
      let head: { commit: string; tree: string } | undefined
      try {
        head = testedCommit()
      } catch (error) {
        problems.push(`the tested head cannot be certified for an inventory: ${errorText(error)}`)
      }
      let inventory: Inventory | undefined
      if (!isRefused && head !== undefined && repository !== undefined) {
        try {
          inventory = compileInventory(reports, {
            repository,
            commit: head.commit,
            tree: head.tree,
          })
        } catch (error) {
          problems.push(`the reports of this run are not a valid inventory: ${errorText(error)}`)
        }
      }
      if (baseInventory && inventory) {
        const adoption = baseRef !== undefined && isBootstrapBase(baseRef.baseSha)
        const compared = inventoryProblems(
          baseInventory,
          inventory,
          adoption ? { removals: [] } : exceptions,
          adoption ? [] : (baseExceptions?.removals ?? [])
        )
        problems.push(...inventoryProblemText(compared))
        if (compared.some(({ kind }) => kind === "removed" || kind === "ambiguous-removal")) {
          problems.push(
            adoption
              ? `No removal is authorized on the adoption base ${baseRef?.baseSha}; the validated r5 transition reference is compared structurally without accepting removal declarations.`
              : removedEntriesText(compared)
          )
        }
      }
      if (revertInventory && inventory) {
        problems.push(...exactInventoryProblems(revertInventory, inventory))
      }
      const canPublish =
        baseFailure === undefined &&
        problems.length === 0 &&
        inventory !== undefined &&
        head !== undefined &&
        (dispatch
          ? recovery !== undefined && head.commit === recovery.sha && head.tree === recovery.tree
          : true)
      if (canPublish) {
        try {
          confirm?.()
        } catch (error) {
          problems.push(`the result is not confirmed before publishing: ${errorText(error)}`)
        }
      }
      if (canPublish && inventory && problems.length === 0) {
        mkdirSync(join(ROOT, INVENTORY), { recursive: true })
        writeFileSync(join(ROOT, INVENTORY, "inventory.json"), `${JSON.stringify(inventory)}\n`)
      }
      const text = [renderReport(reports, problems, plan()), measured].filter(Boolean).join("\n\n")
      console.log(text)
      summarize(text)
      annotate(problems)
      return problems.length === 0
    }
    case "durations": {
      const measured = new Map<string, number[]>()
      for (const unit of readReports(resolve(target)).flatMap(({ units }) => units)) {
        for (const { file, durationMs } of unit.files) {
          measured.set(file, [...(measured.get(file) ?? []), durationMs / 1000])
        }
      }
      const known = readDurations()
      const files = classify(readSources())
      const keys = PROJECTS.flatMap((project) => files.get(project.name) ?? []).sort()
      const next = keys.flatMap((key) => {
        const values = measured.get(key)
        const value = values ? Math.max(...values) : known[key]
        return value === undefined ? [] : [[key, Math.round(value * 10) / 10] as const]
      })
      writeFileSync(
        join(ROOT, DURATIONS_FILE),
        `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`
      )
      return true
    }
    default:
      throw new Error(USAGE)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = (await main(process.argv.slice(2))) ? 0 : 1
    throwIfInterrupted()
  } catch (error) {
    if (error instanceof RunnerInterrupted) {
      console.error(error.message)
      process.exitCode = 128 + (osConstants.signals[error.signal] ?? 0)
    } else {
      console.error(errorText(error))
      process.exitCode = 2
    }
  }
}

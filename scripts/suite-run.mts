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
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import { readBaseInventory, testsItsOwnCommit } from "./suite-baseline.mts"
import { affectedTests, changedFiles } from "./suite-changes.mts"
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
  readDurations,
  readExceptions,
  readSources,
  ROOT,
  slug,
  type Unit,
} from "./suite-projects.mts"
import {
  declaredSkips,
  type Inventory,
  type JobReport,
  localCommand,
  parseNode,
  parsePlaywright,
  parseVitest,
  planProblems,
  removedTests,
  renderReport,
  takeInventory,
  unitProblems,
  type UnitReport,
} from "./suite-report.mts"

const USAGE = `Usage: node scripts/suite-run.mts <command>
  run [--part <part>] [<project or path>...]  Without arguments, every project without Docker.
  run --report <project>...                   Whole projects, with the report of the CI.
  changed [--base <ref>] [--quick]            Tests that the difference from main may affect.
  list                                        Projects, parts and files.
  plan                                        Checks the division and prints the CI matrices.
  job <name>                                  One job of the CI, with its report.
  verify <directory>                          All the reports of the CI against the plan.
  durations <directory>                       Updates ${DURATIONS_FILE} from the reports.`

const REPORTS = "test-reports"
const INVENTORY = "test-inventory"
// The images need steps of their own in the workflow, so they stay out of the matrices.
const IMAGES_JOB = "images"
// Before a push: only what is fast, by the durations measured in the CI.
const QUICK_LIMIT_SECONDS = 10
const UNKNOWN_SECONDS = 2

const lightProjects = (): Project[] => PROJECTS.filter(({ needs }) => !needs.docker)

let current: ChildProcess | undefined
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  // The runner cleans up after itself, so its end decides ours.
  process.on(signal, () => {
    if (current) current.kill(signal)
    else process.exit(1)
  })
}

const execute = (args: readonly string[], env: Record<string, string | undefined>) =>
  new Promise<number>((done, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: "inherit",
    })
    current = child
    child.once("error", reject)
    child.once("close", (code) => {
      current = undefined
      done(code ?? 1)
    })
  })

const runnerOf = (unit: Unit): Project => {
  const project = PROJECTS.find(({ name }) => name === unit.project)
  if (!project) throw new Error(`unknown project ${unit.project}`)
  return project
}

const runUnit = async (unit: Unit): Promise<UnitReport> => {
  const project = runnerOf(unit)
  const directory = mkdtempSync(join(tmpdir(), "portfolio-suite-"))
  const output = join(directory, "results")
  // A project cannot come to depend on a Docker or a database that it does not declare.
  const env = {
    ...unit.env,
    ...(project.needs.docker
      ? {}
      : { PORTFOLIO_DOCKER_CONTEXT: undefined, DOCKER_HOST: "unix:///nonexistent/docker.sock" }),
    ...(project.needs.postgres ? {} : { TEST_DATABASE_URL: undefined }),
  }
  const startedAt = Date.now()
  console.log(`\n${unit.project} ${unit.part}: ${unit.files.length} files`)
  try {
    let exitCode: number
    if (project.runner === "vitest") {
      const reporters = [
        "default",
        "json",
        ...(process.env.GITHUB_ACTIONS ? ["github-actions"] : []),
      ]
      exitCode = await execute(
        [
          ...["apps/api/node_modules/vitest/vitest.mjs", "run", "--config", "vitest.config.mts"],
          ...["--project", project.name, `--outputFile.json=${output}`],
          ...reporters.map((name) => `--reporter=${name}`),
          ...unit.files,
        ],
        {
          ...env,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=development`.trim(),
        }
      )
    } else if (project.runner === "node") {
      exitCode = await execute(
        [
          ...["--test", `--test-concurrency=${project.concurrency ?? 1}`],
          ...["--test-reporter=spec", "--test-reporter-destination=stdout"],
          ...["--test-reporter=./scripts/suite-reporter.mts"],
          ...[`--test-reporter-destination=${output}`, ...unit.files],
        ],
        env
      )
    } else {
      exitCode = await execute(["scripts/release-e2e.mts"], {
        ...env,
        PORTFOLIO_E2E_REPORT_DIR: directory,
      })
    }
    const read = () => (existsSync(output) ? readFileSync(output, "utf8") : undefined)
    const documents = readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => readFileSync(join(directory, name), "utf8"))
    const text = read()
    const files =
      project.runner === "playwright"
        ? parsePlaywright(documents, "apps/web/e2e")
        : text === undefined
          ? []
          : project.runner === "vitest"
            ? parseVitest(text)
            : parseNode(text)
    const { project: name, part } = unit
    return { project: name, part, exitCode, durationMs: Date.now() - startedAt, files }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// Every unit runs, even after a failure, so that one round shows all of them.
const runUnits = async (units: readonly Unit[]): Promise<UnitReport[]> => {
  const reports: UnitReport[] = []
  for (const unit of units) reports.push(await runUnit(unit))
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

const runProjects = async (jobs: readonly Job[], names: readonly string[]): Promise<boolean> => {
  const units = jobs.flatMap((job) => job.units).filter(({ project }) => names.includes(project))
  if (units.length === 0) throw new Error(`unknown projects: ${names.join(", ")}`)
  return report(names.join(" "), units, await runUnits(units))
}

const runJob = async (jobs: readonly Job[], name: string): Promise<boolean> => {
  const job = jobs.find((item) => item.name === name)
  if (!job) throw new Error(`unknown job ${name}: ${jobs.map((item) => item.name).join(", ")}`)
  return report(name, job.units, await runUnits(job.units))
}

const report = (name: string, planned: readonly Unit[], units: UnitReport[]): boolean => {
  const skips = declaredSkips(readExceptions())
  const problems = planned.flatMap((unit, index) => {
    const own = units[index]
    return own ? unitProblems(unit, own, skips) : []
  })
  mkdirSync(join(ROOT, REPORTS), { recursive: true })
  const document: JobReport = { job: name, units }
  writeFileSync(join(ROOT, REPORTS, `${slug(name)}.json`), `${JSON.stringify(document, null, 2)}\n`)
  summarize(renderReport([document], problems))
  annotate(problems)
  return problems.length === 0
}

const runLocal = async (units: readonly Unit[]): Promise<boolean> => {
  const reports = await runUnits(units)
  const failed = reports.flatMap((unit) =>
    unit.files
      .filter((file) => file.failed > 0)
      .map((file) => `${file.file}: ${localCommand(unit, file.file)}`)
  )
  if (failed.length > 0) console.error(`\nRepeat only what failed:\n${failed.join("\n")}`)
  return reports.every(({ exitCode }) => exitCode === 0)
}

const selectUnits = (
  targets: readonly string[],
  part: string | undefined,
  durations: Durations
): Unit[] => {
  const files = classify(readSources())
  const used = new Set<string>()
  const units = PROJECTS.flatMap((project) => {
    const own = files.get(project.name) ?? []
    const whole = targets.length === 0 ? !project.needs.docker : targets.includes(project.name)
    if (whole) used.add(project.name)
    const selected = whole
      ? own
      : own.filter((file) =>
          targets.some((target) => {
            const found = file.includes(target.replace(/^\.\//, ""))
            if (found) used.add(target)
            return found
          })
        )
    if (selected.length === 0) return []
    // A shard only matters when someone asks for it; variants and slices change what runs.
    if (project.division.kind === "shards" && part === undefined) {
      return [{ project: project.name, part: "local", files: selected, env: {} }]
    }
    return divide(project, own, durations)
      .filter((unit) => part === undefined || unit.part === part)
      .map((unit) => ({ ...unit, files: unit.files.filter((file) => selected.includes(file)) }))
      .filter((unit) => unit.files.length > 0)
  })
  const unknown = targets.filter((target) => !used.has(target))
  if (unknown.length > 0) throw new Error(`no test matches ${unknown.join(", ")}`)
  if (units.length === 0) throw new Error(`no part ${part}`)
  return units
}

const runChanged = async (base: string, quick: boolean): Promise<boolean> => {
  const files = classify(readSources())
  const durations = readDurations()
  const affected = affectedTests(changedFiles(base), [...files.values()].flat())
  const candidates = lightProjects().filter(({ name }) => !quick || name !== "infra")
  const ofProject = (name: string) =>
    (files.get(name) ?? []).filter((file) => affected.includes(file))
  let budget = quick ? QUICK_LIMIT_SECONDS : Infinity
  const seconds = (file: string): number => durations[file] ?? UNKNOWN_SECONDS
  const chosen = new Set(
    candidates
      .flatMap(({ name }) => ofProject(name))
      .sort((a, b) => seconds(a) - seconds(b))
      .filter((file) => (budget -= seconds(file)) >= 0)
  )
  const left = affected.filter((file) => !chosen.has(file))
  if (left.length > 0) {
    console.log(`Left to the CI (${left.length}):\n${left.map((file) => `  ${file}`).join("\n")}`)
  }
  if (chosen.size === 0) {
    console.log("No test to run here.")
    return true
  }
  return runLocal(
    candidates.flatMap(({ name }) => {
      const own = ofProject(name).filter((file) => chosen.has(file))
      return own.length > 0 ? [{ project: name, part: "local", files: own, env: {} }] : []
    })
  )
}

const readReports = (directory: string): JobReport[] =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as JobReport)
    : []

// `needs` of the final job: anything but success, a skipped job included, is a failure.
export const jobProblems = (needs: Record<string, { result: string }>): string[] =>
  Object.entries(needs)
    .filter(([, { result }]) => result !== "success")
    .map(([name, { result }]) => `the job ${name} ended as ${result}`)

// Compares with the last complete run of the base, so a new test is protected as soon as it is merged.
const removalProblems = (current: Inventory, exceptions: Exceptions): string[] => {
  let base: Inventory | undefined
  try {
    base = readBaseInventory()
  } catch (error) {
    return [`the tests of the base are unknown: ${error instanceof Error ? error.message : error}`]
  }
  if (base === undefined) {
    console.log("The base has no test projects yet, so there is nothing to compare.")
    return []
  }
  const removed = removedTests(base, current, exceptions)
  if (removed.length === 0) return []
  const entries = removed.map((item) => JSON.stringify({ ...item, reason: "" }))
  return [
    ...removed.map(({ file, test }) => `${file} no longer runs "${test}"`),
    `if they were removed on purpose, declare them with a reason in "removals" of ${EXCEPTIONS_FILE}: ${entries.join(", ")}`,
  ]
}

const printPlan = (jobs: readonly Job[]): void => {
  const matrix = (postgres: boolean): string =>
    JSON.stringify(
      jobs
        .filter((job) => job.name !== IMAGES_JOB && job.postgres === postgres)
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
    case "list":
      for (const { name, units } of plan()) {
        for (const { project, part, files } of units) {
          console.log(`${project} ${part} (job ${name})\n${files.map((f) => `  ${f}`).join("\n")}`)
        }
      }
      return true
    case "plan":
      printPlan(plan())
      return true
    case "job":
      return runJob(plan(), target)
    case "verify": {
      const reports = readReports(resolve(target))
      const needs = JSON.parse(process.env.NEEDS ?? "{}") as Record<string, { result: string }>
      if (Object.keys(needs).length === 0) throw new Error("NEEDS has no job")
      const exceptions = readExceptions()
      const inventory = takeInventory(reports)
      const problems = [
        ...jobProblems(needs),
        ...planProblems(plan(), reports, declaredSkips(exceptions)),
        ...removalProblems(inventory, exceptions),
      ]
      if (problems.length === 0 && testsItsOwnCommit()) {
        mkdirSync(join(ROOT, INVENTORY), { recursive: true })
        writeFileSync(join(ROOT, INVENTORY, "inventory.json"), JSON.stringify(inventory))
      }
      const text = renderReport(reports, problems)
      console.log(text)
      summarize(text)
      annotate(problems)
      return problems.length === 0
    }
    case "durations": {
      const measured = new Map<string, number[]>()
      for (const { files } of readReports(resolve(target)).flatMap(({ units }) => units)) {
        for (const { file, durationMs } of files) {
          measured.set(file, [...(measured.get(file) ?? []), durationMs / 1000])
        }
      }
      const known = readDurations()
      const entries = [...classify(readSources()).values()].flat().sort()
      const next = entries.flatMap((file) => {
        const values = measured.get(file)
        const value = values ? Math.max(...values) : known[file]
        return value === undefined ? [] : [[file, Math.round(value * 10) / 10] as const]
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
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 2
  }
}

// Runs the test projects, here and in the CI. Usage and rules: aicontext/testes.md.
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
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
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import {
  isBootstrapBase,
  readBaseExceptions,
  readBaseInventory,
  resolveBaseRef,
  testedCommit,
} from "./suite-baseline.mts"
import { affectedTests, changedFiles, changedFilesForPush } from "./suite-changes.mts"
import { git } from "./suite-files.mts"
import {
  classify,
  divide,
  type Durations,
  DURATIONS_FILE,
  type Exceptions,
  EXCEPTIONS_FILE,
  fileKeys,
  type Job,
  planJobs,
  type Project,
  PROJECTS,
  POSTGRES_IMAGE,
  readDurations,
  readExceptions,
  readSources,
  ROOT,
  slug,
  type Unit,
} from "./suite-projects.mts"
import {
  compileInventory,
  type Inventory,
  type InventoryProblem,
  inventoryProblems,
  type JobReport,
  localCommand,
  parseNode,
  parsePlaywright,
  parseVitest,
  planProblems,
  renderReport,
  unitContext,
  unitProblems,
  type UnitReport,
} from "./suite-report.mts"

const USAGE = `Usage: node scripts/suite-run.mts <command>
  run [--part <part>] [<project or path>...]  Without arguments, every project without Docker.
  run --report <project>...                   Whole projects, with the report of the CI.
  changed [--base <ref>] [--quick]            Tests that the difference from main may affect.
  push                                        Pre-push: types and tests affected by the refs on stdin.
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

// Only the download of a pinned image is retried; the tests are never retried.
const pulled = new Set<string>()
const pullPinned = async (image: string): Promise<void> => {
  if (pulled.has(image)) return
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  const docker = (args: string[]) =>
    spawnSync("docker", context ? ["--context", context, ...args] : args, {
      encoding: "utf8",
      timeout: 300_000,
    })
  const present = docker(["image", "inspect", image])
  if (present.status !== 0) {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const result = docker(["pull", image])
      if (result.status === 0) break
      if (attempt === 4) {
        throw new Error(`docker pull ${image} failed after ${attempt} attempts:
${result.stderr}`)
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, attempt * 5000))
    }
  }
  pulled.add(image)
}

// The environment of a unit: its own variables, and no Docker or database that the project does not declare.
export const childEnv = (project: Project, unit: Unit): Record<string, string | undefined> => ({
  ...unit.env,
  ...(project.needs.docker
    ? {}
    : { PORTFOLIO_DOCKER_CONTEXT: undefined, DOCKER_HOST: "unix:///nonexistent/docker.sock" }),
  ...(project.needs.postgres ? {} : { TEST_DATABASE_URL: undefined }),
})

const runUnit = async (unit: Unit): Promise<UnitReport> => {
  const project = runnerOf(unit)
  const directory = mkdtempSync(join(tmpdir(), "portfolio-suite-"))
  const output = join(directory, "results")
  const env = childEnv(project, unit)
  const context = unitContext(project, unit)
  if (project.needs.postgresImage) await pullPinned(POSTGRES_IMAGE)
  const startedAt = Date.now()
  console.log(`\n${unit.project} ${unit.part}: ${unit.files.length} files`)
  try {
    let exitCode = 0
    const outputs: string[] = []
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
      const runNode = async (extra: string[], files: string[]): Promise<number> => {
        const destination = `${output}-${outputs.length}`
        const code = await execute(
          [
            ...["--test", `--test-concurrency=${project.concurrency ?? 1}`],
            ...["--test-reporter=spec", "--test-reporter-destination=stdout"],
            ...["--test-reporter=./scripts/suite-reporter.mts"],
            ...[`--test-reporter-destination=${destination}`, ...extra, ...files],
          ],
          env
        )
        outputs.push(existsSync(destination) ? readFileSync(destination, "utf8") : "")
        return code
      }
      const filters = unit.filters ?? {}
      if (Object.keys(filters).length === 0) {
        exitCode = await runNode([], unit.files)
      } else {
        for (const file of unit.files) {
          const filter = filters[file]
          const code = await runNode(filter ? [`--test-name-pattern=${filter.pattern}`] : [], [
            file,
          ])
          if (code !== 0 && exitCode === 0) exitCode = code
        }
      }
    } else {
      exitCode = await execute(["scripts/release-e2e.mts"], {
        ...env,
        PORTFOLIO_E2E_REPORT_DIR: directory,
      })
    }
    const read = () => (existsSync(output) ? readFileSync(output, "utf8") : undefined)
    const documents = readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({
        mode: name.slice(0, -".json".length),
        json: readFileSync(join(directory, name), "utf8"),
      }))
    const text = project.runner === "node" ? outputs.join("") : read()
    const files =
      project.runner === "playwright"
        ? parsePlaywright(documents, "apps/web/e2e", context)
        : text === undefined
          ? []
          : project.runner === "vitest"
            ? parseVitest(text, context)
            : parseNode(text, context)
    const { project: name, part, filters } = unit
    return {
      ...{ project: name, part, exitCode, durationMs: Date.now() - startedAt, context, files },
      ...(filters ? { filters } : {}),
    }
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
  const exceptions = readExceptions()
  const declarations = exceptions.skips
  const problems = planned.flatMap((unit, index) => {
    const own = units[index]
    const project = runnerOf(unit)
    return own ? unitProblems(unit, own, declarations, project, unitContext(project, unit)) : []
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
      .filter((file) => file.failures.length > 0)
      .map((file) => `${file.file}: ${localCommand(unit, file.file)}`)
  )
  if (failed.length > 0) console.error(`\nRepeat only what failed:\n${failed.join("\n")}`)
  return reports.every(({ exitCode }) => exitCode === 0)
}

export const selectUnits = (
  targets: readonly string[],
  part: string | undefined,
  durations: Durations,
  projects: readonly Project[] = PROJECTS,
  files: ReadonlyMap<string, string[]> = classify(readSources(), projects)
): Unit[] => {
  const names = new Set(projects.map(({ name }) => name))
  const named = targets.filter((target) => names.has(target))
  const selectors = targets.filter((target) => !names.has(target))
  const explicitProjects = new Set(named)
  const allSelectorsUsed = new Set<string>()
  const units = projects.flatMap((project) => {
    const own = files.get(project.name) ?? []
    const wholeByDefault = targets.length === 0 && !project.needs.docker
    const namedProject = explicitProjects.has(project.name)
    if (!namedProject && !wholeByDefault && selectors.length === 0) return []
    let selected: string[]
    if (wholeByDefault || (namedProject && selectors.length === 0)) {
      selected = own
    } else {
      selected = []
      for (const raw of selectors) {
        const target = raw.replace(/^\.\//, "")
        const matched = own.filter((file) => file.includes(target))
        if (matched.length === 0 && !namedProject) continue
        if (matched.length === 1) {
          const only = matched[0]
          if (only) selected.push(only)
          allSelectorsUsed.add(raw)
          continue
        }
        if (matched.length > 1) {
          const directory = resolve(ROOT, target)
          if (existsSync(directory) && readdirSyncStat(directory)) {
            selected.push(...matched)
            allSelectorsUsed.add(raw)
            continue
          }
          const where = namedProject ? project.name : "the workspace"
          throw new Error(
            `selection "${raw}" is ambiguous in ${where} and would run several files without a directory path:\n${matched.map((file) => `  ${file}`).join("\n")}`
          )
        }
        if (namedProject) throw new Error(`no file of ${project.name} matches "${raw}"`)
      }
      selected = [...new Set(selected)]
    }
    if (selected.length === 0) return []
    if (project.runner === "playwright") {
      if (selectors.length > 0) {
        throw new Error(
          "Playwright e2e runs the whole release suite; a partial file selection would run every spec and mode. Use pnpm test:e2e (whole) or select another project."
        )
      }
    }
    if (project.division.kind === "shards" && part === undefined) {
      return [{ project: project.name, part: "local", files: selected, env: {} }]
    }
    const units = divide(project, own, durations)
      .filter((unit) => part === undefined || unit.part === part)
      .map((unit) => ({ ...unit, files: unit.files.filter((file) => selected.includes(file)) }))
      .filter((unit) => unit.files.length > 0)
    if (part !== undefined && units.length === 0)
      throw new Error(`no part ${part} in ${project.name}`)
    return units
  })
  // Named projects are valid; build a precise error for selectors that matched nothing.
  const unmatched = selectors.filter((selector) => !allSelectorsUsed.has(selector))
  if (unmatched.length > 0 && named.length === 0) {
    throw new Error(`no test matches ${unmatched.join(", ")}`)
  }
  if (unmatched.length > 0 && named.length > 0) {
    throw new Error(`no test matches ${unmatched.join(", ")} in ${named.join(", ")}`)
  }
  if (units.length === 0) throw new Error("no test to run")
  return units
}

const readdirSyncStat = (path: string): boolean => statSync(path).isDirectory()

const readStdin = (): string => {
  try {
    return readFileSync(0, "utf8")
  } catch {
    return ""
  }
}

const runChangedFiles = async (changed: readonly string[], quick: boolean): Promise<boolean> => {
  const files = classify(readSources())
  const durations = readDurations()
  const affected = affectedTests(changed, [...files.values()].flat())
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

const runChanged = async (base: string, quick: boolean): Promise<boolean> =>
  runChangedFiles(changedFiles(base), quick)

const runPush = async (): Promise<boolean> => {
  const input = readStdin()
  const changed = changedFilesForPush(input)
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

export const contextRuleFor = (context: {
  runner?: string
  environment?: [string, string][]
  variant?: string
  mode?: string
  project?: string
  slice?: string
}): unknown => {
  const environment = context.environment ?? []
  return context.variant !== undefined ||
    context.mode !== undefined ||
    context.project !== undefined ||
    context.slice !== undefined ||
    environment.length > 0
    ? {
        ...(context.runner !== undefined ? { runner: context.runner } : {}),
        ...(context.variant !== undefined ? { variant: context.variant } : {}),
        ...(context.mode !== undefined ? { mode: context.mode } : {}),
        ...(context.project !== undefined ? { project: context.project } : {}),
        ...(context.slice !== undefined ? { slice: context.slice } : {}),
        ...(environment.length > 0 ? { environment } : {}),
      }
    : undefined
}

const identityLabel = (problem: InventoryProblem): string =>
  `${problem.file} ${[...problem.groups, problem.title].join(" > ")}${problem.context.variant ? ` (variant ${problem.context.variant})` : ""}${problem.context.mode ? ` (mode ${problem.context.mode}, project ${problem.context.project ?? "?"})` : ""}${problem.context.slice ? ` (slice ${problem.context.slice})` : ""}`

export const inventoryProblemText = (problems: readonly InventoryProblem[]): string[] =>
  problems.map((problem) => {
    const label = identityLabel(problem)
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
      return `${problem.file} skipped/todo "${[...problem.groups, problem.title].join(" > ")}" without being skipped at the base; a new skip or todo does not count as executed`
    }
    return `${problem.file} no longer runs "${[...problem.groups, problem.title].join(" > ")}" (${problem.count} occurrence(s), ${problem.context.runner})`
  })

const removedEntriesText = (problems: readonly InventoryProblem[]): string => {
  const entries = problems
    .filter(({ kind }) => kind === "removed" || kind === "ambiguous-removal")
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
  return entries.length === 0
    ? ""
    : ` If they were removed on purpose, declare them with a reason in "removals" of ${EXCEPTIONS_FILE}: ${entries.join(", ")}`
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
    case "push":
      return runPush()
    case "list":
      for (const { name, units } of plan()) {
        for (const unit of units) {
          const files = unit.files.map((file) => {
            const filter = unit.filters?.[file]
            return filter ? `  ${file} [${filter.part}]` : `  ${file}`
          })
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
      const reports = readReports(resolve(target))
      const needs = JSON.parse(process.env.NEEDS ?? "{}") as Record<string, { result: string }>
      if (Object.keys(needs).length === 0) throw new Error("NEEDS has no job")
      const exceptions = readExceptions()
      const problems: string[] = [
        ...jobProblems(needs),
        ...planProblems(plan(), reports, exceptions),
      ]
      const baseRef = resolveBaseRef()
      let baseInventory: Inventory | undefined
      let baseExceptions: Exceptions | undefined
      let baseFailure: string | undefined
      if (isBootstrapBase(baseRef.baseSha)) {
        console.log(
          `Bootstrap: base ${baseRef.baseSha} predates the suite gate; there is no inventory to compare yet.`
        )
      } else {
        try {
          baseInventory = readBaseInventory(baseRef)
          baseExceptions = readBaseExceptions(baseRef.baseSha)
        } catch (error) {
          baseFailure = error instanceof Error ? error.message : String(error)
        }
      }
      if (baseFailure !== undefined) {
        problems.push(`the base inventory is required and invalid: ${baseFailure}`)
      }
      const head = (() => {
        try {
          return testedCommit()
        } catch (error) {
          console.log(
            `Inventory not published: ${error instanceof Error ? error.message : String(error)}`
          )
          return {
            commit: git(ROOT, ["rev-parse", "HEAD"]).trim(),
            tree: git(ROOT, ["rev-parse", "HEAD^{tree}"]).trim(),
          }
        }
      })()
      let inventory: Inventory | undefined
      try {
        inventory = compileInventory(reports, {
          repository: baseRef.repository,
          commit: head.commit,
          tree: head.tree,
        })
      } catch (error) {
        problems.push(
          `the reports of this run are not a valid inventory: ${error instanceof Error ? error.message : String(error)}`
        )
      }
      if (baseInventory && inventory) {
        const compared = inventoryProblems(
          baseInventory,
          inventory,
          exceptions,
          baseExceptions?.removals ?? []
        )
        problems.push(...inventoryProblemText(compared))
        problems.push(removedEntriesText(compared))
      }
      const publishable =
        baseFailure === undefined &&
        problems.length === 0 &&
        inventory !== undefined &&
        (() => {
          if (process.env.GITHUB_EVENT_NAME !== "pull_request") return true
          const mergeTree = git(ROOT, ["rev-parse", "HEAD^{tree}"]).trim()
          const headCommit = git(ROOT, ["rev-parse", "HEAD^2"]).trim()
          const headTree = git(ROOT, ["rev-parse", `${headCommit}^{tree}`]).trim()
          return mergeTree === headTree
        })()
      if (publishable && inventory) {
        mkdirSync(join(ROOT, INVENTORY), { recursive: true })
        writeFileSync(join(ROOT, INVENTORY, "inventory.json"), `${JSON.stringify(inventory)}\n`)
      }
      const text = renderReport(reports, problems)
      console.log(text)
      summarize(text)
      annotate(problems)
      return problems.length === 0
    }
    case "durations": {
      const measured = new Map<string, number[]>()
      for (const unit of readReports(resolve(target)).flatMap(({ units }) => units)) {
        for (const { file, durationMs } of unit.files) {
          const filter = unit.filters?.[file]
          const key = filter ? `${file}#${filter.part}` : file
          measured.set(key, [...(measured.get(key) ?? []), durationMs / 1000])
        }
      }
      const known = readDurations()
      const files = classify(readSources())
      const keys = PROJECTS.flatMap((project) =>
        fileKeys(project, files.get(project.name) ?? [])
      ).sort()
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
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 2
  }
}

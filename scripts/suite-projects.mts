// The test projects of the repository: which file belongs to which one, how each is divided among the
// jobs of the CI and what it needs. The Vitest configuration, the local commands, the CI matrix and
// the final check all read it from here. Guide: aicontext/testes.md.
import { readFileSync } from "node:fs"
import { matchesGlob, resolve } from "node:path"

import { modulesIn, reach, Repository } from "./suite-files.mts"

export const ROOT = resolve(import.meta.dirname, "..")
export const DURATIONS_FILE = "scripts/suite-durations.json"
export const EXCEPTIONS_FILE = "scripts/suite-exceptions.json"

export type Runner = "vitest" | "node" | "playwright"

// How a project is divided:
// - shards: each file runs in one part, balanced by the measured durations;
// - variants: every file runs once per named environment;
// - slices: a single file that divides itself, told by two variables which part to run.
export type Division =
  | { kind: "shards"; total: number }
  | { kind: "variants"; variants: Readonly<Record<string, Readonly<Record<string, string>>>> }
  | { kind: "slices"; total: number; indexVariable: string; totalVariable: string }

export type Project = {
  name: string
  runner: Runner
  summary: string
  include: readonly string[]
  exclude?: readonly string[]
  // Narrows `include` by the source of the file and of the test helpers that it imports.
  source?: (source: string) => boolean
  division: Division
  // Files that the runner executes at the same time; Vitest and Playwright decide on their own.
  concurrency?: number
  // Projects, or parts of one, that share a job. By default each part has its own.
  job?: string
  needs: {
    install?: boolean
    docker?: boolean
    postgres?: boolean
    browsers?: boolean
  }
  // Limit of the job, in minutes.
  timeout: number
}

const UNIT = ["{apps,packages}/**/*.test.{ts,tsx}"]
const DATABASE = ["{apps,packages}/**/*.int.test.ts"]

const usesDom = (source: string): boolean =>
  source.includes("@vitest-environment happy-dom") ||
  modulesIn(source).some((name) => /^(?:happy-dom|@testing-library\/.+|.+\.astro)$/.test(name))
const usesProcesses = (source: string): boolean =>
  modulesIn(source).some((name) => /^(?:node:)?child_process$/.test(name))

export const PROJECTS: readonly Project[] = [
  {
    name: "functional",
    runner: "vitest",
    summary: "Domain rules, schemas and adapters in plain Node",
    include: UNIT,
    exclude: DATABASE,
    source: (source) => !usesDom(source) && !usesProcesses(source),
    division: { kind: "shards", total: 1 },
    job: "fast",
    needs: { install: true },
    timeout: 10,
  },
  {
    name: "dom",
    runner: "vitest",
    summary: "React components, theme, storage and rendered pages",
    include: UNIT,
    exclude: DATABASE,
    source: usesDom,
    division: { kind: "shards", total: 1 },
    job: "fast",
    needs: { install: true },
    timeout: 10,
  },
  {
    name: "process",
    runner: "vitest",
    summary: "Web builds and programs started as real processes",
    include: UNIT,
    exclude: DATABASE,
    source: (source) => usesProcesses(source) && !usesDom(source),
    division: { kind: "shards", total: 1 },
    job: "fast",
    needs: { install: true },
    timeout: 10,
  },
  {
    name: "tooling",
    runner: "node",
    summary: "Repository scripts: release, packaging, changesets and this division",
    include: ["scripts/*.test.mts"],
    division: { kind: "shards", total: 1 },
    concurrency: 1,
    job: "fast",
    needs: { install: true },
    timeout: 10,
  },
  {
    name: "infra",
    runner: "node",
    summary: "Compose, systemd, firewall, Nginx and slot rules, with fakes and models",
    include: ["infra/*/test/unit/*.test.mts"],
    division: { kind: "shards", total: 2 },
    concurrency: 1,
    needs: { install: true },
    timeout: 10,
  },
  {
    name: "db",
    runner: "vitest",
    summary: "Schemas, roles, API, worker and backups on real PostgreSQL",
    include: DATABASE,
    division: { kind: "shards", total: 2 },
    needs: { install: true, docker: true, postgres: true },
    timeout: 15,
  },
  {
    name: "nginx",
    runner: "node",
    summary: "The versioned configuration on real Nginx: production and the next line",
    include: ["infra/nginx/test/integration/*.test.mts"],
    division: {
      kind: "variants",
      variants: {
        "1.28.3": {
          PORTFOLIO_NGINX_IMAGE:
            "nginx:1.28.3-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236",
        },
        "1.29": {
          PORTFOLIO_NGINX_IMAGE:
            "nginx:1.29-alpine@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de",
        },
      },
    },
    concurrency: 1,
    job: "nginx",
    needs: { docker: true },
    timeout: 10,
  },
  {
    name: "compose",
    runner: "node",
    summary: "Compose stacks, telemetry, firewall and units under systemd in containers",
    include: ["infra/compose/test/integration/*.test.mts"],
    division: { kind: "shards", total: 5 },
    concurrency: 1,
    needs: { docker: true },
    timeout: 20,
  },
  {
    name: "deploy",
    runner: "node",
    summary: "Slot promotion, rollback and recovery with real containers",
    include: ["infra/deploy/test/integration/*.test.mts"],
    division: { kind: "shards", total: 2 },
    concurrency: 1,
    needs: { install: true, docker: true },
    timeout: 15,
  },
  {
    name: "images",
    runner: "node",
    summary: "Release images: SBOM, OCI layout, scan and runtime",
    include: ["infra/docker/test/integration/*.test.mts"],
    division: { kind: "shards", total: 1 },
    concurrency: 1,
    job: "images",
    needs: { install: true, docker: true },
    timeout: 20,
  },
  {
    name: "e2e",
    runner: "playwright",
    summary: "Browsers against the release images, in the job that built them",
    include: ["apps/web/e2e/*.spec.ts"],
    division: { kind: "shards", total: 1 },
    job: "images",
    needs: { install: true, docker: true, browsers: true },
    timeout: 20,
  },
]

export type Unit = {
  project: string
  // "1/2" for a shard or slice, or the name of the variant.
  part: string
  files: string[]
  env: Record<string, string>
}

export type Job = {
  name: string
  units: Unit[]
  install: boolean
  docker: boolean
  postgres: boolean
  timeout: number
}

export type Sources = ReadonlyMap<string, string>
export type Durations = Readonly<Record<string, number>>

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|sh)$|\.bats$/
const TEST_RUNNERS = ["node:test", "vitest", "@playwright/test"]
const TEST_SUPPORT = /(?:^|\/)(?:test|testing|helpers|fixtures)\//

export type Exceptions = {
  // Tests that may not run, in every variant named here; the name of the test follows the variant.
  skips: { file: string; reason: string; variants: string[]; tests: string[] }[]
  // Tests removed on purpose since the base; without `test`, the whole file.
  removals: { file: string; test?: string; reason: string }[]
  // Files that use a test runner without being a test or a helper of one.
  support: { file: string; reason: string }[]
}

export const readExceptions = (root = ROOT): Exceptions => {
  const exceptions = JSON.parse(readFileSync(resolve(root, EXCEPTIONS_FILE), "utf8")) as Exceptions
  for (const { file, reason } of Object.values(exceptions).flat()) {
    if (!reason) throw new Error(`${EXCEPTIONS_FILE}: ${file} has no reason`)
  }
  return exceptions
}

// A test with another name or extension: it uses a runner, and no test nor configuration uses it.
export const strayTests = (repository: Repository, support: Exceptions["support"]): string[] => {
  const roots = repository
    .code()
    .filter((file) => TEST_FILE.test(file) || /\.config\.[cm]?[jt]s$/.test(file))
  const used = reach(roots, (file) => repository.mentionsOf(file))
  const declared = new Set(support.map(({ file }) => file))
  return repository
    .code()
    .filter((file) => !used.has(file) && !declared.has(file) && !file.endsWith(".d.ts"))
    .filter((file) =>
      modulesIn(repository.source(file)).some((name) => TEST_RUNNERS.includes(name))
    )
}

// Each test file with the source of the helpers that it reaches, because a database, a DOM or a
// process behind a helper is a dependency of the test all the same.
export const readSources = (
  repository = new Repository(ROOT),
  support = readExceptions(repository.root).support
): Sources => {
  const stray = strayTests(repository, support)
  if (stray.length > 0) {
    throw new Error(
      `Tests outside the projects, by their name or place (or declare them as support in ${EXCEPTIONS_FILE}):\n${stray.join("\n")}`
    )
  }
  const helpers = (file: string) =>
    repository.importsOf(file).filter((name) => TEST_SUPPORT.test(name))
  return new Map(
    [...repository.files]
      .filter((file) => TEST_FILE.test(file))
      .sort()
      .map((file) => [
        file,
        [...reach([file], helpers)].map((name) => repository.source(name)).join("\n"),
      ])
  )
}

export const readDurations = (root = ROOT): Durations =>
  JSON.parse(readFileSync(resolve(root, DURATIONS_FILE), "utf8")) as Durations

const belongs = (project: Project, file: string, source: string): boolean =>
  project.include.some((glob) => matchesGlob(file, glob)) &&
  !(project.exclude ?? []).some((glob) => matchesGlob(file, glob)) &&
  (project.source?.(source) ?? true)

// Every file in exactly one project and no project without files, or an error that names them all.
export const classify = (
  sources: Sources,
  projects: readonly Project[] = PROJECTS
): Map<string, string[]> => {
  const problems: string[] = []
  const files = new Map<string, string[]>(projects.map(({ name }) => [name, []]))
  if (files.size !== projects.length) problems.push("two projects have the same name")
  for (const [file, source] of sources) {
    const owners = projects.filter((project) => belongs(project, file, source))
    for (const { name } of owners) files.get(name)?.push(file)
    if (owners.length !== 1) {
      const names = owners.map(({ name }) => name).join(", ")
      problems.push(`${file} belongs to ${names || "no project"}`)
    }
  }
  for (const { name, division } of projects) {
    const own = files.get(name) ?? []
    if (own.length === 0) problems.push(`the project ${name} has no file`)
    if (division.kind !== "slices") continue
    const [file] = own
    if (file === undefined || own.length > 1) {
      problems.push(`the sliced project ${name} must have exactly one file`)
      continue
    }
    for (const variable of [division.indexVariable, division.totalVariable]) {
      if (!sources.get(file)?.includes(variable)) {
        problems.push(`${file} does not read ${variable}, so every slice would run all of it`)
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`Invalid test projects (scripts/suite-projects.mts):\n${problems.join("\n")}`)
  }
  return files
}

// The longest file goes first to the emptiest shard. A file without a measurement counts as the
// average of its project.
export const shard = (
  files: readonly string[],
  total: number,
  durations: Durations
): string[][] => {
  const known = files.flatMap((file) => durations[file] ?? [])
  const average = known.length > 0 ? known.reduce((sum, value) => sum + value, 0) / known.length : 1
  const weight = (file: string): number => durations[file] ?? average
  const shards = Array.from({ length: total }, () => ({ load: 0, files: [] as string[] }))
  const ordered = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1))
  for (const file of ordered) {
    const target = shards.reduce((least, item) => (item.load < least.load ? item : least))
    target.files.push(file)
    target.load += weight(file)
  }
  return shards.map((item) => item.files.sort())
}

export const divide = (
  { name, division }: Project,
  files: readonly string[],
  durations: Durations
): Unit[] => {
  const unit = (part: string, own: readonly string[], env: Record<string, string> = {}): Unit => ({
    project: name,
    part,
    files: [...own],
    env,
  })
  if (division.kind === "variants") {
    return Object.entries(division.variants).map(([variant, env]) => unit(variant, files, env))
  }
  const { total } = division
  if (!Number.isSafeInteger(total) || total < 1) throw new Error(`${name}: invalid division`)
  if (division.kind === "slices") {
    return Array.from({ length: total }, (_, index) =>
      unit(`${index + 1}/${total}`, files, {
        [division.indexVariable]: String(index + 1),
        [division.totalVariable]: String(total),
      })
    )
  }
  if (total > files.length) throw new Error(`${name}: ${total} shards for ${files.length} files`)
  return shard(files, total, durations).map((own, index) => unit(`${index + 1}/${total}`, own))
}

const partCount = ({ division }: Project): number =>
  division.kind === "variants" ? Object.keys(division.variants).length : division.total

// The jobs of the CI. A project shares its job by name; otherwise each part is a job.
export const planJobs = (
  sources: Sources,
  durations: Durations,
  projects: readonly Project[] = PROJECTS
): Job[] => {
  const files = classify(sources, projects)
  const jobs = new Map<string, Job>()
  for (const project of projects) {
    for (const unit of divide(project, files.get(project.name) ?? [], durations)) {
      const name =
        project.job ?? (partCount(project) === 1 ? project.name : `${project.name} ${unit.part}`)
      const { install = false, docker = false, postgres = false } = project.needs
      const job = jobs.get(name)
      if (!job) {
        jobs.set(name, {
          name,
          units: [unit],
          install,
          docker,
          postgres,
          timeout: project.timeout,
        })
        continue
      }
      job.units.push(unit)
      job.install ||= install
      job.docker ||= docker
      job.postgres ||= postgres
      job.timeout = Math.max(job.timeout, project.timeout)
    }
  }
  return [...jobs.values()]
}

export const slug = (name: string): string => name.replaceAll(/[^A-Za-z0-9.]+/g, "-")

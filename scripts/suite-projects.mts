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
  | {
      kind: "slices"
      total: number
      indexVariable: string
      totalVariable: string
      // Extra environment every slice reads, beyond its index and total.
      env?: Readonly<Record<string, string>>
    }

// A single file whose top-level suites (or tests) are divided among the shards by name. The file
// stays where it is; the runner passes --test-name-pattern to select the part. The tooling test
// proves that the parts cover every top-level suite and test of the file exactly once.
export type SplitPart = { name: string; titles: readonly string[] }
export type Split = { file: string; parts: readonly SplitPart[] }
export type Filter = { part: string; pattern: string }

export type Project = {
  name: string
  runner: Runner
  summary: string
  include: readonly string[]
  exclude?: readonly string[]
  // Narrows `include` by the source of the file and of the test helpers that it imports.
  source?: (source: string) => boolean
  division: Division
  // Declared partitions of files that would exceed the job limit alone.
  split?: readonly Split[]
  // Files that the runner executes at the same time; Vitest and Playwright decide on their own.
  concurrency?: number
  // Projects, or parts of one, that share a job. By default each part has its own.
  job?: string
  needs: {
    install?: boolean
    docker?: boolean
    postgres?: boolean
    postgresImage?: boolean
    browsers?: boolean
  }
  // Limit of the job, in minutes.
  timeout: number
}

const UNIT = ["{apps,packages}/**/*.test.{ts,tsx}"]
const DATABASE = ["{apps,packages}/**/*.int.test.ts"]

// The mutation sweep of the restoration runbook (#36) divides itself with two variables. The
// project is reserved and only exists once its file is in the tree: no empty project is declared.
export const POSTGRES_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
export const RUNBOOK_FILE = "packages/operations/src/runbook.int.test.ts"
export const RUNBOOK_PARTS = 3
export const runbookProject: Project = {
  name: "runbook",
  runner: "vitest",
  summary: "Mutation sweep of the restoration runbook, in declared parts",
  include: [RUNBOOK_FILE],
  division: {
    kind: "slices",
    total: RUNBOOK_PARTS,
    indexVariable: "PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX",
    totalVariable: "PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL",
    // The equivalent-verdict proofs and the sample also run with the scan, not only the harmful mutants.
    env: { PORTFOLIO_RUNBOOK_MUTANTS: "all" },
  },
  needs: { install: true },
  timeout: 12,
}

const usesDom = (source: string): boolean =>
  source.includes("@vitest-environment happy-dom") ||
  modulesIn(source).some((name) => /^(?:happy-dom|@testing-library\/.+|.+\.astro)$/.test(name))
const usesProcesses = (source: string): boolean =>
  modulesIn(source).some((name) => /^(?:node:)?child_process$/.test(name))

const METADATA_PROJECTS: readonly Project[] = [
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
    exclude: [RUNBOOK_FILE],
    division: { kind: "shards", total: 1 },
    needs: { install: true, docker: true, postgres: true, postgresImage: true },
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
    division: { kind: "shards", total: 4 },
    concurrency: 1,
    needs: { docker: true, postgresImage: true },
    timeout: 20,
  },
  {
    name: "deploy",
    runner: "node",
    summary: "Slots, operator CLI and recovery with real containers",
    include: ["infra/deploy/test/integration/*.test.mts"],
    division: { kind: "shards", total: 5 },
    split: [
      {
        file: "infra/deploy/test/integration/cli.integration.test.mts",
        parts: [
          {
            name: "day",
            titles: [
              "operator CLI: the daily path",
              "operator CLI: a service that is down is never exit 0",
              "operator CLI: the worker is asked where it answers",
              "operator CLI: first installation",
            ],
          },
          {
            name: "proven",
            titles: [
              "operator CLI: what is down or unproven at the end is never exit 0",
              "operator CLI: two at the same time",
            ],
          },
        ],
      },
      {
        file: "infra/deploy/test/integration/cli-crash.integration.test.mts",
        parts: [
          { name: "killed", titles: ["operator CLI: killed in the middle"] },
          { name: "outlives", titles: ["operator CLI: a client that outlives its operation"] },
        ],
      },
    ],
    concurrency: 1,
    needs: { install: true, docker: true, postgresImage: true },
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
    needs: { install: true, docker: true, postgresImage: true },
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
  // The declared test-name filter of a split file that runs in this unit.
  filters?: Record<string, Filter>
  env: Record<string, string>
}

export type Job = {
  name: string
  units: Unit[]
  install: boolean
  docker: boolean
  postgres: boolean
  postgresImage: boolean
  timeout: number
}

export const projectsFor = (files: Iterable<string>): readonly Project[] => {
  const present = new Set(files)
  return present.has(RUNBOOK_FILE) ? [...METADATA_PROJECTS, runbookProject] : METADATA_PROJECTS
}

// Active projects of this checkout, so that the reservation is automatic when #36 lands.
export const PROJECTS: readonly Project[] = projectsFor(new Repository(ROOT).files)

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

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
export const filterFor = (titles: readonly string[]): string =>
  `^(?:${titles.map(escapeRegex).join("|")})$`

const splitPartsOf = (project: Project): Map<string, readonly SplitPart[]> => {
  const splits = new Map<string, readonly SplitPart[]>()
  for (const split of project.split ?? []) {
    if (splits.has(split.file)) throw new Error(`${project.name}: ${split.file} split twice`)
    const names = new Set<string>()
    const titles = new Set<string>()
    if (split.parts.length === 0) throw new Error(`${project.name}: ${split.file} has no parts`)
    for (const part of split.parts) {
      if (!part.name || names.has(part.name)) throw new Error(`${project.name}: bad part name`)
      if (part.titles.length === 0) throw new Error(`${project.name}: ${part.name} has no titles`)
      names.add(part.name)
      for (const title of part.titles) {
        if (titles.has(title)) {
          throw new Error(`${project.name}: ${title} is in more than one part of ${split.file}`)
        }
        titles.add(title)
      }
    }
    splits.set(split.file, split.parts)
  }
  return splits
}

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
  for (const project of projects) {
    const { name, division } = project
    const own = files.get(name) ?? []
    if (own.length === 0) problems.push(`the project ${name} has no file`)
    if (project.split && project.runner !== "node") {
      problems.push(`the project ${name} cannot split files of the ${project.runner} runner`)
    }
    if (project.split && project.split.length > 0 && division.kind !== "shards") {
      problems.push(`the project ${name} can split files only with shards`)
    }
    for (const splitFile of splitPartsOf(project).keys()) {
      if (!own.includes(splitFile))
        problems.push(`${project.name}: ${splitFile} split is not in it`)
    }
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

export type Piece = { file: string; key: string; filter?: Filter }

// A file with declared split parts becomes one piece per part; every other file is a single piece.
export const piecesOf = (project: Project, files: readonly string[]): Piece[] => {
  const splits = splitPartsOf(project)
  return files.flatMap((file) => {
    const parts = splits.get(file)
    if (!parts) return [{ file, key: file }]
    return parts.map((part) => ({
      file,
      key: `${file}#${part.name}`,
      filter: { part: part.name, pattern: filterFor(part.titles) },
    }))
  })
}

export const fileKeys = (project: Project, files: readonly string[]): string[] =>
  piecesOf(project, files).map(({ key }) => key)

// The longest piece goes first to the emptiest shard. A file without a measurement counts as the
// average of its project. Pieces of one file never share a shard: a shard that lacks two parts of
// the same file is safer for a test file and keeps each part in a unit of its own.
export const shard = (files: readonly string[], total: number, durations: Durations): string[][] =>
  shardPieces(
    files.map((file) => ({ file, key: file })),
    total,
    durations
  ).map(({ files: own }) => own)

export const shardPieces = (
  pieces: readonly Piece[],
  total: number,
  durations: Durations
): { files: string[]; filters: Record<string, Filter> }[] => {
  const known = pieces.flatMap(({ key }) => durations[key] ?? [])
  const average = known.length > 0 ? known.reduce((sum, value) => sum + value, 0) / known.length : 1
  const weight = ({ key }: Piece): number => durations[key] ?? average
  const shards = Array.from({ length: total }, () => ({
    load: 0,
    files: [] as string[],
    filters: {} as Record<string, Filter>,
  }))
  const ordered = [...pieces].sort((x, y) => weight(y) - weight(x) || (x.key < y.key ? -1 : 1))
  for (const piece of ordered) {
    const candidates = shards.filter((item) => !item.files.includes(piece.file))
    if (candidates.length === 0) throw new Error(`${piece.file}: not enough shards for its parts`)
    const target = candidates.reduce((least, item) => (item.load < least.load ? item : least))
    if (!target.files.includes(piece.file)) target.files.push(piece.file)
    if (piece.filter) target.filters[piece.file] = piece.filter
    target.load += weight(piece)
  }
  return shards.map(({ files, filters }) => ({
    files: [...files].sort(),
    filters: Object.fromEntries(
      [...files].sort().flatMap((file) => (filters[file] ? [[file, filters[file]]] : []))
    ),
  }))
}

export const divide = (
  project: Project,
  files: readonly string[],
  durations: Durations
): Unit[] => {
  const { name, division } = project
  const unit = (
    part: string,
    own: readonly string[],
    env: Record<string, string> = {},
    filters?: Record<string, Filter>
  ): Unit => ({
    project: name,
    part,
    files: [...own],
    ...(filters && Object.keys(filters).length > 0 ? { filters } : {}),
    env,
  })
  if (division.kind === "variants") {
    return Object.entries(division.variants).map(([variant, env]) => unit(variant, files, env))
  }
  const { total } = division
  if (!Number.isSafeInteger(total) || total < 1) throw new Error(`${name}: invalid division`)
  if (division.kind === "slices") {
    return Array.from({ length: total }, (_, index) =>
      unit(
        `${index + 1}/${total}`,
        files,
        {
          ...division.env,
          [division.indexVariable]: String(index + 1),
          [division.totalVariable]: String(total),
        },
        undefined
      )
    )
  }
  const pieces = piecesOf(project, files)
  if (total > pieces.length) throw new Error(`${name}: ${total} shards for ${pieces.length} pieces`)
  return shardPieces(pieces, total, durations).map(({ files: own, filters }, index) =>
    unit(`${index + 1}/${total}`, own, {}, filters)
  )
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
      const {
        install = false,
        docker = false,
        postgres = false,
        postgresImage = false,
      } = project.needs
      const job = jobs.get(name)
      if (!job) {
        jobs.set(name, {
          name,
          units: [unit],
          install,
          docker,
          postgres,
          postgresImage,
          timeout: project.timeout,
        })
        continue
      }
      job.units.push(unit)
      job.install ||= install
      job.docker ||= docker
      job.postgres ||= postgres
      job.postgresImage ||= postgresImage
      job.timeout = Math.max(job.timeout, project.timeout)
    }
  }
  return [...jobs.values()]
}

export const slug = (name: string): string => name.replaceAll(/[^A-Za-z0-9.]+/g, "-")

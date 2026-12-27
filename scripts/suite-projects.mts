// The test projects of the repository: which file belongs to which one, how each is divided among the
// jobs of the CI and what it needs. The Vitest configuration, the local commands, the CI matrix and
// the final check all read it from here. Guide: aicontext/testes.md.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { matchesGlob, resolve } from "node:path"

export const ROOT = resolve(import.meta.dirname, "..")
export const DURATIONS_FILE = "scripts/suite-durations.json"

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
  // Narrows `include` by the source of the file.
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
  // Only the browser suite skips, where a test does not apply to a viewport.
  allowsSkips?: boolean
}

const UNIT = ["{apps,packages}/**/*.test.{ts,tsx}"]
const DATABASE = ["{apps,packages}/**/*.int.test.ts"]

const usesDom = (source: string): boolean =>
  /@vitest-environment happy-dom|from "(?:happy-dom|[^"]+\.astro)"/.test(source)
const usesProcesses = (source: string): boolean => /from "node:child_process"/.test(source)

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
    division: { kind: "shards", total: 3 },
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
    allowsSkips: true,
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

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

// Tracked and new files, so that a test that nobody added to Git yet is checked too.
export const testFiles = (root = ROOT): string[] => {
  const { status, stdout, stderr } = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  )
  if (status !== 0) throw new Error(`git ls-files failed: ${stderr}`)
  return [...new Set(stdout.split("\0"))]
    .filter((file) => TEST_FILE.test(file) && existsSync(resolve(root, file)))
    .sort()
}

export const readSources = (files: readonly string[] = testFiles(), root = ROOT): Sources =>
  new Map(files.map((file) => [file, readFileSync(resolve(root, file), "utf8")]))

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

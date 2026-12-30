// The measurements of RF1 and RF2 that the jobs of the CI hand to the last one, which judges them
// again from the files and without installed packages (Spec 005, CA-35 and CA-40). Each file says what
// it measured and which run made it, and its hash comes apart, as an output of the job that made it.
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { currentPlan } from "../apps/web/measure/current-plan.ts"
import { problemsOf } from "../apps/web/measure/judge.ts"
import type { Surface } from "../apps/web/measure/plan.ts"
import { reportOf } from "../apps/web/measure/report.ts"
import type { Rf1Sample, Rf2Sample } from "../apps/web/measure/samples.ts"
import { sha256Digest, SHA256_PATTERN } from "./release-descriptor.mts"

const ROOT = resolve(import.meta.dirname, "..")
export const SURFACES = ["static", "real", "test"] as const

// The run, the attempt of the job and the files that it tested. In a pull request, the commit is the
// merge of GitHub, never the one in the descriptor of the images.
export type Producer = {
  repository: string
  runId: string
  attempt: number
  commit: string
  tree: string
}

export type Subject =
  | { kind: "static" }
  | { kind: "real"; descriptorSha256: string; webDigest: string }
  | {
      kind: "test"
      descriptorSha256: string
      imageId: string
      // The files that the images job handed over, and among them the measurement of the real image.
      transferSha256: string
      realSha256: string
    }

export type MeasurementPart = {
  version: 1
  subject: Subject
  producer: Producer
  base: string
  environment: Record<string, string>
  rf1: Rf1Sample[]
  rf2: Rf2Sample[]
}

export const readProducer = (env: NodeJS.ProcessEnv = process.env, root = ROOT): Producer => {
  const git = (revision: string) =>
    execFileSync("git", ["rev-parse", revision], { cwd: root, encoding: "utf8" }).trim()
  const attempt = Number(env.GITHUB_RUN_ATTEMPT)
  if (!env.GITHUB_REPOSITORY || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? "")) {
    throw new Error("GITHUB_REPOSITORY and GITHUB_RUN_ID are required")
  }
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("GITHUB_RUN_ATTEMPT is required")
  }
  const commit = git("HEAD")
  if (env.GITHUB_SHA !== commit) throw new Error("the checkout is not GITHUB_SHA")
  return {
    repository: env.GITHUB_REPOSITORY,
    runId: env.GITHUB_RUN_ID ?? "",
    attempt,
    commit,
    tree: git("HEAD^{tree}"),
  }
}

export const serializePart = (part: MeasurementPart): string => `${JSON.stringify(part, null, 2)}\n`

// What the jobs say about themselves: `needs` of the last one.
export type Needs = Record<string, { result: string; outputs?: Record<string, string> }>
const JOBS = { static: "static", real: "images", test: "test-image" } as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const sameKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())

const SUBJECT_KEYS = {
  static: ["kind"],
  real: ["kind", "descriptorSha256", "webDigest"],
  test: ["kind", "descriptorSha256", "imageId", "transferSha256", "realSha256"],
} as const

const isBytes = (value: unknown): boolean =>
  isRecord(value) &&
  Number.isSafeInteger(value.bytes) &&
  Number.isSafeInteger(value.gzip) &&
  /^[0-9a-f]{64}$/.test(String(value.sha256))
const isList = (value: unknown, item: (entry: unknown) => boolean): boolean =>
  Array.isArray(value) && value.every(item)
const isInline = (value: unknown): boolean =>
  isBytes(value) &&
  isRecord(value) &&
  Number.isSafeInteger(value.position) &&
  typeof value.type === "string"

// Only the form: the judge says if the values pass, and it can say so of any value that has it.
const isRf1 = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.id === "string" &&
  Number.isSafeInteger(value.run) &&
  typeof value.browser === "string"
const isRf2 = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.id === "string" &&
  isList(
    value.external,
    (entry) => isBytes(entry) && isRecord(entry) && typeof entry.name === "string"
  ) &&
  isList(value.inline, isInline) &&
  isList(value.inert, isInline) &&
  isList(value.missing, (entry) => typeof entry === "string")

const parsePart = (text: string, surface: Surface): MeasurementPart => {
  const value = JSON.parse(text) as unknown
  const keys = ["version", "subject", "producer", "base", "environment", "rf1", "rf2"]
  if (!isRecord(value) || !sameKeys(value, keys) || value.version !== 1) {
    throw new Error("is not a measurement")
  }
  const { subject, producer, base, environment, rf1, rf2 } = value
  if (!isRecord(subject) || subject.kind !== surface || !sameKeys(subject, SUBJECT_KEYS[surface])) {
    throw new Error(`is not of the ${surface} pages`)
  }
  for (const [name, digest] of Object.entries(subject)) {
    if (name !== "kind" && !SHA256_PATTERN.test(String(digest))) {
      throw new Error(`has an invalid ${name}`)
    }
  }
  if (
    !isRecord(producer) ||
    !sameKeys(producer, ["repository", "runId", "attempt", "commit", "tree"])
  ) {
    throw new Error("does not say which run made it")
  }
  if (typeof base !== "string" || !/^https?:\/\/127\.0\.0\.1:\d+$/.test(base)) {
    throw new Error("has an invalid address")
  }
  if (!isRecord(environment) || !isList(rf1, isRf1) || !isList(rf2, isRf2)) {
    throw new Error("has a sample that is not one")
  }
  for (const { id } of [...(rf1 as Rf1Sample[]), ...(rf2 as Rf2Sample[])]) {
    if (!id.startsWith(`${surface} `)) throw new Error("has a sample of other pages")
  }
  return value as MeasurementPart
}

// Everything that keeps these measurements from approving the run, and their report.
export const verifyMeasurements = ({
  directory,
  needs,
  current,
  app,
}: {
  directory: string
  needs: Needs
  // The run that asks, with its own attempt: a job that succeeded before keeps its older one.
  current: Producer
  app?: string
}): { problems: string[]; report: string } => {
  const problems: string[] = []
  const parts: Partial<Record<Surface, MeasurementPart>> = {}
  const names = SURFACES.map((surface) => `${surface}.json`)
  for (const name of existsSync(directory) ? readdirSync(directory).sort() : []) {
    if (!names.includes(name)) problems.push(`measurements: ${name} is not expected`)
  }
  for (const surface of SURFACES) {
    const outputs = needs[JOBS[surface]]?.outputs ?? {}
    const label = `measurement of the ${surface} pages`
    try {
      const path = join(directory, `${surface}.json`)
      if (!existsSync(path)) throw new Error("is missing")
      const text = readFileSync(path, "utf8")
      if (sha256Digest(text) !== outputs["measurement-sha256"]) {
        throw new Error(`is not the one that the job ${JOBS[surface]} made`)
      }
      const part = parsePart(text, surface)
      const { attempt, ...producer } = part.producer
      const { attempt: last, ...run } = current
      for (const key of ["repository", "runId", "commit", "tree"] as const) {
        if (producer[key] !== run[key]) throw new Error(`is of another ${key}`)
      }
      if (String(attempt) !== outputs.attempt || !(attempt >= 1 && attempt <= last)) {
        throw new Error("is of another attempt")
      }
      parts[surface] = part
    } catch (error) {
      problems.push(`${label} ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const real = parts.real?.subject
  const test = parts.test?.subject
  if (real?.kind === "real" && test?.kind === "test") {
    const images = needs[JOBS.real]?.outputs ?? {}
    // A job that ran again would leave the other one with the images of before.
    if (test.realSha256 !== images["measurement-sha256"]) {
      problems.push("the test image was compared with another measurement of the real one")
    }
    if (test.transferSha256 !== images["transfer-sha256"]) {
      problems.push("the test image ran beside other images than the ones of this run")
    }
    if (test.descriptorSha256 !== real.descriptorSha256) {
      problems.push("the two images have different descriptors")
    }
  }

  const plan = currentPlan(app)
  const bases = {
    static: parts.static?.base ?? "",
    real: parts.real?.base ?? "",
    test: parts.test?.base ?? "",
  }
  const rf1 = SURFACES.flatMap((surface) => parts[surface]?.rf1 ?? [])
  const rf2 = SURFACES.flatMap((surface) => parts[surface]?.rf2 ?? [])
  problems.push(...problemsOf({ plan, bases, rf1, rf2 }))
  const context = {
    Commit: current.commit,
    Tree: current.tree,
    Run: `${current.runId}, attempts ${SURFACES.map((surface) => `${surface} ${parts[surface]?.producer.attempt ?? "none"}`).join(", ")}`,
    Descriptor: real?.kind === "real" ? real.descriptorSha256 : "none",
    "Real image": real?.kind === "real" ? real.webDigest : "none",
    "Test image": test?.kind === "test" ? test.imageId : "none",
    ...Object.fromEntries(
      SURFACES.flatMap((surface) =>
        Object.entries(parts[surface]?.environment ?? {}).map(([name, value]) => [
          `${name} (${surface})`,
          value,
        ])
      )
    ),
  }
  return { problems, report: reportOf({ context, plan, bases, rf1, rf2, problems }) }
}

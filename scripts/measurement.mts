// The measurements of RF1 and RF2 that the jobs of the CI hand to the last one, which judges them
// again from the files and without installed packages (Spec 005, CA-35 and CA-40). Each file says what
// it measured and which run made it, and its hash comes apart, as an output of the job that made it.
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"

import { currentPlan } from "../apps/web/measure/current-plan.ts"
import {
  type Environment,
  isBuild,
  knownRf1,
  knownRf2,
  publicEnvironment,
  publicRum,
} from "../apps/web/measure/evidence.ts"
import { failureOf, MeasurementError } from "../apps/web/measure/failures.ts"
import { problemsOf } from "../apps/web/measure/judge.ts"
import {
  type Plan,
  rumScenarios,
  type Scenario,
  type Surface,
  surfacePlan,
} from "../apps/web/measure/plan.ts"
import { reportOf } from "../apps/web/measure/report.ts"
import type { Rf1Sample, Rf2Sample, RumProof } from "../apps/web/measure/samples.ts"
import { repeatedKeyPositions } from "../apps/web/src/content/repeated-keys.ts"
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
  | { kind: "real"; descriptorSha256: string; build: string; webDigest: string }
  | {
      kind: "test"
      descriptorSha256: string
      // The version and the commit of the descriptor, which the pages have to say.
      build: string
      imageId: string
      // The files that the images job handed over, and among them the measurement of the real image.
      transferSha256: string
      realSha256: string
    }

export type MeasurementPart = {
  version: 13
  subject: Subject
  producer: Producer
  base: string
  environment: Environment
  rf1: Rf1Sample[]
  rf2: Rf2Sample[]
  rum: RumProof[]
}

// The static pages are of the checkout itself, and never of the descriptor of the images.
export const staticBuild = (commit: string): string => {
  const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    version: string
  }
  return `${version}+${commit}`
}

export const readProducer = (env: NodeJS.ProcessEnv = process.env, root = ROOT): Producer => {
  const git = (revision: string) =>
    execFileSync("git", ["rev-parse", revision], { cwd: root, encoding: "utf8" }).trim()
  const attempt = Number(env.GITHUB_RUN_ATTEMPT)
  if (!env.GITHUB_REPOSITORY || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? "")) {
    throw new MeasurementError("GITHUB_REPOSITORY and GITHUB_RUN_ID are required")
  }
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new MeasurementError("GITHUB_RUN_ATTEMPT is required")
  }
  const commit = git("HEAD")
  if (env.GITHUB_SHA !== commit) throw new MeasurementError("the checkout is not GITHUB_SHA")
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
  real: ["kind", "descriptorSha256", "build", "webDigest"],
  test: ["kind", "descriptorSha256", "build", "imageId", "transferSha256", "realSha256"],
} as const

// The producer already gave only public evidence. Here it passes again with the plan of this checkout,
// and a sample that does not stay as it is was not made that way, or is of other pages. What it has is
// not said.
const samplesOf = <T extends { id: string }>(
  value: unknown,
  scenarios: readonly Scenario[],
  base: string,
  evidence: (sample: T, scenario: Scenario, url: string) => T
): T[] => {
  const wrong = new MeasurementError("has a sample that is not one")
  if (!Array.isArray(value)) throw wrong
  return value.map((sample: unknown) => {
    if (!isRecord(sample) || typeof sample.id !== "string") throw wrong
    const scenario = scenarios.find(({ id }) => id === sample.id)
    if (!scenario) throw new MeasurementError("has a sample of other pages")
    let known: T
    try {
      known = evidence(sample as T, scenario, base + scenario.path)
    } catch {
      throw wrong
    }
    if (!isDeepStrictEqual(known, sample)) throw wrong
    return known
  })
}

const parseJson = (text: string): unknown => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    // The parser would repeat a part of it.
    throw new MeasurementError("is not JSON")
  }
  // Only the last one would be judged, and the file could have any text in the others.
  if (repeatedKeyPositions(text).length > 0) throw new MeasurementError("has a repeated key")
  return value
}

const parsePart = (text: string, surface: Surface, plan: Plan): MeasurementPart => {
  const value = parseJson(text)
  const keys = ["version", "subject", "producer", "base", "environment", "rf1", "rf2", "rum"]
  if (!isRecord(value) || !sameKeys(value, keys) || value.version !== 13) {
    throw new MeasurementError("is not a measurement")
  }
  const { subject, producer, base, environment, rf1, rf2, rum } = value
  if (!isRecord(subject) || subject.kind !== surface || !sameKeys(subject, SUBJECT_KEYS[surface])) {
    throw new MeasurementError(`is not of the ${surface} pages`)
  }
  for (const [name, digest] of Object.entries(subject)) {
    const valid =
      name === "build" ? isBuild(digest) : typeof digest === "string" && SHA256_PATTERN.test(digest)
    if (name !== "kind" && !valid) {
      throw new MeasurementError(`has an invalid ${name}`)
    }
  }
  if (
    !isRecord(producer) ||
    !sameKeys(producer, ["repository", "runId", "attempt", "commit", "tree"])
  ) {
    throw new MeasurementError("does not say which run made it")
  }
  if (typeof base !== "string" || !/^https?:\/\/127\.0\.0\.1:\d+$/.test(base)) {
    throw new MeasurementError("has an invalid address")
  }
  if (!isRecord(environment) || !isDeepStrictEqual(publicEnvironment(environment), environment)) {
    throw new MeasurementError("has an environment that is not one")
  }
  const own = surfacePlan(plan, surface)
  return {
    ...(value as MeasurementPart),
    rf1: samplesOf<Rf1Sample>(rf1, own.rf1, base, knownRf1),
    rf2: samplesOf<Rf2Sample>(rf2, own.rf2, base, knownRf2),
    rum: samplesOf<RumProof>(rum, rumScenarios(own), base, publicRum),
  }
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
  const plan = currentPlan(app)
  const names = SURFACES.map((surface) => `${surface}.json`)
  const found = existsSync(directory) ? readdirSync(directory) : []
  const more = found.filter((name) => !names.includes(name)).length
  if (more > 0) problems.push(`measurements: ${more} more than the expected files`)
  for (const surface of SURFACES) {
    const outputs = needs[JOBS[surface]]?.outputs ?? {}
    const label = `measurement of the ${surface} pages`
    try {
      const path = join(directory, `${surface}.json`)
      if (!existsSync(path)) throw new MeasurementError("is missing")
      const text = readFileSync(path, "utf8")
      if (sha256Digest(text) !== outputs["measurement-sha256"]) {
        throw new MeasurementError(`is not the one that the job ${JOBS[surface]} made`)
      }
      const part = parsePart(text, surface, plan)
      const { attempt, ...producer } = part.producer
      const { attempt: last, ...run } = current
      for (const key of ["repository", "runId", "commit", "tree"] as const) {
        if (producer[key] !== run[key]) throw new MeasurementError(`is of another ${key}`)
      }
      if (String(attempt) !== outputs.attempt || !(attempt >= 1 && attempt <= last)) {
        throw new MeasurementError("is of another attempt")
      }
      parts[surface] = part
    } catch (error) {
      problems.push(
        `${label} ${error instanceof MeasurementError ? "" : "cannot be read: "}${failureOf(error)}`
      )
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
    if (test.build !== real.build) problems.push("the two images say different builds")
  }

  const bases = {
    static: parts.static?.base ?? "",
    real: parts.real?.base ?? "",
    test: parts.test?.base ?? "",
  }
  const builds = {
    static: staticBuild(current.commit),
    real: real?.kind === "real" ? real.build : "",
    test: test?.kind === "test" ? test.build : "",
  }
  const rf1 = SURFACES.flatMap((surface) => parts[surface]?.rf1 ?? [])
  const rf2 = SURFACES.flatMap((surface) => parts[surface]?.rf2 ?? [])
  const rum = SURFACES.flatMap((surface) => parts[surface]?.rum ?? [])
  problems.push(...problemsOf({ plan, bases, builds, rf1, rf2, rum }))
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
  return { problems, report: reportOf({ context, plan, bases, rf1, rf2, rum, problems }) }
}

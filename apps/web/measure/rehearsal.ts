import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { runReleaseLifecycle } from "../../../scripts/release-e2e-lifecycle.mts"
import { collectSamples } from "./collect.ts"
import { currentPlan } from "./current-plan.ts"
import { type Bases, type Builds, problemsOf } from "./judge.ts"
import { reportOf } from "./report.ts"

const APP = resolve(import.meta.dirname, "..")
const git = (...args: string[]) => execFileSync("git", args, { cwd: APP, encoding: "utf8" }).trim()

type Lifecycle = Parameters<typeof runReleaseLifecycle>[0]
interface Rehearsal {
  readonly bases: Bases
  readonly out: string
  /** A test gives others, which need neither a browser nor a signal. */
  readonly collect?: typeof collectSamples
  readonly proc?: Lifecycle["proc"]
}

/**
 * Measures the servers and writes the report. A signal ends the sample that is being read, as in the CI:
 * its browser and its profile go away, nothing is written and the process ends with the code of the signal.
 */
export const rehearse = async ({
  bases,
  out,
  collect = collectSamples,
  proc,
}: Rehearsal): Promise<void> => {
  const plan = currentPlan()
  // The servers are of whoever started them, so there is nothing else to stop.
  const nothing = { stop: () => Promise.resolve() }
  const samples = await runReleaseLifecycle({
    createStack: () => Promise.resolve(nothing),
    run: (_, signal) => collect(plan, ({ surface, path }) => bases[surface] + path, signal),
    ...(proc ? { proc } : {}),
  })
  // Interrupted, and about to end with its code: a failure here would end it with another one.
  if (!samples) return
  const { rf1, rf2, rum, environment } = samples
  // Any build that starts the RUM: here nothing says which one each server has.
  const buildOf = (surface: keyof Builds) => {
    const build = rf1.find(({ id }) => id.startsWith(`${surface} `))?.page?.build
    return typeof build === "string" ? build : ""
  }
  const builds: Builds = {
    static: buildOf("static"),
    real: buildOf("real"),
    test: buildOf("test"),
  }
  const problems = problemsOf({ plan, bases, builds, rf1, rf2, rum })
  const context = {
    Commit: git("rev-parse", "HEAD") + (git("status", "--porcelain") ? " with local changes" : ""),
    Images: "none: a rehearsal on local servers",
    ...environment,
    Date: new Date().toISOString(),
  }
  const measurement = { context, plan, bases, rf1, rf2, rum, problems }
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, "measurement.json"), `${JSON.stringify(measurement, null, 2)}\n`)
  writeFileSync(join(out, "measurement.md"), reportOf(measurement))
  for (const problem of problems) console.error(problem)
  console.log(`${rf1.length} samples of RF1 and ${rf2.length} of RF2, ${problems.length} problems`)
  process.exitCode = problems.length === 0 ? 0 : 1
}

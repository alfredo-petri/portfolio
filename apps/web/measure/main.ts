// Rehearses RF1 and RF2 (Spec 005, section 7, CA-35 and CA-40) on servers of this machine that are
// already running. In the CI, scripts/release-measure.mts measures each surface in its own job.
// Guide: aicontext/testes.md.
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { collectSamples } from "./collect.ts"
import { currentPlan } from "./current-plan.ts"
import { type Bases, problemsOf } from "./judge.ts"
import { reportOf } from "./report.ts"

const APP = resolve(import.meta.dirname, "..")

const text = { type: "string", multiple: true } as const
const { values } = parseArgs({ options: { static: text, real: text, test: text, out: text } })
const required = (name: keyof typeof values): string => {
  const [value, ...others] = values[name] ?? []
  if (others.length > 0) throw new Error(`--${name} is repeated`)
  if (!value) throw new Error(`--${name} is required`)
  return value
}
/** Only a server of this machine: the measurement never leaves it. */
const base = (name: "static" | "real" | "test"): string => {
  const value = required(name)
  if (!/^https?:\/\/127\.0\.0\.1:\d+$/.test(value)) {
    throw new Error(`--${name} must be http(s)://127.0.0.1:<port>`)
  }
  return value
}

const bases: Bases = { static: base("static"), real: base("real"), test: base("test") }
const out = resolve(required("out"))
const git = (...args: string[]) => execFileSync("git", args, { cwd: APP, encoding: "utf8" }).trim()

const plan = currentPlan()
const { rf1, rf2, environment } = await collectSamples(
  plan,
  ({ surface, path }) => bases[surface] + path
)
const problems = problemsOf({ plan, bases, rf1, rf2 })
const context = {
  Commit: git("rev-parse", "HEAD") + (git("status", "--porcelain") ? " with local changes" : ""),
  Images: "none: a rehearsal on local servers",
  ...environment,
  Date: new Date().toISOString(),
}
const measurement = { context, plan, bases, rf1, rf2, problems }
mkdirSync(out, { recursive: true })
writeFileSync(join(out, "measurement.json"), `${JSON.stringify(measurement, null, 2)}\n`)
writeFileSync(join(out, "measurement.md"), reportOf(measurement))
for (const problem of problems) console.error(problem)
console.log(`${rf1.length} samples of RF1 and ${rf2.length} of RF2, ${problems.length} problems`)
process.exitCode = problems.length === 0 ? 0 : 1

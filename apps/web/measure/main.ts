// Measures RF1 and RF2 of the delivered pages (Spec 005, section 7, CA-35 and CA-40) on servers that
// are already running, and fails if any sample does not pass. Guide: aicontext/testes.md.
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { arch, cpus, platform, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { chromium } from "@playwright/test"

import { sitePages } from "../src/content/pages.ts"
import { readContent } from "../src/content/read.ts"
import { readTestContent } from "../src/test/test-content.ts"
import { LOOPBACK_ONLY } from "./browser.ts"
import { collectRf1 } from "./collect-rf1.ts"
import { collectRf2 } from "./collect-rf2.ts"
import { type Bases, problemsOf } from "./judge.ts"
import { planOf, RUNS, type Scenario } from "./plan.ts"
import { reportOf } from "./report.ts"
import type { Rf1Sample, Rf2Sample } from "./samples.ts"

const APP = resolve(import.meta.dirname, "..")

const text = { type: "string", multiple: true } as const
const { values } = parseArgs({
  options: {
    static: text,
    real: text,
    test: text,
    out: text,
    "real-digest": text,
    "test-digest": text,
  },
})
const optional = (name: keyof typeof values): string | undefined => {
  const [value, ...others] = values[name] ?? []
  if (others.length > 0) throw new Error(`--${name} is repeated`)
  return value
}
const required = (name: keyof typeof values): string => {
  const value = optional(name)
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
const images = {
  "Real image": optional("real-digest") ?? "not an image",
  "Test image": optional("test-digest") ?? "not an image",
}

const now = new Date()
const content = (file: string) => readFileSync(join(APP, "content", `${file}.json`), "utf8")
const site = readContent(
  {
    profile: content("profile"),
    experience: content("experience"),
    projects: content("projects"),
    site: content("site"),
  },
  now
)
const plan = planOf({ real: sitePages(site), test: sitePages(readTestContent(now)) })
const urlOf = ({ surface, path }: Scenario) => bases[surface] + path
const git = (...args: string[]) => execFileSync("git", args, { cwd: APP, encoding: "utf8" }).trim()

/** A failure is a sample that is missing, which the judge reports; the others still run. */
const attempt = async <T>(name: string, collect: () => Promise<T>): Promise<T[]> => {
  try {
    const sample = await collect()
    console.log(`measured ${name}`)
    return [sample]
  } catch (error) {
    console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

// One at a time, so that none competes with another for the processor.
const rf1: Rf1Sample[] = []
for (let run = 1; run <= RUNS; run++) {
  for (const scenario of plan.rf1) {
    const name = `RF1 ${scenario.id} run ${run}`
    rf1.push(...(await attempt(name, () => collectRf1(scenario.id, run, urlOf(scenario)))))
  }
}
const rf2: Rf2Sample[] = []
const browser = await chromium.launch({ args: [LOOPBACK_ONLY] })
const version = browser.version()
try {
  for (const scenario of plan.rf2) {
    const collect = () => collectRf2(browser, scenario.id, urlOf(scenario), scenario.theme)
    rf2.push(...(await attempt(`RF2 ${scenario.id}`, collect)))
  }
} finally {
  await browser.close()
}

const problems = problemsOf({ plan, bases, rf1, rf2 })
const context = {
  Commit: git("rev-parse", "HEAD") + (git("status", "--porcelain") ? " with local changes" : ""),
  ...images,
  Lighthouse: [...new Set(rf1.map(({ lighthouse }) => lighthouse))].join(", "),
  Chromium: version,
  Method: "mobile, simulated network, a new browser for each run",
  Machine: `${platform()} ${arch()}, ${cpus().length} × ${cpus()[0]?.model ?? "unknown"}, ${Math.round(totalmem() / 2 ** 30)} GiB, Node ${process.version}`,
  Date: now.toISOString(),
}
const measurement = { context, plan, bases, rf1, rf2, problems }
mkdirSync(out, { recursive: true })
writeFileSync(join(out, "measurement.json"), `${JSON.stringify(measurement, null, 2)}\n`)
writeFileSync(join(out, "measurement.md"), reportOf(measurement))
for (const problem of problems) console.error(problem)
console.log(`${rf1.length} samples of RF1 and ${rf2.length} of RF2, ${problems.length} problems`)
process.exitCode = problems.length === 0 ? 0 : 1

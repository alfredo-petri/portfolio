import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { CYCLES, expectedRunbook } from "./runbook-expected.ts"
import { rejectionsOf } from "./runbook-guards.ts"
import {
  classifiedOf,
  countsOf,
  FAILURES,
  sampleOf,
  scenarioNameOf,
  STEPS,
  type Classified,
  type Job,
  type MutantClass,
  type Scenario,
  type Shard,
  type Verdict,
} from "./runbook-mutants.ts"

// One line in the log of the CI for each proof of the sweep, and the check of all of them without
// Vitest: node --conditions=development src/testing/runbook-evidence.ts <log>... (aicontext/testes.md).
// A line has identifiers and numbers only, never what a scenario printed.

const PREFIX = "runbook-evidence"
export type Pass = "guard" | "sweep" | "near" | "every"

const digestOf = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 12)
const lineOf = (fields: Readonly<Record<string, string | number>>): string =>
  [PREFIX, ...Object.entries(fields).map(([name, value]) => `${name}=${value}`)].join(" ")
const partOf = ({ index, total }: Shard): string => `${index}/${total}`
const witnessOf = (scenario: Scenario): string => {
  const { hazard, failAt, failTool } = scenario
  const kind =
    failTool !== undefined
      ? "failTool"
      : failAt !== undefined
        ? "failAt"
        : hazard
          ? "hazard"
          : "step"
  return `${kind}:${digestOf(scenarioNameOf(scenario))}`
}
const setOf = (scenarios: readonly Scenario[]): string =>
  digestOf(scenarios.map(scenarioNameOf).sort().join("\n"))

export const headerOf = (guide: string, all: readonly Classified[], part: Shard): string =>
  lineOf({ part: partOf(part), guide: digestOf(guide), mutants: all.length })
// Asks the guard again, so that the line is what it answered in this machine.
export const guardEvidenceOf = ({ id, class: name, change }: Classified, part: Shard): string =>
  lineOf({
    ...{ part: partOf(part), pass: "guard", id, class: name },
    guards: (change.script === undefined ? [] : rejectionsOf(change.script)).join(",") || "none",
  })
export const evidenceOf = (
  { job, planned, ran, repeated, witness, byDeadline }: Verdict,
  pass: Exclude<Pass, "guard">,
  part: Shard
): string =>
  lineOf({
    ...{ part: partOf(part), pass, id: job.id, class: job.class },
    ...{ pairs: `${ran.length}/${planned.length}`, repeated, deadline: byDeadline ? "yes" : "no" },
    // For a survivor, what it owed and what it went through.
    ...(witness === null
      ? { set: `${setOf(ran)}/${setOf(planned)}` }
      : { witness: witnessOf(witness.scenario) }),
  })

export type EvidenceReport = {
  problems: string[]
  // Told only because a block did not end, twice. Somebody has to look at each one before the merge.
  deadlines: string[]
  counts: Record<MutantClass, number> & { sample: number; parts: number }
}
type Line = Readonly<Record<string, string>>

// Compares the lines with the mutants of the guide in this checkout, classified again here.
export const evidenceProblems = (
  guide: string,
  log: string,
  all: readonly Classified[] = classifiedOf(guide)
): EvidenceReport => {
  const problems: string[] = []
  const deadlines: string[] = []
  const lines: Line[] = [...log.matchAll(/\brunbook-evidence((?: [a-z]+=\S+)+)/g)].map(
    ([, fields]) =>
      Object.fromEntries(
        fields!
          .trim()
          .split(" ")
          .map((field) => [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)])
      )
  )
  const known = new Set([...STEPS, ...FAILURES].map(witnessOf))
  // How many tools a block uses is only known when it runs.
  const cycle = CYCLES[0]!
  for (const { id } of expectedRunbook(cycle)) {
    for (let failTool = 0; failTool < 1_000; failTool += 1) {
      known.add(witnessOf({ cycle, id, failTool }))
    }
  }

  const totals = new Set(lines.map(({ part }) => part?.split("/")[1]))
  if (totals.size !== 1) problems.push(`the lines are of ${totals.size} divisions`)
  const total = Number([...totals][0] ?? 0)
  for (let index = 1; index <= total; index += 1) {
    const headers = lines.filter((line) => line.guide && line.part === `${index}/${total}`)
    if (headers.length !== 1) problems.push(`part ${index} has ${headers.length} headers`)
    for (const { guide: seen, mutants } of headers) {
      if (seen !== digestOf(guide)) problems.push(`part ${index} ran another guide`)
      if (mutants !== String(all.length)) problems.push(`part ${index} had ${mutants} mutants`)
    }
  }

  const byKey = new Map<string, Line[]>()
  for (const line of lines) {
    if (line.guide) continue
    const key = `${line.pass} ${line.id}`
    byKey.set(key, [...(byKey.get(key) ?? []), line])
  }
  const check = (pass: Pass, list: readonly Classified[]): void => {
    for (const { id, class: name, label, guards } of list) {
      const own = byKey.get(`${pass} ${id}`) ?? []
      byKey.delete(`${pass} ${id}`)
      const fail = (text: string): void => void problems.push(`${id} ${pass}: ${text}`)
      if (own.length !== 1) {
        fail(`has ${own.length} lines`)
        continue
      }
      const line = own[0]!
      if (line.class !== name) fail(`class ${line.class}, not ${name}`)
      if (pass === "guard") {
        if (line.guards !== guards.join(",")) fail(`guards ${line.guards}`)
        continue
      }
      const [ran = 0, planned = 0] = (line.pairs ?? "").split("/").map(Number)
      if (!(ran > 0 && ran <= planned)) fail(`pairs ${line.pairs}`)
      if (name === "harmful") {
        if (!known.has(line.witness ?? "")) fail(`witness ${line.witness}`)
      } else {
        const [seen, owed] = (line.set ?? "").split("/")
        if (ran !== planned || !seen || seen !== owed) fail(`pairs ${line.pairs}, set ${line.set}`)
        if (line.witness) fail(`witness ${line.witness}`)
      }
      if (line.deadline !== "no") {
        deadlines.push(`${id} ${pass}, part ${line.part}: ${label}`)
      }
    }
  }
  const of = (name: MutantClass): Classified[] => all.filter((one) => one.class === name)
  const sample = sampleOf(all)
  check("guard", of("structural"))
  check("sweep", [...of("harmful"), ...of("equivalent")])
  check("near", sample)
  check("every", sample)
  for (const key of byKey.keys()) problems.push(`${key}: nobody asked for it`)
  const counts = { ...countsOf(all), sample: sample.length, parts: total }
  return { problems, deadlines, counts }
}

if (import.meta.main) {
  const guide = readFileSync(
    fileURLToPath(new URL("../../../../aicontext/infraestrutura.md", import.meta.url)),
    "utf8"
  )
  const log = process.argv.slice(2).map((path) => readFileSync(path, "utf8"))
  const { problems, deadlines, counts } = evidenceProblems(guide, log.join("\n"))
  console.log(
    Object.entries(counts)
      .map(([name, count]) => `${name}: ${count}`)
      .join(", ")
  )
  for (const text of problems) console.log(`PROBLEM ${text}`)
  for (const text of deadlines) console.log(`ONLY BY THE DEADLINE ${text}`)
  process.exitCode = problems.length > 0 ? 1 : deadlines.length > 0 ? 2 : 0
}

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { CYCLES, expectedRunbook } from "./runbook-expected.ts"
import { rejectionsOf } from "./runbook-guards.ts"
import {
  countsOf,
  everyScenarioOf,
  jobsOf,
  sampleOf,
  scenarioNameOf,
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
const STEP_IDS = expectedRunbook(CYCLES[0]!).map(({ id }) => id)
// The kind, the restoration, the step and which one of its kind, all of them counted from 1. A hazard
// has a digest of its name instead, and zero is the scenario that only watches the tools.
const witnessOf = ({ cycle, id, hazard, failAt, failTool }: Scenario): string => {
  const place = `${CYCLES.indexOf(cycle) + 1}/${STEP_IDS.indexOf(id) + 1}`
  if (failTool !== undefined) return `failTool/${place}/${failTool}`
  if (failAt !== undefined) return `failAt/${place}/${failAt}`
  return hazard ? `hazard/${place}/${digestOf(hazard.id)}` : `step/${place}`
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
  // Told only because a block did not end, twice. The test of the part fails, and somebody has to look
  // at each one.
  deadlines: string[]
  counts: Record<MutantClass, number> & { sample: number; parts: number }
}
// Without the uses of the file tools, which only a rehearsal counts.
const UNTOLD = { tools: new Map(STEP_IDS.map((id): [string, string[]] => [id, []])) }
export const provableOf = (guide: string): Job[] => jobsOf(guide, UNTOLD)

// Every field, in this order and in this form. Six digits are more than any count has.
const COUNT = String.raw`[1-9]\d{0,5}`
const PART = String.raw`part=(?<index>[1-9]\d{0,2})/(?<total>[1-9]\d{0,2})`
const ID = "id=(?<id>[0-9a-f]{12})"
const WITNESS = String.raw`step/[12]/\d{1,2}|hazard/[12]/\d{1,2}/[0-9a-f]{12}|fail(?:At|Tool)/[12]/\d{1,2}/(?:0|${COUNT})`
const FORMS = [
  `${PART} guide=(?<guide>[0-9a-f]{12}) mutants=(?<mutants>${COUNT})`,
  `${PART} pass=(?<pass>guard) ${ID} class=(?<name>structural) guards=(?<guards>[a-z]+(?:,[a-z]+)*)`,
  `${PART} pass=(?<pass>sweep|near|every) ${ID} class=(?<name>harmful|equivalent) ` +
    `pairs=(?<ran>${COUNT})/(?<planned>${COUNT}) repeated=(?<repeated>0|${COUNT}) deadline=(?<deadline>yes|no) ` +
    `(?:witness=(?<witness>${WITNESS})|set=(?<done>[0-9a-f]{12})/(?<owed>[0-9a-f]{12}))`,
].map((form) => new RegExp(`^${form}$`))
// GitHub writes the time before each line, and gh also the job and the step.
const LOGGED =
  /^\uFEFF?(?:[^\t]*\t[^\t]*\t)?\uFEFF?(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z )?runbook-evidence (.*)$/

type Line = Readonly<Record<string, string | undefined>> & { part: string }
const linesOf = (log: string, refuse: (problem: string) => void): Line[] =>
  log.split(/\r?\n|\r$/).flatMap((text, at) => {
    if (!text.includes(`${PREFIX} `)) return []
    const fields = LOGGED.exec(text)?.[1] ?? ""
    const groups = FORMS.map((form) => form.exec(fields)?.groups).find((found) => found)
    if (!groups) {
      refuse(`line ${at + 1} of the log is malformed`)
      return []
    }
    const part = `${groups.index}/${groups.total}`
    if (Number(groups.index) > Number(groups.total)) {
      refuse(`line ${at + 1} of the log is of the part ${part}`)
      return []
    }
    return [{ ...groups, part }]
  })

// Compares the lines with the mutants of the guide in this checkout, classified again here. What it
// proves and what it cannot know is in aicontext/testes.md.
export const evidenceProblems = (
  guide: string,
  log: string,
  all: readonly Job[] = provableOf(guide)
): EvidenceReport => {
  const problems: string[] = []
  const deadlines: string[] = []
  const lines = linesOf(log, (problem) => problems.push(problem))

  // The division, with one header for each part: a number of the log alone never decides a loop.
  const headers = lines.filter((line) => line.guide !== undefined)
  const proofs = lines.filter((line) => line.guide === undefined)
  const totals = [...new Set(lines.map(({ total }) => Number(total)))]
  if (totals.length === 0) problems.push("the log has no evidence")
  if (totals.length > 1) problems.push(`the lines are of ${totals.length} divisions`)
  const parts = totals.length === 1 ? totals[0]! : 0
  for (let index = 1; index <= parts; index += 1) {
    const part = `${index}/${parts}`
    const own = headers.filter((line) => line.part === part)
    if (own.length !== 1) problems.push(`part ${part} has ${own.length} headers`)
    for (const { guide: seen, mutants } of own) {
      if (seen !== digestOf(guide)) problems.push(`part ${part} ran another guide`)
      if (mutants !== String(all.length)) problems.push(`part ${part} had ${mutants} mutants`)
    }
  }

  const byKey = new Map<string, Line[]>()
  for (const line of proofs) {
    const key = `${line.pass} ${line.id}`
    byKey.set(key, [...(byKey.get(key) ?? []), line])
  }
  const partOfMutant = new Map<string, string>()
  // The same scenarios reach every mistake of one function or block, so their lines agree in how many
  // there are and in which ones, tools included.
  const plans = new Map<string, string>()
  const sets = new Map<string, string>()
  const agrees = (seen: Map<string, string>, scope: string, value: string): boolean => {
    if (!seen.has(scope)) seen.set(scope, value)
    return seen.get(scope) === value
  }
  const scenarios = new Map<string, readonly Scenario[]>()
  const witnesses = new Map<string, ReadonlySet<string>>()

  const checkRun = (pass: Pass, job: Job, line: Line, fail: (text: string) => void): void => {
    const [ran, planned, repeated] = [line.ran, line.planned, line.repeated].map(Number) as [
      number,
      number,
      number,
    ]
    const isWide = pass === "every" && job.name !== undefined
    // A function may have the name of a step.
    const own = job.name === undefined ? `block ${job.step}` : `function ${job.place}`
    const scope = isWide ? "the script" : own
    if (!scenarios.has(scope)) {
      scenarios.set(scope, isWide ? everyScenarioOf(job, UNTOLD) : job.scenarios)
      witnesses.set(scope, new Set(scenarios.get(scope)!.map(witnessOf)))
    }
    const known = scenarios.get(scope)!
    if (ran > planned || planned < known.length) fail(`pairs ${ran}/${planned}`)
    if (!agrees(plans, scope, String(planned))) fail(`${planned} planned, unlike the others`)
    if (repeated > ran) fail(`repeated ${repeated} of ${ran}`)
    if (line.deadline === "yes") {
      if (repeated === 0 || line.witness === undefined) fail("deadline without a repetition")
      else deadlines.push(`${job.id} ${pass}, part ${line.part}: ${job.label}`)
    }
    if (job.class === "equivalent") {
      if (line.witness !== undefined) return fail(`has a witness, ${line.witness}`)
      if (ran !== planned) fail(`did not finish, ${ran}/${planned}`)
      if (line.done !== line.owed) fail(`set ${line.done}, not ${line.owed}`)
      if (!agrees(sets, scope, line.owed!)) fail("another set of scenarios than the others")
      return
    }
    if (line.witness === undefined) return fail("has no witness")
    const [kind, , step, number] = line.witness.split("/")
    // A use of a tool is only known by its step, and by the scenarios that the plan has besides ours.
    const isTool =
      kind === "failTool" &&
      line.witness.startsWith("failTool/1/") &&
      Number(number) > 0 &&
      Number(number) <= planned - known.length &&
      known.some(({ id }) => STEP_IDS.indexOf(id) + 1 === Number(step))
    if (!isTool && !witnesses.get(scope)!.has(line.witness)) fail(`witness ${line.witness}`)
  }

  const check = (pass: Pass, list: readonly Job[]): void => {
    list.forEach((job, at) => {
      const key = `${pass} ${job.id}`
      const own = byKey.get(key) ?? []
      byKey.delete(key)
      const fail = (text: string): void => void problems.push(`${job.id} ${pass}: ${text}`)
      if (own.length !== 1) return fail(`has ${own.length} lines`)
      const line = own[0]!
      if (line.name !== job.class) return fail(`class ${line.name}, not ${job.class}`)
      if (pass === "guard") {
        // These are divided by position, and the others by costs that only a rehearsal knows.
        const part = `${(at % Number(line.total)) + 1}/${line.total}`
        if (line.part !== part) fail(`part ${line.part}, and it belongs to ${part}`)
        if (line.guards !== job.guards.join(",")) fail(`guards ${line.guards}`)
        return
      }
      if (pass === "near") partOfMutant.set(job.id, line.part)
      if (pass === "every" && partOfMutant.get(job.id) !== line.part) {
        fail("not in the same part as the near pass")
      }
      checkRun(pass, job, line, fail)
    })
  }
  const of = (name: MutantClass): Job[] => all.filter((one) => one.class === name)
  const sample = sampleOf(all)
  check("guard", of("structural"))
  check("sweep", [...of("harmful"), ...of("equivalent")])
  check("near", sample)
  check("every", sample)
  for (const key of byKey.keys()) problems.push(`${key}: nobody asked for it`)
  const counts = { ...countsOf(all), sample: sample.length, parts }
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

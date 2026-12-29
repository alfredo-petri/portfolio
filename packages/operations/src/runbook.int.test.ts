import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  countsOf,
  describeVerdict,
  everyScenarioOf,
  FAILURES,
  inParallel,
  isExpected,
  isFullSweep,
  jobsOf,
  oneIn,
  placesOf,
  reachOf,
  runMutants,
  runScenario,
  scriptOf,
  shardFrom,
  shardOf,
  STEPS,
  subsetOf,
  textOf,
  toolScenariosOf,
  unprovenExcuses,
  type Job,
  type MutantClass,
  type Scenario,
  type Verdict,
} from "./testing/runbook-mutants.ts"
import { blockOf, readRunbook, rehearse, type Rehearsal } from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
const TIMEOUT = 600_000
// Proves the shortcuts of the sweep, which takes much longer. Only the CI sets it, in every part
// (aicontext/testes.md).
const IS_COMPLETE = process.env.PORTFOLIO_RUNBOOK_MUTANTS === "all"
const COMPLETE_TIMEOUT = 7_200_000

// Takes minutes, so it stays out of the unit suite: thousands of wrong versions of the guide, each one
// run like the right one in runbook.test.ts, for two restorations in a row. The class of each one is
// decided before it runs, and runbook-classes.test.ts proves the structural ones by the text alone.
describe("mistakes in the restoration runbook (Spec 004, 8.2)", () => {
  let rehearsal: Rehearsal
  const { sh } = readRunbook(guide)
  let jobs: Job[]
  let every: Scenario[]
  const of = (name: MutantClass): Job[] => jobs.filter((job) => job.class === name)
  const shard = shardFrom(process.env)
  const say = (text: string): void => {
    process.stderr.write(`runbook mutants, part ${shard.index} of ${shard.total}: ${text}\n`)
  }
  // At once, because a part that the deadline of the job stops reports nothing at the end.
  const onVerdict = (verdict: Verdict): void => {
    if (!isExpected(verdict)) say(`UNEXPECTED ${describeVerdict(verdict)}`)
    else if (verdict.byDeadline) say(describeVerdict(verdict))
  }
  const unexpected = (verdicts: readonly Verdict[]): string[] =>
    verdicts
      .filter((verdict) => !isExpected(verdict))
      .map(describeVerdict)
      .sort()
  const runsOf = (verdicts: readonly Verdict[]): number =>
    verdicts.reduce((total, { runs }) => total + runs, 0)
  beforeAll(async () => {
    rehearsal = await rehearse(guide)
    every = [...STEPS, ...toolScenariosOf(rehearsal), ...FAILURES]
    jobs = jobsOf(guide, rehearsal)
    const { structural, harmful, equivalent } = countsOf(jobs)
    say(
      `${jobs.length} in all: ${structural} structural, ${harmful} harmful, ${equivalent} equivalent`
    )
  }, TIMEOUT)
  afterAll(() => rehearsal?.dispose())

  it(
    "accepts the text without a mistake, written as the mutants are",
    async () => {
      const problems: string[] = []
      const script = scriptOf(textOf(sh[0]!))
      await inParallel(every, async (scenario) => {
        const block = textOf(sh[blockOf(scenario.id)]!)
        problems.push(...(await runScenario(rehearsal, scenario, { script, block })))
      })
      expect(problems).toEqual([])
      expect(FAILURES.length).toBeGreaterThan(500)
    },
    TIMEOUT
  )

  // A mutant only runs the scenarios that reach its function, found by the text. What each scenario
  // really runs, also through a trap, a variable or an argument, must be among them.
  it.runIf(shard.index === 1)(
    "knows every function that each scenario runs",
    async () => {
      const reach = reachOf(guide)
      const missed: string[] = []
      const ran = new Set<string>()
      await inParallel([...STEPS, ...FAILURES], async ({ cycle, id, hazard, failAt }) => {
        if (id === "script") return
        for (const name of await rehearsal.trace(id, hazard, cycle, failAt)) {
          ran.add(name)
          if (reach.distance(id, name) === null) missed.push(`${id} runs ${name}`)
        }
      })
      expect([...new Set(missed)]).toEqual([])
      expect(reach.names.filter((name) => !ran.has(name))).toEqual([])
    },
    TIMEOUT
  )

  it("leaves no mutant out when the work is divided", () => {
    const ids = (list: readonly Job[]): string[] => list.map(({ id }) => id).sort()
    expect(new Set(ids(jobs)).size).toBe(jobs.length)
    expect(ids([...of("structural"), ...of("harmful"), ...of("equivalent")])).toEqual(ids(jobs))
    for (const total of [1, 2, 3, 4, 7, 16]) {
      const parts = Array.from({ length: total }, (_, at) =>
        shardFrom({
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: String(at + 1),
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: String(total),
        })
      )
      for (const list of [of("harmful"), of("equivalent")]) {
        expect(ids(parts.flatMap((part) => shardOf(list, part)))).toEqual(ids(list))
      }
    }
    expect(shardOf(jobs, shardFrom({}))).toEqual(jobs)
    for (const [index, total] of [
      ["0", "2"],
      ["3", "2"],
      ["1", undefined],
      [undefined, "2"],
      ["", ""],
      ["1.5", "2"],
      ["one", "2"],
    ]) {
      const env = {
        PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: index,
        PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: total,
      }
      expect(() => shardFrom(env), `${index} of ${total}`).toThrow("must be from 1 to")
    }
  })

  it(
    "sees every removal, exchange and change of order",
    async () => {
      const harmful = of("harmful")
      const mine = shardOf(isFullSweep(process.env) ? harmful : subsetOf(harmful), shard)
      const verdicts = await runMutants(rehearsal, mine, { onVerdict })
      const byDeadline = verdicts.filter((verdict) => verdict.byDeadline)
      say(
        `harmful: ${mine.length} of ${harmful.length} in ${runsOf(verdicts)} runs, survived: ${unexpected(verdicts).length}, only by the deadline: ${byDeadline.length}`
      )
      expect(verdicts).toHaveLength(mine.length)
      expect(unexpected(verdicts)).toEqual([])
      if (!isFullSweep(process.env)) {
        // The local sample runs every function and every block; the CI runs the complete sweep.
        expect([...new Set(mine.map(({ place }) => place))].sort()).toEqual(placesOf(guide))
      }
      expect(unprovenExcuses(jobs)).toEqual([])
      expect(harmful.length).toBeGreaterThan(2_000)
    },
    TIMEOUT
  )

  const everyOf = (job: Job): readonly Scenario[] => everyScenarioOf(job, rehearsal)

  it("covers every function and every block when a local run takes only the sample", () => {
    const subset = subsetOf(of("harmful"))
    expect([...new Set(subset.map(({ place }) => place))].sort()).toEqual(placesOf(guide))
    // No block or function is left without any mutant at all, and the subset is deterministic.
    expect(new Set(subset.map(({ id }) => id)).size).toBe(subset.length)
    expect(subset).toEqual(subsetOf(of("harmful")))
  })
  it.runIf(IS_COMPLETE)(
    "finds no scenario that tells a harmless mutant from the right version",
    async () => {
      const mine = shardOf(of("equivalent"), shard)
      const pairs = mine.reduce((total, { scenarios }) => total + scenarios.length, 0)
      const verdicts = await runMutants(rehearsal, mine, { onVerdict })
      say(
        `equivalent: ${mine.length} of ${of("equivalent").length} in ${runsOf(verdicts)} of ${pairs} runs, told: ${unexpected(verdicts).length}`
      )
      expect(unexpected(verdicts)).toEqual([])
      expect([verdicts.length, runsOf(verdicts)]).toEqual([mine.length, pairs])
    },
    COMPLETE_TIMEOUT
  )

  it.runIf(IS_COMPLETE)(
    "gives the same verdict with every scenario as with the ones that reach the function",
    async () => {
      // One in each 20 of those that run, told or not. The structural ones do not count, or the
      // sample would be smaller than it says.
      const chosen = [...oneIn(20, of("harmful")), ...oneIn(20, of("equivalent"))]
      const sample = shardOf(chosen, shard)
      const near = await runMutants(rehearsal, sample)
      const all = await runMutants(rehearsal, sample, {
        scenariosOf: (job) => [...everyOf(job)].reverse(),
      })
      const byId = new Map(all.map((verdict) => [verdict.job.id, verdict]))
      const different = near.flatMap((one) => {
        const other = byId.get(one.job.id)!
        return (one.witness === null) === (other.witness === null)
          ? []
          : [`${describeVerdict(one)} | with every scenario: ${describeVerdict(other)}`]
      })
      say(
        `sample: ${sample.length} of ${chosen.length} in ${runsOf(near)} and ${runsOf(all)} runs, survived: ${near.filter(({ witness }) => witness === null).length}, different: ${different.length}`
      )
      for (const text of different) say(`UNEXPECTED ${text}`)
      expect(different.sort()).toEqual([])
      expect(byId.size).toBe(sample.length)
    },
    COMPLETE_TIMEOUT
  )
})

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { evidenceOf, guardEvidenceOf, headerOf, type Pass } from "./testing/runbook-evidence.ts"
import {
  COMPLETE_TIMEOUT,
  countsOf,
  describeVerdict,
  everyScenarioOf,
  FAILURES,
  inParallel,
  isExpected,
  isFullSweep,
  jobsOf,
  placesOf,
  reachOf,
  runMutants,
  runScenario,
  sampleProblemsOf,
  scriptOf,
  shardFrom,
  sharesOf,
  STEPS,
  subsetOf,
  sweepTimeoutOf,
  textOf,
  TIMEOUT,
  toolScenariosOf,
  TRACED,
  unprovenExcuses,
  type Job,
  type MutantClass,
  type Scenario,
  type Share,
  type Verdict,
} from "./testing/runbook-mutants.ts"
import { blockOf, readRunbook, rehearse, type Rehearsal } from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
// Proves the shortcuts of the sweep, which takes much longer. Only the CI sets it, in every part
// (aicontext/testes.md).
const IS_COMPLETE = process.env.PORTFOLIO_RUNBOOK_MUTANTS === "all"

// Takes minutes, so it stays out of the unit suite: thousands of wrong versions of the guide, each one
// run like the right one in runbook.test.ts, for two restorations in a row. The class of each one is
// decided before it runs, and runbook-classes.test.ts proves the structural ones by the text alone.
describe("mistakes in the restoration runbook (Spec 004, 8.2)", () => {
  let rehearsal: Rehearsal
  const { sh } = readRunbook(guide)
  let jobs: Job[]
  let every: Scenario[]
  let share: Share
  const of = (name: MutantClass): Job[] => jobs.filter((job) => job.class === name)
  const shard = shardFrom(process.env)
  const say = (text: string): void => {
    process.stderr.write(`runbook mutants, part ${shard.index} of ${shard.total}: ${text}\n`)
  }
  // One line for each proof, which runbook-evidence.ts checks in the log without this test.
  const prove = (line: string): void => {
    if (IS_COMPLETE) process.stderr.write(`${line}\n`)
  }
  // At once, because a part that the deadline of the job stops reports nothing at the end.
  const reportOf =
    (pass: Exclude<Pass, "guard">) =>
    (verdict: Verdict): void => {
      prove(evidenceOf(verdict, pass, shard))
      if (!isExpected(verdict)) say(`UNEXPECTED ${pass}: ${describeVerdict(verdict)}`)
      else if (verdict.byDeadline) say(`${pass}: ${describeVerdict(verdict)}`)
    }
  const unexpected = (verdicts: readonly Verdict[]): string[] =>
    verdicts
      .filter((verdict) => !isExpected(verdict))
      .map(describeVerdict)
      .sort()
  const everyOf = (job: Job): readonly Scenario[] => everyScenarioOf(job, rehearsal)
  const runsOf = (verdicts: readonly Verdict[]): number =>
    verdicts.reduce((total, { ran }) => total + ran.length, 0)
  // What a scenario costs in the CI, to divide the sweep again. The second time of a scenario that did
  // not end takes time and is not another pair.
  const costOf = (verdicts: readonly Verdict[], since: number): string => {
    const repeated = verdicts.reduce((total, one) => total + one.repeated, 0)
    return `${runsOf(verdicts)} runs (${repeated} repeated after a deadline) in ${secondsFrom(since)}`
  }
  const secondsFrom = (since: number): string =>
    `${((performance.now() - since) / 1000).toFixed(1)} s`
  beforeAll(async () => {
    const since = performance.now()
    rehearsal = await rehearse(guide)
    every = [...STEPS, ...toolScenariosOf(rehearsal), ...FAILURES]
    jobs = jobsOf(guide, rehearsal)
    const { structural, harmful, equivalent } = countsOf(jobs)
    say(
      `${jobs.length} in all: ${structural} structural, ${harmful} harmful, ${equivalent} equivalent`
    )
    const shares = sharesOf(jobs, everyOf, shard.total)
    share = shares[shard.index - 1]!
    const all = shares.reduce((total, { load }) => total + load, 0)
    prove(headerOf(guide, jobs, shard))
    say(`expected load: ${share.load} of ${all} scenarios; rehearsal in ${secondsFrom(since)}`)
  }, TIMEOUT)
  afterAll(() => rehearsal?.dispose())

  it(
    "accepts the text without a mistake, written as the mutants are",
    async () => {
      const since = performance.now()
      const problems: string[] = []
      const script = scriptOf(textOf(sh[0]!))
      await inParallel(every, async (scenario) => {
        const block = textOf(sh[blockOf(scenario.id)]!)
        problems.push(...(await runScenario(rehearsal, scenario, { script, block })))
      })
      say(`right text: ${every.length} runs in ${secondsFrom(since)}`)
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
      const since = performance.now()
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
      say(`trace: ${TRACED} runs in ${secondsFrom(since)}`)
      expect([...new Set(missed)]).toEqual([])
      expect(reach.names.filter((name) => !ran.has(name))).toEqual([])
    },
    TIMEOUT
  )

  it("leaves no mutant out when the work is divided", () => {
    const ids = (list: readonly Job[]): string[] => list.map(({ id }) => id).sort()
    expect(new Set(ids(jobs)).size).toBe(jobs.length)
    expect(ids([...of("structural"), ...of("harmful"), ...of("equivalent")])).toEqual(ids(jobs))
    for (const total of [1, 2, 3, 4, 7, 8, 16]) {
      const shares = sharesOf(jobs, everyOf, total)
      for (let index = 1; index <= total; index += 1) {
        const env = {
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: String(index),
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: String(total),
        }
        expect(shardFrom(env)).toEqual({ index, total })
      }
      expect(shares).toHaveLength(total)
      expect(ids(shares.flatMap((one) => one.structural))).toEqual(ids(of("structural")))
      expect(ids(shares.flatMap((one) => one.harmful))).toEqual(ids(of("harmful")))
      expect(ids(shares.flatMap((one) => one.equivalent))).toEqual(ids(of("equivalent")))
    }
    expect(shardFrom({})).toEqual({ index: 1, total: 1 })
    for (const job of share.structural) prove(guardEvidenceOf(job, shard))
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
      const mine = isFullSweep(process.env) ? share.harmful : subsetOf(harmful)
      const since = performance.now()
      const verdicts = await runMutants(rehearsal, mine, { onVerdict: reportOf("sweep") })
      const byDeadline = verdicts.filter((verdict) => verdict.byDeadline)
      say(
        `harmful: ${mine.length} of ${harmful.length} in ${costOf(verdicts, since)}, survived: ${unexpected(verdicts).length}, only by the deadline: ${byDeadline.length}`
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
    sweepTimeoutOf(process.env)
  )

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
      const mine = share.equivalent
      const since = performance.now()
      const pairs = mine.reduce((total, { scenarios }) => total + scenarios.length, 0)
      const verdicts = await runMutants(rehearsal, mine, { onVerdict: reportOf("sweep") })
      say(
        `equivalent: ${mine.length} of ${of("equivalent").length} for ${pairs} pairs, ${costOf(verdicts, since)}, told: ${unexpected(verdicts).length}`
      )
      expect(unexpected(verdicts)).toEqual([])
      expect(pairs).toBeGreaterThan(0)
      expect([verdicts.length, runsOf(verdicts)]).toEqual([mine.length, pairs])
    },
    COMPLETE_TIMEOUT
  )

  it.runIf(IS_COMPLETE)(
    "gives the same verdict with every scenario as with the ones that reach the function",
    async () => {
      const { sample } = share
      let since = performance.now()
      const near = await runMutants(rehearsal, sample, { onVerdict: reportOf("near") })
      const nearCost = costOf(near, since)
      since = performance.now()
      const all = await runMutants(rehearsal, sample, {
        scenariosOf: (job) => [...everyOf(job)].reverse(),
        onVerdict: reportOf("every"),
      })
      const problems = sampleProblemsOf(sample, near, all)
      const { harmful, equivalent } = countsOf(sample)
      say(
        `sample: ${harmful} harmful and ${equivalent} equivalent, near: ${nearCost}, every: ${costOf(all, since)}, problems: ${problems.length}`
      )
      expect(sample.length).toBeGreaterThan(0)
      expect(problems).toEqual([])
    },
    COMPLETE_TIMEOUT
  )
})

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  everyScenarioOf,
  FAILURES,
  HARMLESS,
  harmlessRuleOf,
  inParallel,
  isFullSweep,
  placesOf,
  subsetOf,
  jobsOf,
  reachOf,
  runMutants,
  runScenario,
  scriptOf,
  shardFrom,
  shardOf,
  STEPS,
  textOf,
  toolScenariosOf,
  type Job,
  type Scenario,
} from "./testing/runbook-mutants.ts"
import { blockOf, readRunbook, rehearse, type Rehearsal } from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
const TIMEOUT = 600_000
// Proves the shortcuts of the ordinary run, which takes much longer. The operator guide of the tests
// (aicontext/testes.md) says when to run it.
const IS_COMPLETE = process.env.PORTFOLIO_RUNBOOK_MUTANTS === "all"
const COMPLETE_TIMEOUT = 7_200_000

// Takes minutes, so it stays out of the unit suite: thousands of wrong versions of the guide, each one
// run like the right one in runbook.test.ts, for two restorations in a row.
describe("mistakes in the restoration runbook (Spec 004, 8.2)", () => {
  let rehearsal: Rehearsal
  const { sh } = readRunbook(guide)
  let jobs: Job[]
  let harmful: Job[]
  let harmless: Job[]
  let every: Scenario[]
  let selected: Job[]
  beforeAll(async () => {
    rehearsal = await rehearse(guide)
    every = [...STEPS, ...toolScenariosOf(rehearsal), ...FAILURES]
    jobs = jobsOf(guide, rehearsal)
    harmful = jobs.filter(({ mutant }) => harmlessRuleOf(mutant.label) === undefined)
    harmless = jobs.filter(({ mutant }) => harmlessRuleOf(mutant.label) !== undefined)
    selected = isFullSweep(process.env) ? jobs : subsetOf(harmful)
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
  it.runIf(shardFrom(process.env).index === 1)(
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
    for (const total of [1, 2, 3, 4, 7, 16]) {
      const parts = Array.from({ length: total }, (_, at) => {
        const env = {
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: String(at + 1),
          PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: String(total),
        }
        return shardOf(harmful, shardFrom(env))
      })
      const labels = parts.flat().map(({ mutant }) => mutant.text)
      expect(labels).toHaveLength(harmful.length)
      expect(new Set(labels)).toEqual(new Set(harmful.map(({ mutant }) => mutant.text)))
    }
    expect(shardOf(harmful, shardFrom({}))).toEqual(harmful)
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
      const shard = shardFrom(process.env)
      const mine = shardOf(isFullSweep(process.env) ? harmful : selected, shard)
      const { survived, runs, byDeadline } = await runMutants(rehearsal, mine)
      process.stderr.write(
        `runbook mutants: part ${shard.index} of ${shard.total}, ${mine.length} of ${harmful.length} in ${runs} runs, survived: ${survived.length}, only by the deadline: ${byDeadline.length}, harmless: ${harmless.length}\n`
      )
      expect(survived.sort()).toEqual([])
      if (!isFullSweep(process.env)) {
        // The subset of the PR runs every function and every block; the complete sweep is in the guide.
        expect([...new Set(selected.map(({ place }) => place))].sort()).toEqual(placesOf(guide))
      }
      // A rule about a line that is no longer there would hide the next one that looks like it.
      const labels = harmless.map(({ mutant }) => mutant.label)
      const unused = HARMLESS.flatMap(({ like, labels: named = [] }) => [
        ...(like === undefined || labels.some((label) => like.test(label)) ? [] : [String(like)]),
        ...named.filter((label) => !labels.includes(label)),
      ])
      expect(unused).toEqual([])
      expect(harmful.length).toBeGreaterThan(2_000)
    },
    TIMEOUT
  )

  const everyOf = (job: Job): readonly Scenario[] => everyScenarioOf(job, rehearsal)

  it("covers every function and every block when the CI takes only the subset", () => {
    const subset = subsetOf(harmful)
    expect([...new Set(subset.map(({ place }) => place))].sort()).toEqual(placesOf(guide))
    // No block or function is left without any mutant at all, and the subset is deterministic.
    expect(new Set(subset.map(({ mutant }) => mutant.label)).size).toBe(subset.length)
    expect(subset.map(({ mutant }) => mutant.label)).toEqual(
      subsetOf(harmful).map(({ mutant }) => mutant.label)
    )
  })
  it.runIf(IS_COMPLETE)(
    "finds no scenario that tells a harmless mutant from the right version",
    async () => {
      const mine = shardOf(harmless, shardFrom(process.env))
      const { survived } = await runMutants(rehearsal, mine)
      const told = mine.map(({ mutant }) => mutant.label).filter((one) => !survived.includes(one))
      expect(told).toEqual([])
    },
    COMPLETE_TIMEOUT
  )

  it.runIf(IS_COMPLETE)(
    "gives the same verdict with every scenario as with the ones that reach the function",
    async () => {
      // One mutant in each 20, of every kind and function, told or not.
      const chosen = jobs.filter((_, at) => at % 20 === 0)
      const sample = shardOf(chosen, shardFrom(process.env))
      const verdictOf = async (scenariosOf?: typeof everyOf): Promise<string[]> =>
        (await runMutants(rehearsal, sample, scenariosOf)).survived.sort()
      expect(await verdictOf((job) => [...everyOf(job)].reverse())).toEqual(await verdictOf())
    },
    COMPLETE_TIMEOUT
  )
})

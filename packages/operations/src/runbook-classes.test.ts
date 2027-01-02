import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  evidenceOf,
  evidenceProblems,
  guardEvidenceOf,
  headerOf,
  provableOf,
} from "./testing/runbook-evidence.ts"
import { GUARDS, rejectionsOf } from "./testing/runbook-guards.ts"
import {
  functionsOf,
  CLASSES,
  classifiedOf,
  countsOf,
  COMPLETE_TIMEOUT,
  describeVerdict,
  everyScenarioOf,
  HARMFUL_RUNS,
  isExpected,
  jobsOf,
  mutantsOf,
  oneIn,
  runMutants,
  sampleProblemsOf,
  scenarioNameOf,
  scriptOf,
  sharesOf,
  sweepTimeoutOf,
  textOf,
  TIMEOUT,
  TRACED,
  unprovenExcuses,
  type Classified,
  type Job,
  type MutantClass,
  type Scenario,
  type Share,
  type Verdict,
} from "./testing/runbook-mutants.ts"
import { CYCLES, expectedRunbook } from "./testing/runbook-expected.ts"
import { readRunbook, type Rehearsal } from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
const EVIDENCE = new URL("./testing/runbook-evidence.ts", import.meta.url)
const { sh } = readRunbook(guide)
const mutants = classifiedOf(guide)
const of = (name: MutantClass): Classified[] => mutants.filter((one) => one.class === name)

// Which proof each wrong version of the runbook needs. It runs no block, so a mistake in the lists
// appears here and not after the sweep of runbook.int.test.ts.
describe(
  "classes of the mistakes in the restoration runbook (Spec 004, 8.2)",
  { timeout: 30_000 },
  () => {
    it("puts every mutant in one class, under an identifier of its own", () => {
      const made = sh.reduce((total, block) => total + mutantsOf(block).length, 0)
      expect(mutants).toHaveLength(made)
      expect(new Set(mutants.map(({ id }) => id)).size).toBe(made)
      const counts = countsOf(mutants)
      expect(CLASSES.reduce((total, name) => total + counts[name], 0)).toBe(made)
      for (const name of CLASSES) expect(counts[name], name).toBeGreaterThan(0)
      // The identifiers come from the text, so another run and another machine name the same mutant.
      expect(classifiedOf(guide).map(({ id }) => id)).toEqual(mutants.map(({ id }) => id))
    })

    it("accepts the right text with every guard, as the guide and as the mutants write it", () => {
      for (const text of [sh[0]!, textOf(sh[0]!), scriptOf(textOf(sh[0]!))]) {
        expect(rejectionsOf(text)).toEqual([])
      }
    })

    it("calls structural only what a guard of runbook.test.ts rejects in the changed text", () => {
      for (const { label, guards, change } of of("structural")) {
        const rejected = Object.entries(GUARDS).filter(
          ([, guard]) => guard(change.script!).length > 0
        )
        expect(guards, label).toEqual(rejected.map(([name]) => name))
        expect(guards, label).not.toEqual([])
      }
      // The survivors are not excused by the text: no guard says anything of them.
      for (const { label, change } of of("equivalent")) {
        expect(change.script === undefined ? [] : rejectionsOf(change.script), label).toEqual([])
      }
    })

    it("excuses nothing in the name of a guard that does not reject it", () => {
      const without = classifiedOf(guide, {})
      expect(without.map(({ id }) => id)).toEqual(mutants.map(({ id }) => id))
      expect(without.filter((one) => one.class === "structural")).toEqual([])
      const classes = new Map(without.map((one) => [one.id, one.class]))
      for (const { id, class: name } of mutants) {
        if (name !== "structural") expect(classes.get(id)).toBe(name)
      }
      // What had only the guard to answer for it needs a witness again.
      const missed = of("structural").filter(({ id }) => classes.get(id) === "harmful")
      expect(missed.length).toBeGreaterThan(0)
    })

    it("has no excuse without a mutant, nor a named one for two of them", () => {
      expect(unprovenExcuses(mutants)).toEqual([])
      expect(unprovenExcuses(mutants.filter((one) => one.class !== "equivalent"))).not.toEqual([])
    })

    // Each one was excused by a pattern that only looked at the words of the line.
    const refusal = (words: string): string => `portfolio.service ${words}`
    const ONLY_JOBS =
      '[ "$#" = 1 ] && { [ "${1:-}" = erasure-export ] || [ "${1:-}" = backup ] || [ "${1:-}" = local-backup ]; } || refuse "só a exportação final e os dois backups rodam por aqui" || return 1'
    it.each<readonly [MutantClass, string]>([
      // A variable that is set later leaks, and the guard sees it.
      ["structural", "exists: without the word: «local» said"],
      ["structural", "absent: without the word: local «state=0»"],
      ["structural", "current: without: local first state=0"],
      ["structural", "none_foreign: without the word: «local» kind"],
      // Nothing sets these again, so the guard is blind and a scenario has to tell.
      ["harmful", "found: without the word: local «kind=$1»"],
      ["harmful", "service: without: local name=$1"],
      ["harmful", "in_origin: without the word: local access=$1 «program=$2» image"],
      [
        "harmful",
        "active_volume: without the word: local «file=/etc/portfolio/portfolio.env» name=",
      ],
      [
        "harmful",
        'read_project: without the word: local «options=(--project-name» "$STACK" --project-directory /opt/portfolio',
      ],
      // What keeps the project from a trace and from the environment, and gives the options back.
      ["structural", "read_project: without the word: «local» - answer"],
      ["harmful", "read_project: without the word: local «-» answer"],
      ["harmful", "read_project: without: set +ax"],
      ["harmful", "read_project: without: export -n answer PROJECT PROJECT_VOLUME"],
      ["equivalent", "read_project: without the word: export -n «answer» PROJECT PROJECT_VOLUME"],
      ["harmful", "read_project: without the word: export -n answer «PROJECT» PROJECT_VOLUME"],
      ["harmful", "run_job: without: local -"],
      ["harmful", "run_job: without: set +ax"],
      // Only the three jobs get to the client, and a refused one does not ask for the project.
      ["harmful", `run_job: without: ${ONLY_JOBS}`],
      ["harmful", `run_job: after the next: ${ONLY_JOBS} ↓ read_project || return 1`],
      ["harmful", `run_job: backup for: ${ONLY_JOBS.replace("erasure-export", "«$&»")}`],
      ["harmful", `run_job: return 0 for: ${ONLY_JOBS.replace("return 1", "«$&»")}`],
      ["structural", `run_job: without the word: ${ONLY_JOBS.replace("|| return", "«||» return")}`],
      ["equivalent", `run_job: after the next: set +ax ↓ ${ONLY_JOBS}`],
      // The final export is of the origin that was captured. The job still reads and refuses by itself.
      ["harmful", '"final export": without: stack_uses "$OLD"'],
      ["harmful", '"final export": after the next: stack_uses "$OLD" ↓ run_job erasure-export'],
      ["harmful", '"final export": $NEW for: stack_uses "«$OLD»"'],
      ["harmful", "run_job: without: read_project || return 1"],
      ["harmful", "run_job: without the word: read_project «||» return 1"],
      ["harmful", "run_job: return 0 for: read_project || «return 1»"],
      [
        "harmful",
        'read_project: return 0 for: refuse "a guarda não entregou o volume e o projeto" || «return 1»',
      ],
      // `read` sets them, and whoever calls the function sets its own again.
      ["equivalent", "origin_gone: without the word: local names name «disk» at now"],
      ["equivalent", "loss_plan: without the word: local reserved «host» at disk"],
      // A refusal that goes on.
      [
        "structural",
        'unreleased: && for: absent "$DONE" || refuse "a restauração $ID já foi liberada: para outra, use outro ID" «||» return 1',
      ],
      ["structural", 'current: without the word: refuse "não deu para ler $CURRENT" «||» return 1'],
      // The guard takes the end of a case, and the last line of an if, for the end of the function.
      ...["without the word", "&& for"].flatMap((how) => [
        [
          "harmful",
          `unseal_origin: ${how}: [ "$now" = "$mode" ] || refuse "a permissão de $OLD não voltou" «||» return 1`,
        ] as const,
        [
          "harmful",
          `origin_closed: ${how}: refuse "${refusal("está fora do lugar sem máscara; repita close_stack")}" «||» return 1 ;;`,
        ] as const,
        [
          "harmful",
          `origin_closed: ${how}: *) refuse "${refusal("ainda pode subir a origem")}" «||» return 1 ;;`,
        ] as const,
      ]),
      // [ text ] is [ -n text ], and [ -z text ] is the opposite.
      ["equivalent", 'mine: without the word: [ «-n» "$any" ] || return 1'],
      ["harmful", 'mine: -z for: [ «-n» "$any" ] || return 1'],
      ["equivalent", 'host_free: without the word: [ «-n» "$first" ] || return 0'],
      ["harmful", 'host_free: -z for: [ «-n» "$first" ] || return 0'],
      // The operator reads which volume it is about.
      [
        "harmful",
        'after_switch: $NEW for: [ "$ACTIVE_VOLUME" != "$OLD" ] || refuse "«$OLD» é o volume ativo" || return 1',
      ],
      [
        "harmful",
        'claim: $OLD for: [ -z "$any" ] || refuse "$kind «$NEW» já existe: use outro ID" || return 1',
      ],
      [
        "harmful",
        'mine: $OLD for: [ "$any" = "$own" ] || { refuse "$1 «$NEW» não é desta restauração"; return 2; }',
      ],
      [
        "equivalent",
        'new_volume_free: $OLD for: [ -z "$users" ] || refuse "um contêiner ainda usa «$NEW»"',
      ],
      // What changes the host does not go before a refusal, nor after what may stop the block.
      [
        "harmful",
        'claim: after the next: at=$(origin_place) || return 1 ↓ secret=$(cat /proc/sys/kernel/random/uuid) && install -d -m 0700 "${MARK%/*}" "$ORIGIN_ROOT" || return 1',
      ],
      ["harmful", '"abandon": after the next: [ "$LOST" = no ] || leave_host ↓ close_keys'],
      // A total loss has no origin to ask about.
      [
        "harmful",
        'origin_closed: after the next: [ "$LOST" = no ] || return 0 ↓ users=$(dk ps -aq --filter "volume=$OLD") || return 1',
      ],
      // Without its words, a refusal says nothing.
      [
        "harmful",
        'env_ok: without the word: [ "$state" -le 1 ] || refuse «"não deu para ler $1"» || return 1',
      ],
    ])("%s: %s", (name, label) => {
      expect(mutants.filter((one) => one.label === label).map((one) => one.class)).toEqual([name])
    })

    it("asks for a witness of every inverted test and of what no list names", () => {
      const inverted = mutants.filter(({ label }) => /^[^:]*: -z for: .*\[ «-n» /.test(label))
      expect(inverted.length).toBeGreaterThan(0)
      expect(new Set(inverted.map((one) => one.class))).toEqual(new Set(["harmful"]))
      const changed = guide.replace(
        '    refuse "não há prova de que esta restauração fechou $OLD"\n',
        '    refuse "não há prova alguma de que esta restauração fechou $OLD"\n'
      )
      expect(changed).not.toBe(guide)
      const all = classifiedOf(changed)
      const renamed = all.filter(({ label }) => /prova alguma.*«\$OLD»/.test(label))
      expect(renamed.map((one) => one.class)).toEqual(["harmful"])
      expect(unprovenExcuses(all)).toHaveLength(1)
    })

    it("takes the independent sample from each class that runs, and not from the structural one", () => {
      for (const name of ["harmful", "equivalent"] as const) {
        expect(oneIn(20, of(name))).toHaveLength(Math.ceil(of(name).length / 20))
      }
      expect(oneIn(20, ["a", "b"])).toEqual(["a"])
    })
  }
)

// As many uses of the file tools as a block has, more or less: they only make the costs different.
const uses = expectedRunbook(CYCLES[0]!).map(({ id }, at) => [id, Array(at % 23).fill("cat")])
const simulated = { tools: new Map(uses as Array<[string, string[]]>) } as unknown as Rehearsal
const jobs = jobsOf(guide, simulated)
const everyOf = (job: Job): readonly Scenario[] => everyScenarioOf(job, simulated)
const ids = (list: readonly Classified[]): string[] => list.map(({ id }) => id).sort()
const jobsIn = (name: MutantClass): Job[] => jobs.filter((job) => job.class === name)
const sampled = [...oneIn(20, jobsIn("harmful")), ...oneIn(20, jobsIn("equivalent"))]

describe("functions of the script that a test runs alone", () => {
  const names = ["refuse", "docker_known", "dk", "chosen", "in_origin", "origin_empty"]
  it("gives them as the guide has them, and stops when one of their calls is missing", () => {
    const text = functionsOf(guide, names, ["after_switch"])
    for (const name of names) expect(text).toMatch(new RegExp(`^${name}\\(\\) \\{`, "m"))
    expect(() => functionsOf(guide, names)).toThrow("in_origin also calls after_switch")
    for (const left of ["refuse", "docker_known", "dk", "chosen", "in_origin"]) {
      const others = names.filter((name) => name !== left)
      expect(() => functionsOf(guide, others, ["after_switch"]), left).toThrow(`also calls ${left}`)
    }
    expect(() => functionsOf(guide, ["bound"])).toThrow("the script has no function bound")
  })
})

describe("scenarios of a mutant", { timeout: 30_000 }, () => {
  it("has at least one for each mutant that runs, and never the same one twice", () => {
    const lists = new Map(jobs.map(({ scenarios, label }) => [scenarios, label]))
    for (const [scenarios, label] of lists) {
      const names = scenarios.map(scenarioNameOf)
      expect(names.length, label).toBeGreaterThan(0)
      expect(new Set(names).size, label).toBe(names.length)
    }
    const all = jobs.find(({ change }) => change.script !== undefined)!
    expect(new Set(everyOf(all).map(scenarioNameOf)).size).toBe(everyOf(all).length)
  })

  it("finds every scenario again without the list that the sample puts to the proof", () => {
    for (const job of sampled) {
      const names = new Set(everyOf({ ...job, scenarios: [] }).map(scenarioNameOf))
      expect(
        job.scenarios.filter((one) => !names.has(scenarioNameOf(one))),
        job.label
      ).toEqual([])
    }
    // A mistake in a block only runs in its step.
    const block = jobs.find(({ change, step }) => change.block !== undefined && step === "load")!
    expect(new Set(everyOf(block).map(({ id }) => id))).toEqual(new Set(["load"]))
    expect(everyOf(block)).toHaveLength(block.scenarios.length)
  })
})

// Each part of the CI runs its share, and the shares only depend on the guide.
describe("shares of the sweep", { timeout: 30_000 }, () => {
  it("gives every proof to one part, whatever the number of parts", () => {
    for (const total of [1, 3, 8, 12, 16, 999]) {
      const shares = sharesOf(jobs, everyOf, total)
      expect(shares).toHaveLength(total)
      expect(ids(shares.flatMap(({ structural }) => structural))).toEqual(ids(jobsIn("structural")))
      expect(ids(shares.flatMap(({ harmful }) => harmful))).toEqual(ids(jobsIn("harmful")))
      expect(ids(shares.flatMap(({ equivalent }) => equivalent))).toEqual(ids(jobsIn("equivalent")))
      expect(ids(shares.flatMap(({ sample }) => sample))).toEqual(ids(sampled))
    }
    const [all] = sharesOf(jobs, everyOf, 1)
    expect(all!.harmful).toEqual(jobsIn("harmful"))
  })

  it("balances the parts of the CI by what they run, with the trace in the first one", () => {
    for (const parts of [8, 12]) {
      const shares = sharesOf(jobs, everyOf, parts)
      const loads = shares.map(({ load }) => load)
      expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(HARMFUL_RUNS)
      for (const { harmful, equivalent, sample } of shares) {
        for (const list of [harmful, equivalent, sample]) expect(list.length).toBeGreaterThan(0)
      }
      // The cost of a survivor is known: every scenario that gets to it, and in the sample all of them.
      const sum = (list: readonly number[]): number => list.reduce((total, one) => total + one, 0)
      const known = sum([
        TRACED,
        ...jobsIn("equivalent").map(({ scenarios }) => scenarios.length),
        ...oneIn(20, jobsIn("equivalent")).map((job) => job.scenarios.length + everyOf(job).length),
      ])
      const estimated = sum(loads) - known
      expect(estimated).toBeGreaterThanOrEqual(jobsIn("harmful").length * HARMFUL_RUNS)
      expect(sharesOf(jobs, everyOf, parts).map((share) => ids(share.harmful))).toEqual(
        shares.map((share) => ids(share.harmful))
      )
    }
  })

  it("gives more time to the harmful ones only in the complete sweep of the CI", () => {
    const sharded = {
      PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: "1",
      PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: "12",
    }
    expect(sweepTimeoutOf({ ...sharded, PORTFOLIO_RUNBOOK_MUTANTS: "all" })).toBe(COMPLETE_TIMEOUT)
    expect(sweepTimeoutOf({})).toBe(TIMEOUT)
    expect(sweepTimeoutOf(sharded)).toBe(TIMEOUT)
    expect([TIMEOUT, COMPLETE_TIMEOUT]).toEqual([600_000, 7_200_000])
  })
})

// The one that runs the mutants, over a rehearsal that answers what the test says.
describe("verdict of a mutant", () => {
  const cycle = CYCLES[0]!
  const scenarios: [Scenario, Scenario, Scenario] = [
    { cycle, id: "load" },
    { cycle, id: "load", failAt: 2 },
    { cycle, id: "load", failTool: 1 },
  ]
  const jobOf = (name: MutantClass): Job => ({ ...jobsIn(name)[0]!, scenarios })
  const rehearsalOf = (
    answers: Partial<Record<"check" | "checkFailure" | "checkTool", string[]>>
  ) => {
    const answer = (name: keyof typeof answers) => () => Promise.resolve(answers[name] ?? [])
    return {
      check: answer("check"),
      checkFailure: answer("checkFailure"),
      checkTool: answer("checkTool"),
    } as unknown as Rehearsal
  }

  it("goes through every scenario of a survivor, and says that a witness is missing", async () => {
    const job = jobOf("harmful")
    const seen: string[] = []
    const [verdict] = await runMutants(rehearsalOf({}), [job], {
      onVerdict: (one) => seen.push(describeVerdict(one)),
    })
    expect(verdict).toMatchObject({ repeated: 0, witness: null, byDeadline: false })
    expect(isExpected(verdict!)).toBe(false)
    expect(seen).toEqual([`${job.id} harmful, survived 3 of 3 scenarios: ${job.label}`])
    const [equivalent] = await runMutants(rehearsalOf({}), [jobOf("equivalent")])
    expect(isExpected(equivalent!)).toBe(true)
  })

  it("accepts a survivor only after every scenario that it owes, once each", async () => {
    const job = jobOf("equivalent")
    const verdictOf = async (planned: readonly Scenario[]): Promise<Verdict> =>
      (await runMutants(rehearsalOf({}), [job], { scenariosOf: () => planned }))[0]!
    const whole = await verdictOf(scenarios)
    expect(isExpected(whole)).toBe(true)
    // Nothing to run is not a proof.
    expect(isExpected(await verdictOf([]))).toBe(false)
    expect(isExpected(await verdictOf([scenarios[0], scenarios[0]]))).toBe(false)
    const twice = [scenarios[0], scenarios[0]]
    expect(isExpected({ ...whole, planned: twice, ran: twice })).toBe(false)
    expect(isExpected({ ...whole, ran: scenarios.slice(1) })).toBe(false)
    expect(isExpected({ ...whole, ran: [scenarios[0], scenarios[0], scenarios[1]] })).toBe(false)
    expect(describeVerdict({ ...whole, ran: scenarios.slice(1) })).toContain("survived 2 of 3")
    expect(isExpected({ ...whole, job: jobOf("structural") })).toBe(false)
  })

  it("sees in the wide pass the scenario that the near one lost", async () => {
    // The scenario that tells it is a failure of a command, and the list of the mutant lost it.
    const block = jobs.find(
      (one) => one.class === "harmful" && one.change.block !== undefined && one.step === "load"
    )!
    const lost: Job = {
      ...block,
      scenarios: block.scenarios.filter(({ failAt }) => failAt === undefined),
    }
    expect(lost.scenarios.length).toBeLessThan(block.scenarios.length)
    const tells = rehearsalOf({ checkFailure: ["goes on"] })
    const near = await runMutants(tells, [lost])
    const all = await runMutants(tells, [lost], { scenariosOf: everyOf })
    expect([near[0]!.witness, all[0]!.witness?.scenario.failAt]).toEqual([null, 1])
    expect(sampleProblemsOf([lost], near, all)).toEqual([`near: ${describeVerdict(near[0]!)}`])
  })

  it("compares both passes with the class, not only with each other", async () => {
    const job = jobOf("equivalent")
    const told = await runMutants(rehearsalOf({ check: ["exit 1"] }), [job])
    expect(sampleProblemsOf([job], told, told)).toHaveLength(2)
    const survived = await runMutants(rehearsalOf({}), [job])
    expect(sampleProblemsOf([job], survived, survived)).toEqual([])
    expect(sampleProblemsOf([job], survived, [])).toEqual([`every: ${job.id} has 0 verdicts`])
    expect(sampleProblemsOf([job], [...survived, ...survived], survived)).toEqual([
      `near: ${job.id} has 2 verdicts`,
    ])
  })

  it("names the scenario that tells an equivalent, and does not change its class", async () => {
    const job = jobOf("equivalent")
    const [verdict] = await runMutants(rehearsalOf({ checkFailure: ["goes on\nwith more"] }), [job])
    expect(verdict).toMatchObject({ byDeadline: false })
    expect(verdict!.job.class).toBe("equivalent")
    expect(isExpected(verdict!)).toBe(false)
    expect(describeVerdict(verdict!)).toBe(
      `${job.id} equivalent, told by ${cycle.id}/load/failAt 2 (goes on with more): ${job.label}`
    )
  })

  it("does not take twice without an end for a proof, in any pass", async () => {
    for (const job of [jobOf("harmful"), jobOf("equivalent")]) {
      let times = 0
      const stuck = {
        ...rehearsalOf({}),
        check: () => Promise.resolve((times += 1) > 0 ? ["did not end", "exit null"] : []),
      } as Rehearsal
      const verdicts = await runMutants(stuck, [job])
      // The second time is not another pair of the sweep, and there is no third one.
      expect([times, verdicts[0]!.ran.length]).toEqual([2, 1])
      expect(verdicts[0]).toMatchObject({ repeated: 1, byDeadline: true })
      expect(isExpected(verdicts[0]!)).toBe(false)
      const said = describeVerdict(verdicts[0]!)
      expect(said).toContain("told only by the deadline in")
      const told = (await runMutants(rehearsalOf({ check: ["goes on"] }), [job])).filter(isExpected)
      const right = job.class === "harmful" ? told : await runMutants(rehearsalOf({}), [job])
      expect(sampleProblemsOf([job], right, right)).toEqual([])
      expect(sampleProblemsOf([job], verdicts, right)).toEqual([`near: ${said}`])
      expect(sampleProblemsOf([job], right, verdicts)).toEqual([`every: ${said}`])
    }
  })

  it("takes what the second time tells for a proof", async () => {
    let times = 0
    const slow = {
      ...rehearsalOf({}),
      check: () => Promise.resolve((times += 1) === 1 ? ["did not end"] : ["goes on"]),
    } as Rehearsal
    const [verdict] = await runMutants(slow, [jobOf("harmful")])
    expect(times).toBe(2)
    expect(verdict).toMatchObject({
      ...{ repeated: 1, byDeadline: false, witness: { problem: "goes on" } },
    })
    expect(isExpected(verdict!)).toBe(true)
  })

  it("runs again what did not end, and believes the second time", async () => {
    let times = 0
    const slow = {
      ...rehearsalOf({}),
      check: () => Promise.resolve((times += 1) === 1 ? ["did not end"] : []),
    } as Rehearsal
    const [verdict] = await runMutants(slow, [jobOf("equivalent")])
    expect(times).toBe(2)
    expect(verdict).toMatchObject({ repeated: 1, witness: null, byDeadline: false })
  })

  it("takes the words of a scenario for what they are", async () => {
    const said = "prints did not end"
    const [verdict] = await runMutants(rehearsalOf({ check: [said] }), [jobOf("harmful")])
    expect(verdict).toMatchObject({ repeated: 0, byDeadline: false, witness: { problem: said } })
    expect(isExpected(verdict!)).toBe(true)
  })
})

// The lines that the CI writes, checked by something that is not the test that wrote them.
describe("evidence of the sweep in the log", { timeout: 30_000 }, () => {
  const verdictOf = (job: Job, planned: readonly Scenario[]): Verdict => ({
    ...{ job, planned, repeated: 0, byDeadline: false },
    ran: job.class === "equivalent" ? [...planned].reverse() : planned.slice(0, 1),
    witness:
      job.class === "equivalent" ? null : { scenario: planned[0]!, problem: "exit 1: SENTINEL" },
  })
  const shares = sharesOf(jobs, everyOf, 12)
  const linesOf = (share: Share, at: number): string[] => {
    const part = { index: at + 1, total: shares.length }
    return [
      headerOf(guide, jobs, part),
      ...share.structural.map((job) => guardEvidenceOf(job, part)),
      ...[...share.harmful, ...share.equivalent].map((job) =>
        evidenceOf(verdictOf(job, job.scenarios), "sweep", part)
      ),
      ...share.sample.flatMap((job) => [
        evidenceOf(verdictOf(job, job.scenarios), "near", part),
        evidenceOf(verdictOf(job, everyOf(job)), "every", part),
      ]),
    ]
  }
  // As in the log of GitHub, with the time before each line and other text between them.
  const log = shares.flatMap(linesOf).map((line) => `2026-12-28T10:00:00.0000000Z ${line}`)
  // The checker does not know how many tools a block uses, so it never sees the ones of the test.
  const expected = provableOf(guide)
  const check = (lines: readonly string[]) => evidenceProblems(guide, lines.join("\n"), expected)
  const problems = (lines: readonly string[]): string[] => check(lines).problems
  const at = (pattern: RegExp): number => {
    const found = log.findIndex((line) => pattern.test(line))
    expect(found, String(pattern)).toBeGreaterThanOrEqual(0)
    return found
  }
  const changed = (pattern: RegExp, from: RegExp, to: string): string[] =>
    log.map((line, index) => (index === at(pattern) ? line.replace(from, to) : line))

  it("proves the whole sweep from the lines alone", () => {
    const { problems: found, deadlines, counts } = evidenceProblems(guide, log.join("\n"))
    expect(found).toEqual([])
    expect(deadlines).toEqual([])
    expect(counts).toEqual({ ...countsOf(mutants), sample: sampled.length, parts: 12 })
  })

  it("is short and has nothing of what a scenario said", () => {
    expect(log.length).toBeLessThan(6_500)
    for (const line of log) {
      expect(line.length).toBeLessThan(230)
      expect(line).toMatch(/^\S+ runbook-evidence(?: [a-z]+=[\w:./,-]+)+$/)
      expect(line).not.toContain("SENTINEL")
    }
  })

  it("reads the log as GitHub gives it, and nothing of ours that only names the program", () => {
    const [first] = log
    const plain = log.map((line) => line.slice(line.indexOf(" ") + 1))
    expect(problems(plain)).toEqual([])
    const named = log.map((line) => `runbook 1/12\tRun node scripts/suite-run.mts job\t${line}\r`)
    expect(problems([`\uFEFF${first}`, ...named.slice(1)])).toEqual([])
    const other = [
      "2026-12-28T10:00:00.0000000Z ##[group]Run node scripts/suite-run.mts job",
      "2026-12-28T10:00:00.0000000Z runbook mutants, part 1 of 12: 4594 in all",
      "2026-12-28T10:00:00.0000000Z node src/testing/runbook-evidence.ts ci.log",
    ]
    expect(problems([...other, ...log])).toEqual([])
  })

  const sweepOf = (name: string): RegExp => new RegExp(`pass=sweep .*class=${name}`)
  const [harmful, equivalent] = [sweepOf("harmful"), sweepOf("equivalent")]
  // Only another one of the same place can say that its set of scenarios is a different one.
  const accompanied = jobs.find(
    (one, _, all) =>
      one.class === "equivalent" &&
      all.some((other) => other !== one && other.class === one.class && other.place === one.place)
  )!
  // A mistake in the block of one step, and the same proof told by the first command of another one.
  const ofBlock = jobsIn("harmful").find(({ name, step }) => name === undefined && step === "load")!
  const block = new RegExp(`pass=sweep id=${ofBlock.id} `)
  const position = (step: string): number =>
    expectedRunbook(CYCLES[0]!).findIndex(({ id }) => id === step) + 1

  it.each<readonly [string, () => string[], RegExp]>([
    ["an empty log", () => ["nothing here"], /no evidence/],
    ["a missing mutant", () => log.filter((_, one) => one !== at(harmful)), /has 0 lines/],
    ["a repeated mutant", () => [...log, log[at(equivalent)]!], /has 2 lines/],
    ["a missing guard", () => log.filter((_, one) => one !== at(/pass=guard/)), /has 0 lines/],
    ["a missing pass", () => log.filter((_, one) => one !== at(/pass=every/)), /has 0 lines/],
    ["a mutant of no class", () => changed(harmful, /id=\w+/, "id=0123456789ab"), /nobody asked/],
    // The part of a line.
    ["a missing part", () => log.filter((line) => !/part=7\/12/.test(line)), /part 7\/12 has 0/],
    [
      "a missing part with two digits",
      () => log.filter((line) => !/part=11\/12/.test(line)),
      /part 11\/12 has 0/,
    ],
    ["a second header", () => [...log, log[at(/part=4\/12 guide=/)]!], /part 4\/12 has 2/],
    [
      "a second header with two digits",
      () => [...log, log[at(/part=12\/12 guide=/)]!],
      /part 12\/12 has 2/,
    ],
    ["another division", () => changed(harmful, /\/12/, "/13"), /2 divisions/],
    ["a part after the last", () => changed(harmful, /part=\d+/, "part=13"), /part 13\/12/],
    ["a part before the first", () => changed(harmful, /part=\d+/, "part=0"), /malformed/],
    ["a part with zeros before", () => changed(harmful, /part=/, "part=0"), /malformed/],
    ["a part that is not whole", () => changed(harmful, /\/12/, "/12.0"), /malformed/],
    [
      "a guard of another part",
      () => changed(/part=1\/12 pass=guard/, /=1\/12/, "=2/12"),
      /belongs to 1\/12/,
    ],
    [
      "a guard of a part with two digits",
      () => changed(/part=11\/12 pass=guard/, /=11\/12/, "=1/12"),
      /belongs to 11\/12/,
    ],
    ["passes in two parts", () => changed(/part=1\/12 pass=near/, /=1\/12/, "=2/12"), /same part/],
    [
      "passes in the first part and in the eleventh",
      () => changed(/part=1\/12 pass=near/, /=1\/12/, "=11/12"),
      /same part/,
    ],
    // The guide and the class.
    ["another guide", () => changed(/=3\/12 guide=/, /guide=\w+/, "guide=0123456789ab"), /guide/],
    ["fewer mutants", () => changed(/=3\/12 guide=/, /mutants=\d+/, "mutants=1"), /mutants/],
    ["another class", () => changed(equivalent, /=equivalent/, "=harmful"), /class harmful/],
    ["a guard that ran", () => changed(/pass=guard/, /=structural/, "=harmful"), /malformed/],
    ["no guard", () => changed(/pass=guard/, /guards=\S+/, "guards="), /malformed/],
    ["another guard", () => changed(/pass=guard/, /guards=\S+/, "guards=none"), /guards none/],
    // The counts.
    ["nothing to run", () => changed(equivalent, /pairs=\S+/, "pairs=0/0"), /malformed/],
    ["half a pair", () => changed(harmful, /pairs=\d+/, "pairs=1.5"), /malformed/],
    ["a negative count", () => changed(harmful, /repeated=0/, "repeated=-1"), /malformed/],
    ["a count in another form", () => changed(harmful, /pairs=\d+/, "pairs=1e0"), /malformed/],
    ["more pairs than planned", () => changed(harmful, /pairs=\S+/, "pairs=9999/999"), /pairs/],
    ["fewer planned than known", () => changed(harmful, /pairs=\S+/, "pairs=1/1"), /pairs/],
    ["another plan", () => changed(harmful, /pairs=1\/\d+/, "$&0"), /others/],
    ["a pair less", () => changed(equivalent, /pairs=\d+/, "pairs=1"), /did not finish/],
    ["no repetitions", () => changed(harmful, / repeated=0/, ""), /malformed/],
    ["more repetitions than pairs", () => changed(harmful, /repeated=0/, "repeated=2"), /repeated/],
    ["a deadline without them", () => changed(harmful, /=no/, "=yes"), /deadline/],
    [
      "a survivor told by the deadline",
      () => changed(equivalent, /repeated=0 deadline=no/, "repeated=1 deadline=yes"),
      /deadline/,
    ],
    // What proves each one.
    ["a set without digests", () => changed(equivalent, /set=\S+/, "set=x/x"), /malformed/],
    ["two sets", () => changed(equivalent, /set=\w+/, "set=0123456789ab"), /set/],
    [
      "another set in both places",
      () =>
        changed(
          new RegExp(`pass=sweep id=${accompanied.id} `),
          /set=\S+/,
          "set=0123456789ab/0123456789ab"
        ),
      /others/,
    ],
    [
      "a survivor among the harmful",
      () => changed(harmful, /witness=\S+/, `set=${"a".repeat(12)}/${"a".repeat(12)}`),
      /witness/,
    ],
    [
      "a witness of a survivor",
      () => changed(equivalent, /set=\S+/, "witness=step/1/2"),
      /witness/,
    ],
    ["no witness", () => changed(harmful, /witness=\S+/, "witness=none"), /malformed/],
    [
      "a step that does not exist",
      () => changed(harmful, /witness=\S+/, "witness=step/1/99"),
      /witness/,
    ],
    [
      "a witness of another step",
      () => changed(block, /witness=\S+/, `witness=step/1/${position("release")}`),
      /witness/,
    ],
    [
      "a command that the step does not run",
      () => changed(block, /witness=\S+/, `witness=failAt/1/${position("load")}/99`),
      /witness/,
    ],
    [
      "a tool of another step",
      () => changed(block, /witness=\S+/, `witness=failTool/1/${position("release")}/1`),
      /witness/,
    ],
    [
      "more tools than pairs",
      () => changed(block, /witness=\S+/, `witness=failTool/1/${position("load")}/999`),
      /witness/,
    ],
    // The line itself.
    ["one more field", () => changed(harmful, /$/, " note=ok"), /malformed/],
    ["a field twice", () => changed(harmful, / class=/, " class=equivalent class="), /malformed/],
    [
      "fields in another order",
      () => changed(harmful, /(pass=\S+) (id=\S+)/, "$2 $1"),
      /malformed/,
    ],
    ["text before the line", () => changed(harmful, /Z runbook/, "Z echo runbook"), /malformed/],
  ])("refuses %s", (_name, change, reason) => {
    expect(problems(change()).join("\n")).toMatch(reason)
  })

  it("keeps in sight what only the deadline told", () => {
    const { problems: found, deadlines } = check(
      changed(harmful, /repeated=0 deadline=no/, "repeated=1 deadline=yes")
    )
    expect(found).toEqual([])
    expect(deadlines).toHaveLength(1)
    expect(deadlines[0]).toMatch(/^[0-9a-f]{12} sweep, part \d+\/12: /)
  })

  it("ends with 2 when all is proved and something did not end", () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-evidence-"))
    try {
      const path = join(directory, "ci.log")
      const told = changed(harmful, /repeated=0 deadline=no/, "repeated=1 deadline=yes")
      const exits = [log, told, told.slice(1)].map((lines) => {
        writeFileSync(path, lines.join("\n"))
        return spawnSync(
          process.execPath,
          ["--conditions=development", fileURLToPath(EVIDENCE), path],
          { encoding: "utf8", timeout: 25_000, killSignal: "SIGKILL" }
        )
      })
      expect(exits.map(({ status }) => status)).toEqual([0, 2, 1])
      expect(exits[1]!.stdout.match(/^ONLY BY THE DEADLINE /gm)).toHaveLength(1)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  // In a process of its own: a loop until the number of the log would never give the test back.
  it("ends at once whatever the log says that the division is", () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-evidence-"))
    try {
      const path = join(directory, "ci.log")
      const [header] = log.map((line) => line.slice(line.indexOf(" ") + 1))
      const totals = ["9".repeat(15), "9".repeat(400), "1e999", "Infinity", "NaN", "-1", "999"]
      writeFileSync(path, totals.map((total) => header!.replace("1/12", `1/${total}`)).join("\n"))
      const { status, signal, stdout } = spawnSync(
        process.execPath,
        ["--conditions=development", fileURLToPath(EVIDENCE), path],
        { encoding: "utf8", timeout: 25_000, killSignal: "SIGKILL" }
      )
      expect([status, signal]).toEqual([1, null])
      expect(stdout.match(/malformed/g)).toHaveLength(6)
      expect(stdout).toContain("part 999/999 has 0 headers")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

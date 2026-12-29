import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { GUARDS, rejectionsOf } from "./testing/runbook-guards.ts"
import {
  CLASSES,
  classifiedOf,
  countsOf,
  describeVerdict,
  isExpected,
  mutantsOf,
  oneIn,
  runMutants,
  scriptOf,
  shardOf,
  textOf,
  unprovenExcuses,
  type Classified,
  type Job,
  type MutantClass,
  type Scenario,
} from "./testing/runbook-mutants.ts"
import { CYCLES } from "./testing/runbook-expected.ts"
import { readRunbook, type Rehearsal } from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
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
    it.each<readonly [MutantClass, string]>([
      // A variable that is set later leaks, and the guard sees it.
      ["structural", "exists: without the word: «local» said"],
      ["structural", "absent: without the word: local «state=0»"],
      ["structural", "current: without: local first state=0"],
      ["structural", "none_foreign: without the word: «local» kind"],
      // Nothing sets these again, so the guard is blind and a scenario has to tell.
      ["harmful", "found: without the word: local «kind=$1»"],
      ["harmful", "service: without: local name=$1"],
      ["harmful", "in_origin: without the word: local access=$1 «program=$2»"],
      [
        "harmful",
        "active_volume: without the word: local «file=/etc/portfolio/portfolio.env» name=",
      ],
      [
        "harmful",
        'compose: without the word: local «options=(--project-name» "$STACK" --project-directory /opt/portfolio',
      ],
      // `read` sets them, and whoever calls the function sets its own again.
      ["equivalent", "origin_gone: without the word: local names name «host» disk at now"],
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
          `unseal_origin: ${how}: [ "$(origin_mode "$mode")" = "$mode" ] || refuse "a permissão de $OLD não voltou" «||» return 1`,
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

    it("divides each class between the machines without losing or repeating a mutant", () => {
      for (const total of [1, 3, 7]) {
        const parts = Array.from({ length: total }, (_, at) =>
          CLASSES.flatMap((name) => shardOf(of(name), { index: at + 1, total }))
        ).flat()
        expect(parts.map(({ id }) => id).sort()).toEqual(mutants.map(({ id }) => id).sort())
      }
    })

    it("takes the independent sample from each class that runs, and not from the structural one", () => {
      for (const name of ["harmful", "equivalent"] as const) {
        expect(oneIn(20, of(name))).toHaveLength(Math.ceil(of(name).length / 20))
      }
      expect(oneIn(20, ["a", "b"])).toEqual(["a"])
    })
  }
)

// The one that runs the mutants, over a rehearsal that answers what the test says.
describe("verdict of a mutant", () => {
  const cycle = CYCLES[0]!
  const scenarios: Scenario[] = [
    { cycle, id: "load" },
    { cycle, id: "load", failAt: 2 },
    { cycle, id: "load", failTool: 1 },
  ]
  const jobOf = (name: MutantClass): Job => ({ ...of(name)[0]!, scenarios })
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
    expect(verdict).toMatchObject({ runs: 3, witness: null, byDeadline: false })
    expect(isExpected(verdict!)).toBe(false)
    expect(seen).toEqual([`${job.id} harmful, survived 3 scenarios: ${job.label}`])
    const [equivalent] = await runMutants(rehearsalOf({}), [jobOf("equivalent")])
    expect(isExpected(equivalent!)).toBe(true)
  })

  it("names the scenario that tells an equivalent, and does not change its class", async () => {
    const job = jobOf("equivalent")
    const [verdict] = await runMutants(rehearsalOf({ checkFailure: ["goes on\nwith more"] }), [job])
    expect(verdict).toMatchObject({ runs: 2, byDeadline: false })
    expect(verdict!.job.class).toBe("equivalent")
    expect(isExpected(verdict!)).toBe(false)
    expect(describeVerdict(verdict!)).toBe(
      `${job.id} equivalent, told by ${cycle.id}/load/failAt 2 (goes on with more): ${job.label}`
    )
  })

  it("keeps apart what only the deadline told", async () => {
    const [verdict] = await runMutants(rehearsalOf({ check: ["did not end"] }), [jobOf("harmful")])
    expect(verdict).toMatchObject({ runs: 1, byDeadline: true })
    expect(describeVerdict(verdict!)).toContain("told only by the deadline in")
  })
})

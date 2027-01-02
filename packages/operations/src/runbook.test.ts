import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { discardConfirmationSchema } from "./origin-isolation.ts"
import { configInventorySchema, restorationAuthorizationSchema } from "./restoration-files.ts"
import { refusalsThatGoOn, variablesOf } from "./testing/runbook-guards.ts"
import {
  CYCLES,
  EFFECT,
  expectedRunbook,
  GIVING_UP,
  hazardsOf,
  ONLY_KEYS,
  RECORDS,
  type Cycle,
  type Hazard,
} from "./testing/runbook-expected.ts"
import { evidenceOf } from "./testing/runbook-evidence.ts"
import {
  classifiedOf,
  FAILURES,
  inParallel,
  isExpected,
  jobsOf,
  runMutants,
  runScenario,
  scriptOf,
  STEPS,
  textOf,
  toolScenariosOf,
  type Scenario,
} from "./testing/runbook-mutants.ts"
import {
  blockOf,
  createHost,
  dropHost,
  readRunbook,
  rehearse,
  runScript,
  UNFINISHED,
  type Rehearsal,
} from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
// Above what a slow runner of the CI takes for the 1,733 scenarios, one after the other. It proves nothing.
const TIMEOUT = 600_000
// The guide is what the operator runs during an incident. Each block runs with the real bash over a
// host that keeps its state, and every call is compared, field by field, with the runbook declared in
// runbook-expected.ts. That this sees a mistake in any line is proved by runbook.int.test.ts. The
// complete rehearsal with the release images stays manual.
describe("restoration runbook (Spec 004, 8.2)", () => {
  const repo = fileURLToPath(new URL("../../../", import.meta.url))
  let rehearsal: Rehearsal
  beforeAll(async () => {
    rehearsal = await rehearse(guide)
  }, TIMEOUT)
  afterAll(() => rehearsal?.dispose())

  it("does in each step what is declared, and refuses what it must", () => {
    expect(rehearsal.problems).toEqual([])
  })

  // The complete sweep of the CI found that nothing told these mistakes, or that only the deadline did.
  // The last number is in how many of the two restorations the scenarios tell it.
  it.each<readonly [string, string, string, number]>([
    [
      "directories made before a refusal",
      'claim: after the next: at=$(origin_place) || return 1 ↓ secret=$(cat /proc/sys/kernel/random/uuid) && install -d -m 0700 "${MARK%/*}" "$ORIGIN_ROOT" || return 1',
      "the origin is not reserved without knowing where it is, with silent-mountpoint",
      1,
    ],
    [
      "a question about the origin of a total loss",
      'origin_closed: after the next: [ "$LOST" = no ] || return 0 ↓ users=$(dk ps -aq --filter "volume=$OLD") || return 1',
      "asks nothing of an origin",
      2,
    ],
    [
      "a host that is kept because of its keys",
      '"abandon": after the next: [ "$LOST" = no ] || leave_host ↓ close_keys',
      "keys that cannot be examined do not keep the host",
      2,
    ],
    [
      "a tail that reads what it writes",
      'leave_host: without the word: tail -n +2 "$CURRENT" > "$CURRENT.new" «&&» sync "$CURRENT.new" || return 1',
      "an abandoned restoration leaves the host",
      2,
    ],
  ])(
    "tells %s",
    async (_name, label, scenario, cycles) => {
      const [mutant, ...others] = classifiedOf(guide).filter((one) => one.label === label)
      expect([mutant?.class, others]).toEqual(["harmful", []])
      let told = 0
      for (const cycle of CYCLES) {
        const hazards = hazardsOf(cycle).filter(({ id }) => id.includes(scenario))
        expect(hazards.length).toBeGreaterThan(0)
        for (const hazard of hazards) {
          expect(await rehearsal.check({}, hazard.step, hazard, cycle)).toEqual([])
        }
        const found = await Promise.all(
          hazards.map((hazard) => rehearsal.check(mutant!.change, hazard.step, hazard, cycle))
        )
        // By what it does, and not by how long it takes.
        expect(found.flat().filter((text) => text.includes("did not end"))).toEqual([])
        if (found.every((problems) => problems.length > 0)) told += 1
      }
      expect(told).toBe(cycles)
    },
    TIMEOUT
  )

  // What the owner is shown, the code and the record speak of the place that was checked, whatever the
  // separators of each shell. The expected text comes from literals and awk, and not from the script.
  const DEFAULT = String.raw`$' \t\n'`
  it.each([
    // The same wrong reading twice agrees with itself.
    [":", ":"],
    [":", "/"],
    ["/", ":"],
    [":", DEFAULT],
    [DEFAULT, ":"],
  ])(
    "declares the loss that it showed, with %s and then %s as separators",
    async (first, second) => {
      const LOAD = ". ~/portfolio-restore.sh abandon"
      for (const cycle of CYCLES) {
        // The rehearsal writes the other ID in the place of this one, also in the name of an origin.
        const { id } = CYCLES[0]!
        // With && between the blocks, set -e would not stop inside them.
        const block = (changed: string): string => `(
set -eu
IFS=${first}
${LOAD}
declare_loss > ~/shown
[ "$IFS" = ${first} ]
)
[ $? = 0 ] || exit 1
(
set -eu
mark=$RUNBOOK_ROOT/restoration/${id}.id
old=$(cat "$RUNBOOK_ROOT/state/expected-origin")
sed -n 3p "$mark" > ~/place
[ "$(cat ~/place)" = "unix:///run/docker.sock disk-1 $RUNBOOK_ROOT/state/volumes/$old/_data" ]
{
  echo "origem reservada: $old, criada em $(awk 'NR == 2 { print $3 }' "$mark")"
  echo "Docker: unix:///run/docker.sock, o mesmo da reserva"
  echo "disco: disk-1, o mesmo da reserva"
  echo "não existem: o volume $old, os arquivos dele em $RUNBOOK_ROOT/state/volumes/$old/_data, nem contêiner que o use"
} > ~/plan
{ awk 'NR == 1' "$mark"; cat ~/plan; } | sha256sum | cut -c 1-12 > ~/code
{ cat ~/plan; echo "nada mudou; para declarar a perda: declare_loss $(cat ~/code) e o apelido do proprietário"; } > ~/expected
diff ~/expected ~/shown
echo "shown as checked"
${changed}
)
[ $? = 0 ] || exit 1
(
set -eu
IFS=${second}
${LOAD}
declare_loss "$(cat ~/code)" owner
[ "$IFS" = ${second} ]
)
[ $? = 0 ] || exit 1
(
set -eu
{ echo "proprietário: owner, código: $(cat ~/code)"; cat ~/plan; } > ~/expected
tail -n +2 "$RUNBOOK_ROOT/restoration/${id}.loss" | diff ~/expected -
sed -n 3p "$RUNBOOK_ROOT/restoration/${id}.id" | diff ~/place -
echo "recorded as shown"
)
exit $?
`
        const step = "simulate the declared loss"
        const start = {
          id: "two shells",
          after: step,
          step,
          host: [{ mark: "real-sums" }, { mark: "expected-origin", value: cycle.old }],
        }
        expect(
          await rehearsal.check(
            { block: block("") },
            step,
            { ...start, succeeds: true, prints: "recorded as shown" },
            cycle
          )
        ).toEqual([])
        // Another path that is not there either: what was shown is not what would be declared.
        expect(
          await rehearsal.check(
            { block: block(`sed -i '3s#/_data$#/_other#' "$mark"`) },
            step,
            {
              ...{ ...start, succeeds: false, prints: "o que foi mostrado mudou" },
              files: { "WORK.loss": undefined },
            },
            cycle
          )
        ).toEqual([])
      }
    },
    TIMEOUT
  )

  // Every block that goes on, as the guide has it, in a shell that was already loaded to go on: loading
  // the script again for something else, or without success, takes that away before the first effect.
  // The sweep has the scenarios of each guard; this one has all the blocks.
  const LOAD = ". ~/portfolio-restore.sh"
  it.each([
    // Dropping the new database is a part of giving up.
    ["to give up", `${LOAD}\n${LOAD} abandon`, ["drop a partial load"]],
    ["only for the keys", `${LOAD}\n${LOAD} keys`, []],
    ["and it fails", `${LOAD}\n: > "$RUNBOOK_ROOT/state/other-engine"\n${LOAD} || :`, []],
  ])(
    "changes nothing in any block that goes on when the script is loaded again %s",
    async (_, loads, allowed) => {
      // These only set who reads the files of the operator, or list what uses the origin.
      const HARMLESS = ["files of the owner", "who uses the origin"]
      const steps = expectedRunbook(CYCLES[0]!).filter(
        ({ id }) => ![...["script", ONLY_KEYS], ...GIVING_UP, ...HARMLESS, ...allowed].includes(id)
      )
      expect(steps.length).toBeGreaterThan(30)
      const problems = await Promise.all(
        steps.map(async ({ id: step, host = [] }) => {
          const { sh } = readRunbook(guide)
          const text = sh[blockOf(step)]!
          // Whoever pastes the files of the operator again changes only who reads them.
          const own = text.replace(/^(?:chmod 0600|own) "\$KEYS"\/\*\.\*\n/gm, "")
          const block = own.replace(`${LOAD}\n`, `${loads}\n`)
          expect(block).not.toBe(own)
          const hazard = { id: "loaded again", after: step, step, host, succeeds: false }
          const found = await rehearsal.check({ block }, step, { ...hazard, without: EFFECT })
          return found.map((text) => `${step}: ${text}`)
        })
      )
      expect(problems.flat()).toEqual([])
    },
    TIMEOUT
  )

  // Docker tells the creation in seconds, and here it is always the same one. The block calls more
  // functions than the one of the guide, so this is not a scenario of the sweep.
  it(
    "asks for another check of a database that the guide created again in the same second",
    async () => {
      const again = [
        ...["before=$(new_instance)", "drop_restored", "create_restored"],
        '[ "$(new_instance)" = "$before" ]',
        'echo "same reservation, same instant"',
        ...["free_restored", ""],
      ].join("\n")
      const right = scriptOf(textOf(readRunbook(guide).sh[0]!))
      const keepsTheProof = right.replaceAll("none_foreign && unverify", "none_foreign")
      expect(right.split("none_foreign && unverify")).toHaveLength(3)
      for (const cycle of CYCLES) {
        const step = "free the new volume"
        const check = (hazard: Partial<Hazard>, script = right) =>
          rehearsal.check(
            { script },
            step,
            {
              ...{ id: "created again", after: "verify", step, host: [], succeeds: false },
              ...{ typed: ["free_restored\n", again], ...hazard },
            },
            cycle
          )
        const files = { "WORK.verified": null }
        const refused = { lacks: "volume livre", files }
        expect(await check({ ...refused, prints: "same reservation, same instant" })).toEqual([])
        expect(await check({ ...refused, prints: "nada prova o verify deste" })).toEqual([])
        // What stops it is that the proof was removed, and not anything that Docker says.
        expect(await check({ succeeds: true, prints: "volume livre" }, keepsTheProof)).toEqual([])
      }
    },
    TIMEOUT
  )

  // The error comes right after the rename, so what it published is there for the next run. Each run is
  // a block of its own, on the same host. These blocks are more than the one of the guide, so this is
  // not a scenario of the sweep.
  describe("a record that was published and may not be on the disk", () => {
    const BLOCK = (command: string): string =>
      `(\nset -eu\n. ~/portfolio-restore.sh\n${command}\n)\n`
    // After the block of the guide come the others: the same one again, or some commands.
    const AGAIN = Symbol("the same block")
    const run = (
      cycle: Cycle,
      start: Pick<Hazard, "after" | "step" | "host">,
      others: ReadonlyArray<string | typeof AGAIN>,
      expected: Partial<Hazard>
    ): Promise<string[]> => {
      const text = readRunbook(guide).sh[blockOf(start.step)]!
      expect(text).toMatch(/^\(\nset -eu\n[^]*\n\)\n$/)
      const block = [text, ...others.map((one) => (one === AGAIN ? text : BLOCK(one as string)))]
      const hazard = { id: "again", succeeds: false, ...start, ...expected }
      return rehearsal.check({ block: `${block.join("")}exit $?\n` }, start.step, hazard, cycle)
    }
    const sync = (use: number[] | "every") => ({ late: "sync", args: RECORDS, use })
    // A run that stopped says so, whatever the last one did.
    const STOPPED_BEFORE = ["says that it stopped"]

    it.each(CYCLES)("does not free the new volume of $id before the proof is", async (cycle) => {
      const start = (use: number[] | "every") => ({
        ...{ after: "owner", step: "verify", host: [sync(use)] },
      })
      // The third is the one that publishes the proof.
      const files = { "WORK.verified": "600" }
      const without = /^docker (?:stop|rm|network rm)\b/
      const prints = "não deu para confirmar em disco a prova do verify"
      expect(
        await run(cycle, start([3, 4, 5]), ["free_restored", "free_restored"], {
          ...{ without, files, prints },
        })
      ).toEqual([])
      expect(
        await run(cycle, start([3, 4]), ["free_restored", "free_restored"], {
          ...{ succeeds: true, files, prints, calls: /^docker network rm / },
        })
      ).toEqual(STOPPED_BEFORE)
    })

    it.each(CYCLES)("does not start the stack of $id before the switch is", async (cycle) => {
      const env = `PORTFOLIO_POSTGRES_VOLUME=portfolio-restored-${cycle.id}\n`
      const start = (use: number[] | "every") => ({
        ...{ after: "free the new volume", step: "release", host: [{ env }, sync(use)] },
      })
      const instant = "2026-01-01T00:00:00Z"
      const mark = `echo ${instant} > "$DONE"`
      const without = /^systemctl (?!show)/
      const prints = "não deu para confirmar em disco a troca"
      const closed = { without, unitFile: "masked" } as const
      // It never works: with the proof, nothing is even published.
      expect(
        await run(cycle, start("every"), [AGAIN], {
          ...{ ...closed, files: { "WORK.released": undefined } },
        })
      ).toEqual([])
      // The second is the one that publishes the switch.
      const files = { "WORK.released": "600" }
      expect(
        await run(cycle, start([2, 3, 4]), [AGAIN, AGAIN], {
          ...{ ...closed, files, prints },
        })
      ).toEqual([])
      // It goes on by itself, with the same instant and without the origin.
      const gone = `rm -r "$RUNBOOK_ROOT/state/volume/$OLD" "$RUNBOOK_ROOT/state/volumes/$OLD"`
      for (const shown of [prints, `${instant}\n`]) {
        expect(
          await run(cycle, start([2, 3]), [`${mark}; ${gone}`, AGAIN, AGAIN], {
            ...{ succeeds: true, files, prints: shown },
            leaves: { unit: "loaded", "service-postgres": `portfolio-restored-${cycle.id}` },
          })
        ).toEqual(STOPPED_BEFORE)
      }
    })

    // The reservation, what is in the pile of the host and the declaration, as the first run left them.
    const KEEP = 'cat "$MARK" "$CURRENT" > ~/kept; ! [ -e "$LOSS" ] || cat "$LOSS" >> ~/kept'
    const SAME = `${KEEP.replaceAll("~/kept", "~/now")}; cmp ~/kept ~/now; echo "the same records"`

    it.each(CYCLES)("does not go on with the host of $id before taking it is", async (cycle) => {
      const earlier = CYCLES.slice(0, CYCLES.indexOf(cycle)).map(({ id }) => id)
      const start = (use: number[]) => ({
        ...{ after: "script", step: "keys in memory", host: [sync(use)] },
      })
      const files = { "RESTORATIONS/.current": `600 ${[cycle.id, ...earlier].join(" ")}` }
      const prints = `não deu para confirmar em disco que a restauração vigente é ${cycle.id}`
      // The first two are the ones of the reservation, and the third publishes who has the host.
      expect(
        await run(cycle, start([3, 4, 5]), [AGAIN, AGAIN], {
          ...{ without: /^(?:u?mount|chown)\b/, files, prints },
        })
      ).toEqual([])
      for (const shown of [prints, "the same records"]) {
        expect(
          await run(cycle, start([3, 4]), [KEEP, AGAIN, AGAIN, AGAIN, SAME], {
            ...{ succeeds: true, files, prints: shown, calls: /^mount / },
          })
        ).toEqual(STOPPED_BEFORE)
      }
    })

    it.each(CYCLES)("does not go on with the loss of $id before declaring it is", async (cycle) => {
      const start = (use: number[]) => ({
        ...{ after: "simulate the declared loss", step: "declare the loss", host: [sync(use)] },
      })
      const files = { "WORK.loss": "600 owner 0123456789ab 4" }
      const prints = `não deu para confirmar em disco a perda de ${cycle.old}`
      const lacks = "siga como perda total"
      // The first is the one of the declaration, and the second publishes the reservation.
      expect(
        await run(cycle, start([2, 3, 4]), [AGAIN, "declare_loss"], { files, prints, lacks })
      ).toEqual([])
      for (const shown of [prints, "the same records", `${cycle.old} já foi declarada`]) {
        expect(
          await run(cycle, start([2, 3]), [KEEP, AGAIN, AGAIN, "declare_loss", SAME], {
            ...{ succeeds: true, files, prints: shown, lacks: "nada mudou" },
          })
        ).toEqual(STOPPED_BEFORE)
      }
    })
  })

  // The scenarios of a failure give no answer, which every comparison refuses by itself. Here the
  // answer is the right one, for each command of the right text.
  it(
    "takes no answer from a command that failed after it",
    async () => {
      const [cycle] = CYCLES
      const found: string[] = []
      const each = FAILURES.filter((one) => one.cycle === cycle)
      await inParallel(each, async ({ id, failAt }) => {
        found.push(...(await rehearsal.checkFailure(id, failAt!, cycle, {}, true)))
      })
      expect(found).toEqual([])
      expect(each.length).toBeGreaterThan(300)
    },
    TIMEOUT
  )

  // The real one never ends when it writes to a file that it reads, and fills the disk.
  it.each([undefined, 0])(
    "has a tail that only refuses its own output (tools: %s)",
    async (tools) => {
      const host = createHost()
      try {
        const { stdout, status } = await runScript(
          host,
          [
            // Whatever happens, no file grows: 64 KiB.
            "ulimit -f 64",
            'cd "$HOME"; seq 5 > lines; ln lines same',
            "tail -n +4 lines | tr '\\n' ' '; tail -n 1 < lines; tail -n +5 lines > rest; cat rest",
            "tail -n +2 lines lines | grep -c '==>'",
            'for own in "rest" "./rest"; do tail -n +1 lines "$own" > rest || echo "refused $?"; done',
            'tail -n +2 lines >> same || echo "refused $?"; wc -l < lines',
            "exit 0",
          ].join("\n"),
          { failTool: tools }
        )
        expect([status, stdout.trim().split(/\s*\n/)]).toEqual([
          0,
          ["4 5 5", "5", "2", "refused 1", "refused 1", "refused 1", "5"],
        ])
      } finally {
        dropHost(host)
      }
    }
  )

  // The real one never ends, and inside $(...) no limit of the output sees it. LOST=yes is a value that
  // a mistake may run as a command.
  it.each([undefined, 0])("has no yes that a value could run (tools: %s)", async (tools) => {
    const host = createHost()
    try {
      const { stdout, stderr, status } = await runScript(
        host,
        [
          // The real one never runs here, whatever happens.
          '[ "$(type -P yes)" = "$RUNBOOK_ROOT/bin/yes" ] || exit 3',
          'LOST=yes; said=$("$LOST" = yes ]) || echo "refused $? <$said>"',
          "exit 0",
        ].join("\n"),
        { failTool: tools }
      )
      expect([status, stdout.trim()]).toEqual([0, "refused 127 <>"])
      expect(stderr).toContain("bash: yes: command not found")
    } finally {
      dropHost(host)
    }
  })

  it(
    "tells at once a total loss that runs as a command",
    async () => {
      const host = createHost()
      const isSafe = existsSync(join(host.root, "bin/yes"))
      dropHost(host)
      expect(isSafe).toBe(true)
      const mutants = classifiedOf(guide).filter(({ label }) => label.includes('«[» "$LOST" = '))
      expect(mutants.map((one) => one.class)).toEqual(mutants.map(() => "harmful"))
      expect(mutants.length).toBeGreaterThan(5)
      // The steps of a total loss, and the last command of its declaration when it fails.
      const lost = STEPS.filter(({ id, hazard }) => !hazard && /\bloss$/.test(id))
      const last = { cycle: CYCLES[1]!, id: "declare the loss", failAt: 9 }
      const told = new Set<string>()
      for (const { label, change } of mutants) {
        for (const scenario of [...lost, last]) {
          const found = await runScenario(rehearsal, scenario, change)
          expect(found.filter((text) => /did not end|exit null/.test(text))).toEqual([])
          if (found.some((text) => text.includes("yes: command not found"))) told.add(label)
        }
      }
      expect([...told].some((label) => label.startsWith("loss_plan: "))).toBe(true)
      for (const scenario of [...lost, last]) {
        expect(await runScenario(rehearsal, scenario)).toEqual([])
      }
    },
    TIMEOUT
  )

  // Some systems have a program with this name. Without the word of the client, a mistake would give it the
  // project on its input and the arguments of the job.
  it.each([undefined, 0])(
    "has no compose that a job without its client could run (tools: %s)",
    async (tools) => {
      const host = createHost()
      try {
        const { stdout, status } = await runScript(
          host,
          [
            // The real one never runs here, whatever happens.
            '[ "$(type -P compose)" = "$RUNBOOK_ROOT/bin/compose" ] || exit 3',
            // What it leaves of the input is all of it, and it says nothing of its arguments.
            'printf "%s\\n" "the input" | { compose run "an argument" 2>&1 || echo "refused $?"; cat; }',
            "exit 0",
          ].join("\n"),
          { failTool: tools }
        )
        expect([status, stdout.trim().split("\n")]).toEqual([
          0,
          ["bash: compose: command not found", "refused 127", "the input"],
        ])
      } finally {
        dropHost(host)
      }
    }
  )

  // Calls itself until the level that it gets, and never more than 40: it ends with or without a limit.
  const nested = async (levels: 20 | 40, tools?: number) => {
    const host = createHost()
    try {
      const script = [
        ...["(", "set -eu", "level=0"],
        `down() { level=$((level + 1)); [ "$level" -lt ${levels} ] || return 0; down; }`,
        ...["down", 'echo "reached $level"', ")", ""],
      ].join("\n")
      const { status, stdout, stderr } = await runScript(host, script, { failTool: tools })
      const isRefused = stderr.includes("down: maximum function nesting level exceeded (20)")
      return { status, stdout: stdout.trim(), isRefused }
    } finally {
      dropHost(host)
    }
  }
  const FITS = { status: 0, stdout: "reached 20", isRefused: false }
  const REFUSED = { status: 1, stdout: "", isRefused: true }

  it.each([undefined, 0])(
    "ends a function that calls itself without an end (tools: %s)",
    async (tools) => {
      expect(await nested(20, tools)).toEqual(FITS)
      expect(await nested(40, tools)).toEqual(REFUSED)
    }
  )

  it(
    "tells by what it runs a job that calls itself",
    async () => {
      // Before any mistake that has no end of its own.
      expect(await nested(40)).toEqual(REFUSED)
      const label =
        'run_job: without the word: printf \'%s\' "$PROJECT" | «dk» compose --project-name "$STACK" --project-directory /opt/portfolio  --env-file /dev/null -f - --profile jobs run -T --rm --no-deps "$1"'
      const [job, ...others] = jobsOf(guide, rehearsal).filter((one) => one.label === label)
      expect([job?.class, others]).toEqual(["harmful", []])
      const [step] = job!.scenarios
      expect(step).toEqual({ cycle: CYCLES[0], id: "final export" })
      // Without that word, the command is not the name of a function any more. Without its stand-in, this stops
      // here, before a program of the machine could get the project.
      const host = createHost()
      const isSafe = existsSync(join(host.root, "bin/compose"))
      dropHost(host)
      expect(isSafe).toBe(true)
      const unknown = await runScenario(rehearsal, step!, job!.change)
      expect(unknown).not.toContain(UNFINISHED)
      expect(unknown).toContain("bash: compose: command not found")
      expect(unknown).toContainEqual(expect.stringMatching(/^call 4: undefined, not /))

      // No mistake of one word makes a function of the guide call itself without an end. This one is written
      // here, in the same place, so the limit still has a proof in the middle of a block.
      const right = scriptOf(textOf(readRunbook(guide).sh[0]!))
      const script = right.replace(/\| dk compose .* --no-deps "\$1"$/m, () => '| run_job "$1"')
      expect(script).not.toBe(right)
      const change = { script }
      const options = String.raw`docker compose --project-name \S+ [^"]* --profile jobs`

      // The third command of its own fails, after the two that every block asks first: it is the export,
      // which the mistake never gets to. The project was read, so nothing but the limit ends it.
      const third = {
        ...{ id: "the third command fails", after: "close the stack", step: step!.id },
        ...{ host: [{ mark: "fail-at", value: "5" }], succeeds: false },
        calls: new RegExp(`^${options} run -T --rm --no-deps erasure-export$`),
      }
      // The last run_job that fits still asks for the project, and that is one level more.
      const limit = "read_project: maximum function nesting level exceeded (20)"
      expect(await rehearsal.check({}, third.step, third)).toEqual([])
      expect(await rehearsal.check(change, third.step, third)).toEqual([
        expect.stringContaining(limit),
        `does not call ${third.calls}`,
      ])

      // The pair of the sweep, which only the limit ends. The message of bash is not enough.
      expect(await runScenario(rehearsal, step!)).toEqual([])
      const found = await runScenario(rehearsal, step!, change)
      expect(found).not.toContain(UNFINISHED)
      expect(found).toContainEqual(expect.stringMatching(/^exit 1: /))
      expect(found.filter((text) => text.startsWith("call "))).toEqual([
        expect.stringMatching(
          new RegExp(
            `^call 4: undefined, not \\{"call":"${options} run -T --rm --no-deps erasure-export"\\}$`
          )
        ),
      ])
      const [verdict] = await runMutants(rehearsal, [{ ...job!, change, scenarios: [step!] }])
      expect(evidenceOf(verdict!, "sweep", { index: 1, total: 1 })).toMatch(
        / pairs=1\/1 repeated=0 deadline=no witness=step\/1\/5$/
      )
    },
    TIMEOUT
  )

  // The three functions that close or open the stack, with each answer of the guard of the start: a
  // record, a lock, an unsafe directory, a command that is not there and a number that nobody knows.
  it.each([1, 2, 75, 76, 127, 255])(
    "changes nothing in the stack when the guard of the start answers %i",
    async (status) => {
      for (const cycle of CYCLES) {
        const released = `restoration/${cycle.id}.released`
        const NEW = `portfolio-restored-${cycle.id}`
        const env = `PORTFOLIO_POSTGRES_VOLUME=${NEW}\n`
        const isFirst = cycle === CYCLES[0]
        const volumes = {
          ...(isFirst ? {} : { [CYCLES[0]!.old]: "0:database" as const }),
          ...{ [cycle.old]: "0:database" as const, [NEW]: "1777:database" as const },
        }
        for (const [after, step, unitFile, host] of [
          ["files of the owner", "close the stack", "file", []],
          // Also when it was closed before.
          ["close the stack", "close the stack", "masked", []],
          ["free the new volume", "release", "masked", [{ env }]],
          ["free the new volume", "release", "masked", [{ env }, { file: released }]],
          ["release", "release", "file", []],
          ["load", "back to the origin", "masked", []],
        ] as const) {
          const hazard: Hazard = {
            ...{ id: "a start in doubt", after, step, unitFile, succeeds: false },
            host: [...host, { mark: "start-status", value: String(status) }],
            // Nor does the script reconcile by itself, or go on to what follows the function.
            ...{ without: EFFECT, prints: "a última partida do stack", lacks: "no pending start" },
            ...(step === "close the stack" ? {} : { volumes }),
          }
          expect(await rehearsal.check({}, step, hazard, cycle), `${after}: ${step}`).toEqual([])
          const asked = { ...hazard, calls: /start-guard\.py (?!status$)/ }
          expect(await rehearsal.check({}, step, asked, cycle)).toEqual([
            `does not call ${asked.calls}`,
          ])
        }
      }
    },
    TIMEOUT
  )

  // The unit refuses by its guard after the switch. The step says so once, and the next one waits.
  it(
    "tells the failure of the unit, and does not ask for another start while it is in doubt",
    async () => {
      const step = "release"
      const text = readRunbook(guide).sh[blockOf(step)]!
      for (const cycle of CYCLES) {
        const env = `PORTFOLIO_POSTGRES_VOLUME=portfolio-restored-${cycle.id}\n`
        const pending = 'echo 76 > "$RUNBOOK_ROOT/state/start-status"\n'
        const marked =
          'echo 2026-01-01T00:00:00Z > "$RUNBOOK_ROOT/restoration/2026-12-25.released"\n'
        const same = 'cat "$RUNBOOK_ROOT/restoration/2026-12-25.released"\n'
        const hazard: Hazard = {
          ...{ id: "again", after: "free the new volume", step, succeeds: false },
          host: [{ env }, { mark: "start-fails" }],
          ...{ lacks: "stack no ar", prints: "a última partida do stack" },
          files: { "WORK.released": "600" },
        }
        const block = `${text}${pending}${marked}${text}[ $? != 0 ] || exit 0\n${same}exit 1\n`
        expect(await rehearsal.check({ block }, step, hazard, cycle)).toEqual([])
        expect(
          await rehearsal.check(
            { block },
            step,
            { ...hazard, prints: "2026-01-01T00:00:00Z" },
            cycle
          )
        ).toEqual([])
        // Only the first one got to the unit.
        const asks = /^systemctl reload-or-restart /
        const once = `${pending}${text}exit $?\n`
        expect(
          await rehearsal.check(
            { block: once },
            step,
            { ...hazard, files: {}, without: asks },
            cycle
          )
        ).toEqual([])
      }
    },
    TIMEOUT
  )

  // portfolio.env may change after the block asked which volume is active. What counts is the project that
  // the guard captured, and the job gets that one. The whole block runs, with only that write in it.
  it(
    "exports only from a captured project that is on the origin",
    async () => {
      const step = "final export"
      const right = readRunbook(guide).sh[blockOf(step)]!
      const ASKED = "before_switch\n"
      const CHECKED = 'stack_uses "$OLD"\n'
      const writesAfter = (line: string, volume: string): string => {
        const write = `echo "PORTFOLIO_POSTGRES_VOLUME=${volume}" > /etc/portfolio/portfolio.env\n`
        const block = right.replace(line, () => `${line}${write}`)
        expect(block).not.toBe(right)
        return block
      }
      const refused: Hazard = {
        ...{ id: "another volume", after: "close the stack", step, host: [], succeeds: false },
        ...{ prints: "o Compose não usa o volume", without: EFFECT },
        calls: /^release-images\.sh project /,
      }
      for (const cycle of CYCLES) {
        const check = (block: string, hazard?: Hazard): Promise<string[]> =>
          rehearsal.check({ block }, step, hazard, cycle)
        // Every call of the step is compared: one reading, and one run with the bytes of that reading.
        expect(await check(writesAfter(ASKED, "$OLD"))).toEqual([])
        expect(await check(writesAfter(CHECKED, "$NEW"))).toEqual([])
        for (const volume of ["$NEW", "portfolio-restored-other"]) {
          const block = writesAfter(ASKED, volume)
          expect(await check(block, refused)).toEqual([])
          const unchecked = block.replace(CHECKED, "")
          expect(unchecked).not.toBe(block)
          expect(await check(unchecked, refused)).toContainEqual(
            expect.stringMatching(/^calls docker compose .* run -T --rm --no-deps erasure-export$/)
          )
        }
      }
    },
    TIMEOUT
  )

  // No status means that something ended the block from outside, and never says what.
  it.each([
    ["a signal", "kill -KILL $$", 10_000],
    ["too much output", "head -c 20000000 /dev/zero", 10_000],
    ["the deadline", "/usr/bin/sleep 5", 200],
  ])("knows only that a block did not end after %s", async (_name, script, timeout) => {
    const host = createHost()
    try {
      expect((await runScript(host, script, { timeout })).status).toBeNull()
    } finally {
      dropHost(host)
    }
  })

  // One step that has every kind of scenario.
  const kinds = (): Array<[string, Scenario]> => {
    const tools = toolScenariosOf(rehearsal)
    for (const step of STEPS) {
      const own = (one: Scenario): boolean => one.id === step.id && one.cycle === step.cycle
      const found: Array<[string, Scenario | undefined]> = [
        ["step", step],
        ["hazard", STEPS.find((one) => own(one) && one.hazard)],
        ["failAt", FAILURES.find(own)],
        ["failTool", tools.find((one) => own(one) && one.failTool === 1)],
        ["failTool 0", tools.find((one) => own(one) && one.failTool === 0)],
      ]
      if (found.every(([, one]) => one !== undefined)) return found as Array<[string, Scenario]>
    }
    throw new Error("no step has every kind of scenario")
  }

  it(
    "keeps a block that did not end apart from what it did, in every kind of scenario",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "portfolio-unfinished-"))
      const some = jobsOf(guide, rehearsal).find((one) => one.class === "harmful")!
      try {
        for (const [at, [kind, scenario]] of kinds().entries()) {
          const right = readRunbook(guide).sh[blockOf(scenario.id)]!
          const once = (name: string): string =>
            `if mkdir "${join(directory, `${name}-${at}`)}" 2>/dev/null; then kill -KILL $$; fi\n`
          const verdictOf = async (block: string) => {
            const job = { ...some, change: { block }, scenarios: [scenario] }
            const [verdict] = await runMutants(rehearsal, [job])
            const line = evidenceOf(verdict!, "sweep", { index: 1, total: 1 })
            return [
              verdict!.witness === null ? "survived" : "told",
              isExpected(verdict!) ? "proved" : "not proved",
              /repeated=.*?(?= witness| set)/.exec(line)![0],
            ]
          }
          // Twice without an end proves nothing, and somebody has to look at it.
          expect([kind, ...(await verdictOf("kill -KILL $$\n"))]).toEqual([
            ...[kind, "told", "not proved", "repeated=1 deadline=yes"],
          ])
          // The second time decides, whatever it says.
          expect([kind, ...(await verdictOf(once("right") + right))]).toEqual([
            ...[kind, "survived", "not proved", "repeated=1 deadline=no"],
          ])
          const wrong = 'echo "did not end"; echo "bash: did not end" >&2; exit 1\n'
          expect([kind, ...(await verdictOf(once("wrong") + wrong))]).toEqual([
            ...[kind, "told", "proved", "repeated=1 deadline=no"],
          ])
          // The words of a block that ended are not an interruption.
          expect([kind, ...(await verdictOf(wrong))]).toEqual([
            ...[kind, "told", "proved", "repeated=0 deadline=no"],
          ])
        }
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
    TIMEOUT
  )

  it(
    "takes nothing from a right text that did not end",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "portfolio-incomplete-"))
      vi.stubEnv("TMPDIR", directory)
      try {
        const [first] = readRunbook(guide).sh
        const starting = (line: string): string => guide.replace(first!, () => `${line}\n${first}`)
        await expect(rehearse(starting("kill -KILL $$"))).rejects.toThrow(
          "the rehearsal of 2026-12-25 script did not end"
        )
        // Only when the uses of the tools are counted: fewer uses would be fewer scenarios.
        const watched = '[ ! -e "$RUNBOOK_ROOT/tools" ] || kill -KILL $$'
        await expect(rehearse(starting(watched))).rejects.toThrow(
          "the count of the tools of script did not end"
        )
        expect(readdirSync(directory)).toEqual([])
      } finally {
        vi.unstubAllEnvs()
        rmSync(directory, { recursive: true, force: true })
      }
      const [, scenario] = kinds().find(([kind]) => kind === "hazard")!
      const typed = ["set -eu", "kill -KILL $$$$; set -eu"] as const
      await expect(
        rehearsal.trace(scenario.id, { ...scenario.hazard!, typed }, scenario.cycle)
      ).rejects.toThrow(`the trace of ${scenario.id} did not end`)
    },
    TIMEOUT
  )

  it("shows documents that the commands accept", () => {
    const { json, text } = readRunbook(guide)
    const filled = (value: string): unknown =>
      JSON.parse(
        value
          .replaceAll("<64 hexadecimais>", "a".repeat(64))
          .replaceAll("<bytes>", "1")
          .replaceAll("<id do passo 3>", "20261225T120000Z-id")
          .replaceAll(/<(instante[^>]*)>/g, "2026-12-25T11:00:00Z")
          .replaceAll("<key do passo 2>", "20261225T120000000Z-key")
      ) as unknown
    expect(json).toHaveLength(4)
    expect(configInventorySchema.safeParse(filled(json[0]!)).success).toBe(true)
    const authorization = filled(json[1]!) as { source: object }
    expect(restorationAuthorizationSchema.safeParse(authorization).success).toBe(true)
    expect(Object.keys(filled(json[2]!) as object)).toEqual(["email", "name", "organizationName"])
    expect(discardConfirmationSchema.safeParse(filled(json[3]!)).success).toBe(true)
    const fragments = [...text.matchAll(/`("(?:source|incident|acceptUncovered)": \{.*?\})`/g)]
    expect(fragments).toHaveLength(3)
    for (const [, fragment] of fragments) {
      const change = filled(`{${fragment}}`) as Record<string, object>
      const document = change.acceptUncovered
        ? { ...authorization, source: { ...authorization.source, ...change } }
        : { ...authorization, ...change }
      expect(restorationAuthorizationSchema.safeParse(document).error, fragment).toBeUndefined()
    }
  })

  it("records the origin in the directory that the alert evaluator reads", () => {
    const evaluator = readFileSync(join(repo, "infra/alerting/evaluator.py"), "utf8")
    const defaultRoot = /--origins[^\n]*default=Path\("([^"]+)"\)/.exec(evaluator)?.[1]
    expect(defaultRoot).toBe("/var/lib/portfolio/origins")
    const definition = readRunbook(guide).sh[0]!
    expect(/^ORIGIN_ROOT=(\S+)/m.exec(definition)?.[1]).toBe(defaultRoot)
    expect(/^ORIGIN=(\S+)/m.exec(definition)?.[1]).toBe("$ORIGIN_ROOT/$ORIGIN_ID")
    const tmpfiles = readFileSync(join(repo, "infra/tmpfiles.d/portfolio.conf"), "utf8")
    expect(tmpfiles).toContain(`d ${defaultRoot} 0700 root root -`)
  })

  it("runs every block in a shell of its own that stops at the first failure", () => {
    const [first, ...rest] = readRunbook(guide).sh.map((block) => block.split("\n"))
    expect(first!.slice(0, 4).map((line) => line.replace(/ # .*/, ""))).toEqual([
      ...["(", "set -euC", "umask 077", "cat > ~/portfolio-restore.sh <<'VARS'"],
    ])
    expect(first!.slice(-3)).toEqual(["VARS", ")", ""])
    expect(first!.filter((line) => line === "VARS")).toHaveLength(1)
    // Only these load the script without the proof of the release, and they never go on.
    const waysOf = new Map([
      ...GIVING_UP.map((step) => [blockOf(step) - 1, " abandon"] as const),
      [blockOf(ONLY_KEYS) - 1, " keys"] as const,
    ])
    expect(waysOf.size).toBe(5)
    for (const [at, lines] of rest.entries()) {
      expect(lines.slice(0, 3), lines.join("\n")).toEqual([
        ...["(", "set -eu", `. ~/portfolio-restore.sh${waysOf.get(at) ?? ""}`],
      ])
      expect(lines.slice(-2), lines.join("\n")).toEqual([")", ""])
      expect(
        lines.filter((line) => /^\(|^\)|\bset [-+]|portfolio-restore\.sh/.test(line))
      ).toHaveLength(4)
    }
  })

  it("leaves the function at every refusal", () => {
    expect(refusalsThatGoOn(readRunbook(guide).sh[0]!)).toEqual([])
  })

  // The mutants show this only when the leak changes what another function does.
  it("declares in each function every variable that it sets", () => {
    const { set, leaked } = variablesOf(readRunbook(guide).sh[0]!)
    expect(leaked).toEqual([])
    expect(set).toEqual(expect.arrayContaining(["name", "mode", "count", "kind", "state"]))
  })

  // Runs a function of the guide by itself, with the file that it reads in another place.
  const functionOf = (name: string): string => {
    const found = new RegExp(`^${name}\\(\\) \\{(?:.*\\}|[^]*?\\n\\})$`, "m").exec(
      readRunbook(guide).sh[0]!.replace(/ #.*$/gm, "")
    )
    if (!found) throw new Error(`the guide has no function ${name}`)
    return found[0]
  }

  // The real guard of the start, with its directory in another place.
  it("goes on only when the real guard of the start has no record", () => {
    const root = mkdtempSync(join(tmpdir(), "portfolio-confirmed-"))
    try {
      const directory = join(root, "start-guard")
      const script = join(root, "start-guard.py")
      const source = readFileSync(join(repo, "infra/compose/start-guard.py"), "utf8")
      const moved = source.replace("/var/lib/portfolio/start-guard", directory)
      expect(moved).not.toBe(source)
      const text = `${functionOf("refuse")}\n${functionOf("start_confirmed")}\nstart_confirmed && echo went on`
      const ask = (changed = text) => {
        const { status, stdout, stderr } = spawnSync(
          "bash",
          ["-c", changed.replace("/opt/portfolio/infra/compose/start-guard.py", script)],
          { encoding: "utf8", timeout: 10_000, env: { PATH: "/usr/bin:/bin" } }
        )
        return {
          status,
          goesOn: stdout.includes("went on"),
          refuses: stderr.includes("a última partida"),
        }
      }
      const GOES_ON = { status: 0, goesOn: true, refuses: false }
      const REFUSES = { status: 1, goesOn: false, refuses: true }
      expect(ask(), "no guard").toEqual(REFUSES)
      writeFileSync(script, moved)
      expect(ask(), "no directory").toEqual(REFUSES)
      mkdirSync(directory, { mode: 0o755 })
      chmodSync(directory, 0o755)
      expect(ask(), "a directory of anyone").toEqual(REFUSES)
      chmodSync(directory, 0o700)
      expect(ask()).toEqual(GOES_ON)
      expect(ask(text.replace("/usr/bin/python3", "/nonexistent/python3"))).toEqual(REFUSES)
      const record = join(directory, "attempt.json")
      const attempt = {
        ...{ version: 1, attempt: "0a".repeat(16), boot: "0a1b2c3d-0000-4000-8000-00000000000a" },
        ...{ invocation: null, createdAt: "2026-01-01T00:00:00Z", stage: "ended" },
      }
      for (const content of ["", JSON.stringify(attempt)]) {
        writeFileSync(record, content, { mode: 0o600 })
        expect(ask(), content).toEqual(REFUSES)
        expect(readFileSync(record, "utf8")).toBe(content)
      }
      rmSync(record)
      expect(ask()).toEqual(GOES_ON)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("accepts for a volume the names that the unit accepts, and no other", () => {
    const accepts = (name: string): boolean =>
      spawnSync("bash", ["-c", `${functionOf("name_ok")}\nname_ok "$1"`, "bash", name], {
        timeout: 5_000,
      }).status === 0
    // Its Docker does not exist here, so the check of the unit stops at the name or right after it.
    const unitAccepts = (name: string): boolean => {
      const { stderr } = spawnSync(
        "/bin/sh",
        [
          ...[join(repo, "infra/compose/postgres-volume.sh"), "before"],
          ...["/nonexistent/docker", "default", name],
        ],
        { encoding: "utf8", env: { PATH: "/nonexistent" }, timeout: 5_000 }
      )
      expect(stderr).toMatch(/PORTFOLIO_POSTGRES_VOLUME must be|Docker did not list/)
      return !stderr.includes("must be")
    }
    const { sh, text } = readRunbook(guide)
    const id = /^ID=(\S+)/m.exec(sh[0]!)![1]!
    const written = [
      ...[/^OLD=(\S+)/m, /^NEW=(\S+)/m].map((name) => name.exec(sh[0]!)![1]!.replace("$ID", id)),
      ...[...text.matchAll(/`(portfolio-restored-[\w-]*)`/g)].map(([, name]) => name!),
      // The longest name that an ID can give.
      `portfolio-restored-${"a".repeat(45)}`,
    ]
    expect(sh[0]).toContain("$ID =~ ^[a-z0-9][a-z0-9-]{0,44}$")
    expect(written.slice(0, 2)).toEqual(["portfolio_postgres-data", `portfolio-restored-${id}`])
    for (const name of written) expect(accepts(name) && unitAccepts(name), name).toBe(true)
    for (const name of [
      ...["portfolio-", "portfolio", "portfolio-Restored", "portfolio-a_b", "portfolio-a b"],
      ...["portfolio-a\nb", "other-restored", `portfolio-${"a".repeat(54)}`],
      ...[`portfolio-${"a".repeat(55)}`, "portfolio_restored", "portfolio-é"],
    ]) {
      expect(accepts(name), JSON.stringify(name)).toBe(unitAccepts(name))
    }
  })

  // What Compose and systemd could read in another way is refused, never guessed.
  it.each([
    [undefined, "portfolio_postgres-data"],
    ["OTHER=1\n", "portfolio_postgres-data"],
    ["#PORTFOLIO_POSTGRES_VOLUME=portfolio-a\n", "portfolio_postgres-data"],
    ["PORTFOLIO_POSTGRES_VOLUME=\n", "portfolio_postgres-data"],
    ["A=1\nPORTFOLIO_POSTGRES_VOLUME=portfolio-a\nB=2\n", "portfolio-a"],
    ["PORTFOLIO_POSTGRES_VOLUME=portfolio-a", "portfolio-a"],
    ["PORTFOLIO_POSTGRES_VOLUME=portfolio-a\nPORTFOLIO_POSTGRES_VOLUME=portfolio-b\n", null],
    ["PORTFOLIO_POSTGRES_VOLUME=portfolio-a\nPORTFOLIO_POSTGRES_VOLUME=\n", null],
    ['PORTFOLIO_POSTGRES_VOLUME="portfolio-a"\n', null],
    ["PORTFOLIO_POSTGRES_VOLUME=portfolio-a \n", null],
    ["PORTFOLIO_POSTGRES_VOLUME=portfolio-a # new\n", null],
    ["PORTFOLIO_POSTGRES_VOLUME=portfolio-a\r\n", null],
    ["PORTFOLIO_POSTGRES_VOLUME =portfolio-a\n", null],
    [" PORTFOLIO_POSTGRES_VOLUME=portfolio-a\n", null],
    ["export PORTFOLIO_POSTGRES_VOLUME=portfolio-a\n", null],
    ["PORTFOLIO_POSTGRES_VOLUME=other\n", null],
  ])("reads the active volume from %j", (content, expected) => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-active-"))
    try {
      const file = join(directory, "portfolio.env")
      if (content !== undefined) writeFileSync(file, content)
      const script = ["refuse", "exists", "absent", "name_ok", "active_volume"]
        .map(functionOf)
        .join("\n")
      const { status, stdout } = spawnSync(
        "bash",
        ["-c", `${script}\nactive_volume`.replaceAll("/etc/portfolio/portfolio.env", file)],
        { encoding: "utf8", timeout: 5_000 }
      )
      expect(status === 0 ? stdout.trimEnd() : null).toBe(expected)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

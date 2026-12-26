import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { EXPECTED_RUNBOOK, HAZARDS, type Hazard } from "./testing/runbook-expected.ts"
import { readRunbook, rehearse, type Change, type Rehearsal } from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
const TIMEOUT = 900_000
// Blocks that write ~/portfolio-restore.sh: their functions run in every other block.
const SCRIPTS = [0, 21]

// Lines as the shell reads them: without comments and with the continuations joined.
const statementsOf = (block: string): string[] =>
  block
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, "").trimEnd())
    .filter((line) => line.trim() !== "")

// What an operator or an editor could write in the place of each field.
const SWAPS: ReadonlyArray<readonly [string, string]> = [
  ["$OPS_IMAGE", "$API_IMAGE"],
  ["$PG_IMAGE", "$OPS_IMAGE"],
  ["$OLD", "$NEW"],
  ["$NEW", "$OLD"],
  ["$API_IMAGE", "$OPS_IMAGE"],
  ["$R2_NET", "$NEW"],
  ["$ORIGIN", "$WORK"],
  ["$KEYS", "$WORK"],
  ["--dry-run", "--confirm"],
  ["--list", "--set"],
  ["--pid host", "--pid private"],
  ["--internal", "--attachable"],
  ["ALL", "NET_RAW"],
  ["DAC_OVERRIDE", "SYS_ADMIN"],
  ["SYS_PTRACE", "SYS_ADMIN"],
  ["none", "bridge"],
  ["0:0", "70:70"],
  ["postgres", "worker"],
  ["erasure-export", "backup"],
  [",readonly", ""],
  [":ro", ":rw"],
  ["access=ro", "access=rw"],
  ["access=rw", "access=ro"],
  ["load", "merge"],
  ["merge", "verify"],
  ["verify", "load"],
  ["migrate.js", "bootstrap-owner.js"],
  ["bootstrap-owner.js", "provision-roles.js"],
  ["provision-roles.js", "migrate.js"],
  ["fetch-backup.js", "restore-backup.js"],
  ["restore-backup.js", "isolated-origin.js"],
  ["isolated-origin.js", "restore-backup.js"],
  ["erasure-recompose.js", "erasure-export.js"],
  ["register", "discard"],
  ["discard", "recover"],
  ["recover", "register"],
  ["status", "discard"],
  ["seal_origin", "unseal_origin"],
  ["unseal_origin", "seal_origin"],
  ["close_stack", "open_stack"],
  ["open_stack", "close_stack"],
  ["mask", "disable"],
  ["reload-or-restart", "try-restart"],
  ["enable", "disable"],
  ["volume rm", "volume prune"],
  ["&&", "||"],
  ["||", "&&"],
  ["!=", "="],
  ["-z", "-n"],
  ["-n", "-z"],
  ["return 1", "return 0"],
  ["return 0", "return 1"],
]

const isAssignment = (line: string): boolean =>
  /^\s*(?:local .*|[A-Za-z_]+=\S*|\w+=\$\(.*\))$/.test(line)
const isBoundary = (line: string): boolean =>
  /^(?:\w+\(\) \{.*|\}|VARS|cat >>? .*|umask 077)$/.test(line)

type Mutant = { name: string; line: string; text: string }
const mutantsOf = (block: string): Mutant[] => {
  const lines = statementsOf(block)
  const mutants: Mutant[] = []
  const add = (name: string, at: number, replaced: string[]): void => {
    const text = [...lines.slice(0, at), ...replaced].join("\n")
    mutants.push({ name, line: lines[at]!.trim(), text: `${text}\n` })
  }
  lines.forEach((line, at) => {
    const rest = lines.slice(at + 1)
    if (line.startsWith(". ~/") || line === "VARS" || line.startsWith("cat >")) return
    add("without", at, rest)
    const next = lines[at + 1]
    // The order of definitions and of plain assignments says nothing.
    const isFixed = (one: string): boolean => isAssignment(one) || isBoundary(one)
    if (next !== undefined && !isFixed(line) && !isFixed(next)) {
      add("after the next", at, [next, line, ...rest.slice(1)])
    }
    const words = [...line.matchAll(/(?:"(?:[^"]|\$\([^)]*\))*"|'[^']*'|[^\s"'])+/g)]
    for (const word of words.length > 1 ? words : []) {
      const without = line.slice(0, word.index) + line.slice(word.index + word[0].length)
      add(`without the word ${word[0]}`, at, [without, ...rest])
    }
    for (const [from, to] of SWAPS) {
      const pattern = new RegExp(
        `(?<![\\w-])${from.replace(/[$.|*+?^()[\]{}\\]/g, "\\$&")}(?![\\w-])`,
        "g"
      )
      for (const found of line.matchAll(pattern)) {
        const swapped = line.slice(0, found.index) + to + line.slice(found.index + from.length)
        add(`${to || "nothing"} for ${from}`, at, [swapped, ...rest])
      }
    }
  })
  return mutants.filter(({ text }, at) => mutants.findIndex((one) => one.text === text) === at)
}

// Mutants that leave the runbook as safe as before, and why.
const HARMLESS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^after the next: chmod 0600 "\$KEYS"/, "the owner and the mode do not depend on each other"],
  [/^after the next: keys_in_ram$/, "it only warns here; every job refuses by itself"],
  [/^after the next: (?:dk volume rm "\$OLD"|rm -f "\$SEAL"|dk exec "\$ACTIVE")/, "final checks"],
  [/^without the word "\$WORK": install/, "the next line creates it, with the same permission"],
  [/^without the word -f: rm -f "\$SEAL"$/, "only silences a file that never existed"],
]

// Takes minutes, so it stays out of the unit suite: more than a thousand wrong versions of the guide,
// each one run like the right one in runbook.test.ts.
describe("mistakes in the restoration runbook (Spec 004, 8.2)", () => {
  let rehearsal: Rehearsal
  beforeAll(async () => {
    rehearsal = await rehearse(guide)
  }, TIMEOUT)
  afterAll(() => rehearsal?.dispose())

  it(
    "sees every removal, exchange and change of order",
    async () => {
      const { sh } = readRunbook(guide)
      const functions = SCRIPTS.map((block) => statementsOf(sh[block]!))
      const bodyOf = (text: string): string =>
        text.slice(text.indexOf("<<'VARS'\n") + 9, text.indexOf("\nVARS"))
      const originals = functions.map((lines) => bodyOf(`${lines.join("\n")}\n`))
      const jobs: Array<{ mutant: Mutant; change: Change; steps: Array<[string, Hazard?]> }> = []
      const stepsFrom = (id: string): Array<[string, Hazard?]> => [
        [id],
        ...HAZARDS.filter(({ step }) => step === id).map((hazard): [string, Hazard] => [
          id,
          hazard,
        ]),
      ]
      sh.forEach((block, index) => {
        const at = SCRIPTS.indexOf(index)
        for (const mutant of mutantsOf(block)) {
          const { id } = EXPECTED_RUNBOOK[index]!
          if (at < 0 || !mutant.text.includes("\nVARS")) {
            jobs.push({ mutant, change: { block: mutant.text }, steps: stepsFrom(id) })
            continue
          }
          const body = bodyOf(mutant.text)
          if (body === originals[at]) {
            jobs.push({ mutant, change: { block: mutant.text }, steps: stepsFrom(id) })
            continue
          }
          // The script on the host still has its comments, so it is rebuilt from the statements.
          const script = (text: string): string =>
            [originals[0]!, ...(text.includes("ACTIVE=") ? [originals[1]!] : [])]
              .map((part) => (part === originals[at] ? body : part))
              .join("\n") + "\n"
          const name = /^(\w+)\(\)/m.exec(
            originals[at]!.slice(0, originals[at]!.indexOf(mutant.line) + mutant.line.length)
              .split("\n")
              .filter((line) => /^\w+\(\)/.test(line))
              .at(-1) ?? ""
          )?.[1]
          const isUsedBy = (id: string): boolean => {
            const own = sh[EXPECTED_RUNBOOK.findIndex((step) => step.id === id)]!
            return name === undefined || new RegExp(`\\b${name}\\b`).test(own)
          }
          const steps = EXPECTED_RUNBOOK.slice(at === 0 ? 1 : SCRIPTS[1]! + 1).flatMap((step) =>
            stepsFrom(step.id)
          )
          jobs.push({
            mutant,
            change: { script },
            steps: [
              ...steps.filter(([id]) => isUsedBy(id)),
              ...steps.filter(([id]) => !isUsedBy(id)),
            ],
          })
        }
      })
      const survived: string[] = []
      const used = new Set<RegExp>()
      const queue = [...jobs]
      const worker = async (): Promise<void> => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          const { mutant, change, steps } = job
          const label = `${mutant.name}: ${mutant.line}`
          const harmless = HARMLESS.find(([pattern]) => pattern.test(label))
          if (harmless) {
            used.add(harmless[0])
            continue
          }
          let isSeen = false
          for (const [id, hazard] of steps) {
            isSeen = (await rehearsal.check(change, id, hazard)).length > 0
            if (isSeen) break
          }
          if (!isSeen) survived.push(label)
        }
      }
      await Promise.all(Array.from({ length: 4 }, worker))
      process.stderr.write(`runbook mutants: ${jobs.length}, survived: ${survived.length}\n`)
      expect(survived.sort()).toEqual([])
      expect(HARMLESS.filter(([pattern]) => !used.has(pattern))).toEqual([])
      expect(jobs.length).toBeGreaterThan(1_000)
    },
    TIMEOUT
  )
})

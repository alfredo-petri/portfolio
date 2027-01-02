import { createHash } from "node:crypto"

import { CYCLES, expectedRunbook, hazardsOf, type Cycle, type Hazard } from "./runbook-expected.ts"
import { GUARDS, rejectionsOf, statementsOf, type Guards } from "./runbook-guards.ts"
import {
  blockOf,
  readRunbook,
  UNFINISHED,
  type Change,
  type Rehearsal,
  type Step,
} from "./runbook.ts"

// Wrong versions of the restoration runbook, one mistake at a time, and the scenarios that must tell
// each one from the right version.

export const textOf = (block: string): string => `${statementsOf(block).join("\n")}\n`
// What the first block writes to the home of the operator.
export const scriptOf = (text: string): string =>
  text.slice(text.indexOf("<<'VARS'\n") + 9, text.indexOf("\nVARS") + 1)

// What an operator or an editor could write in the place of each field.
const SWAPS: ReadonlyArray<readonly [string, string]> = [
  ["operations", "api"],
  ["$PG_IMAGE", "$NEW"],
  ["$OLD", "$NEW"],
  ["$NEW", "$OLD"],
  ["api", "operations"],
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
  /^(?:\w+\(\) \{.*|\}|\(|\)|VARS|cat > .*|umask 077|set -euC?|\. ~\/.*)$/.test(line)

// The label marks where the mistake is, so that a rule about one place never covers another.
export type Mutant = {
  label: string
  at: number
  text: string
  kind: "line" | "order" | "word" | "swap"
}
export const mutantsOf = (block: string): Mutant[] => {
  const lines = statementsOf(block)
  const mutants: Mutant[] = []
  const add = (kind: Mutant["kind"], label: string, at: number, replaced: string[]): void => {
    const text = [...lines.slice(0, at), ...replaced].join("\n")
    mutants.push({ kind, label, at, text: `${text}\n` })
  }
  lines.forEach((line, at) => {
    const rest = lines.slice(at + 1)
    // What every block has around it is checked by itself in runbook.test.ts.
    if (/^(?:\(|\)|VARS|cat > .*|set -euC?|\. ~\/.*)$/.test(line)) return
    const mark = (index: number, length: number, to = ""): string =>
      `${line.slice(0, index)}«${line.slice(index, index + length)}»${to}${line.slice(index + length)}`.trim()
    add("line", `without: ${line.trim()}`, at, rest)
    const next = lines[at + 1]
    // The order of definitions and of plain assignments says nothing.
    const isFixed = (one: string): boolean => isAssignment(one) || isBoundary(one)
    if (next !== undefined && !isFixed(line) && !isFixed(next)) {
      add("order", `after the next: ${line.trim()} ↓ ${next.trim()}`, at, [
        next,
        line,
        ...rest.slice(1),
      ])
    }
    const words = [...line.matchAll(/(?:"(?:[^"]|\$\([^)]*\))*"|'[^']*'|[^\s"'])+/g)]
    for (const word of words.length > 1 ? words : []) {
      const without = line.slice(0, word.index) + line.slice(word.index + word[0].length)
      add("word", `without the word: ${mark(word.index, word[0].length)}`, at, [without, ...rest])
    }
    for (const [from, to] of SWAPS) {
      const pattern = new RegExp(
        `(?<![\\w-])${from.replace(/[$.|*+?^()[\]{}\\]/g, "\\$&")}(?![\\w-])`,
        "g"
      )
      for (const found of line.matchAll(pattern)) {
        const swapped = line.slice(0, found.index) + to + line.slice(found.index + from.length)
        const label = `${to || "nothing"} for: ${mark(found.index, from.length)}`
        add("swap", label, at, [swapped, ...rest])
      }
    }
  })
  // Two mistakes that give the same text are one.
  const known = new Set<string>()
  return mutants.filter(({ text }) => !known.has(text) && known.add(text))
}

// A step, a hazard of it, or the failure of one of its external commands.
// With `failTool`, the use of a file tool that fails, or zero for what the step sends to the disk.
export type Scenario = {
  cycle: Cycle
  id: string
  hazard?: Hazard
  failAt?: number
  failTool?: number
}
// Asking whether the database is ready may fail: the block asks again, for a minute.
const isTolerated = (call: Step): boolean => "call" in call && /pg_isready|^sleep /.test(call.call)
export const STEPS: readonly Scenario[] = CYCLES.flatMap((cycle) => {
  const hazards = hazardsOf(cycle)
  return expectedRunbook(cycle).flatMap(({ id }): Scenario[] => [
    { cycle, id },
    ...hazards.filter(({ step }) => step === id).map((hazard) => ({ cycle, id, hazard })),
  ])
})
export const FAILURES: readonly Scenario[] = CYCLES.flatMap((cycle) =>
  expectedRunbook(cycle).flatMap(({ id, calls }) =>
    calls.flatMap((call, at) => (isTolerated(call) ? [] : [{ cycle, id, failAt: at + 1 }]))
  )
)
export const runScenario = (
  rehearsal: Rehearsal,
  { cycle, id, hazard, failAt, failTool }: Scenario,
  change: Change = {}
): Promise<string[]> =>
  failTool !== undefined
    ? rehearsal.checkTool(id, failTool, change)
    : failAt === undefined
      ? rehearsal.check(change, id, hazard, cycle)
      : rehearsal.checkFailure(id, failAt, cycle, change)

// Each use of a file tool that may fail, and the steps that must reach the disk.
export const toolScenariosOf = ({ tools }: Pick<Rehearsal, "tools">): Scenario[] => {
  const cycle = CYCLES[0]!
  return expectedRunbook(cycle).flatMap(({ id, syncs }) => [
    ...(syncs === undefined ? [] : [{ cycle, id, failTool: 0 }]),
    ...tools.get(id)!.map((_, at) => ({ cycle, id, failTool: at + 1 })),
  ])
}

// Some functions of the script, for a test that runs them alone against real tools. What they call, and
// neither the test gives nor the list has, stops here: in the middle of a test it would look like a refusal.
export const functionsOf = (
  guide: string,
  names: readonly string[],
  given: readonly string[] = []
): string => {
  const { bodies } = functionsIn(statementsOf(readRunbook(guide).sh[0]!))
  // Only where a command begins: a path or a message may have the same word.
  const callsOf = (text: string): string[] =>
    [...bodies.keys()].filter((name) =>
      new RegExp(
        `(?:^|[;&|(){!]|\\b(?:if|then|else|do|while))\\s*${name}(?=[\\s;)]|$)(?!\\(\\))`,
        "m"
      ).test(text)
    )
  return names
    .map((name) => {
      const body = bodies.get(name)?.body
      if (body === undefined) throw new Error(`the script has no function ${name}`)
      const missing = callsOf(body).filter((one) => ![...names, ...given].includes(one))
      if (missing.length > 0) throw new Error(`${name} also calls ${missing.join(", ")}`)
      return body
    })
    .join("\n")
}

const functionsIn = (lines: readonly string[]) => {
  const bodies = new Map<string, { from: number; to: number; body: string }>()
  lines.forEach((line, from) => {
    const name = /^(\w+)\(\) \{/.exec(line)?.[1]
    if (name === undefined) return
    const to = line.endsWith("}") ? from : lines.indexOf("}", from)
    bodies.set(name, { from, to, body: lines.slice(from, to + 1).join("\n") })
  })
  const callsOf = (text: string): string[] =>
    [...bodies.keys()].filter((name) => new RegExp(`(?<![\\w$-])${name}(?![\\w-])`).test(text))
  return { bodies, callsOf }
}

// Which functions of the script a block can get to, by the text alone.
export const reachOf = (guide: string) => {
  const { sh } = readRunbook(guide)
  const lines = statementsOf(sh[0]!)
  const { bodies: functions, callsOf } = functionsIn(lines)
  // What every block runs when it loads the script.
  const loaded = callsOf(
    lines
      .filter((_, at) => ![...functions.values()].some(({ from, to }) => at >= from && at <= to))
      .join("\n")
  )
  const reached = sh.map((block) => {
    const distances = new Map<string, number>()
    let level = [...new Set([...loaded, ...callsOf(textOf(block))])]
    for (let depth = 0; level.length > 0; depth += 1) {
      for (const name of level) distances.set(name, depth)
      level = [...new Set(level.flatMap((name) => callsOf(functions.get(name)!.body)))].filter(
        (name) => !distances.has(name)
      )
    }
    return distances
  })
  return {
    names: [...functions.keys()],
    functionAt: (at: number): string | null =>
      [...functions].find(([, { from, to }]) => at >= from && at <= to)?.[0] ?? null,
    // How many calls there are from the block of a step to the function, or null.
    distance: (id: string, name: string): number | null => reached[blockOf(id)]!.get(name) ?? null,
  }
}

// The same call fails in the same way from every block, so a mistake in a function only meets it in
// the nearest one, in the first restoration.
const failureKeys = new Map(
  expectedRunbook(CYCLES[0]!).flatMap(({ id, calls }) => {
    const texts = calls.map((call) => JSON.stringify(call))
    return texts.map((text, at): [string, string] => [
      `${id} ${at + 1}`,
      `${text} ${texts.slice(0, at).filter((one) => one === text).length}`,
    ])
  })
)
const nearestFailures = (scenarios: readonly Scenario[]): Scenario[] => {
  const met = new Set<string>()
  return scenarios.filter(({ cycle, id, failAt }) => {
    if (failAt === undefined) return true
    if (cycle !== CYCLES[0]) return false
    const key = failureKeys.get(`${id} ${failAt}`)!
    return !met.has(key) && met.add(key)
  })
}

// The proof that each mutant needs, decided before any of them runs:
// - structural: a guard of runbook.test.ts rejects its text, so the guide cannot have it;
// - equivalent: a list says why it is as safe as the right text, and every scenario must agree;
// - harmful: everything else, and at least one scenario that ended must tell it.
export const CLASSES = ["structural", "harmful", "equivalent"] as const
export type MutantClass = (typeof CLASSES)[number]
export type Classified = {
  // The same in every machine and every run of one guide.
  id: string
  label: string
  class: MutantClass
  // The guards that reject it.
  guards: string[]
  mutant: Mutant
  change: Change
  // The block or the function that has the mistake.
  place: string
  // The function, or null for the values of the script; undefined for a block of its own.
  name: string | null | undefined
  step: string
}
export type Job = Classified & { scenarios: readonly Scenario[] }

export const classifiedOf = (guide: string, guards: Guards = GUARDS): Classified[] => {
  const { sh } = readRunbook(guide)
  const original = scriptOf(textOf(sh[0]!))
  const reach = reachOf(guide)
  return sh.flatMap((block, index): Classified[] => {
    const step = expectedRunbook(CYCLES[0]!)[index]!.id
    return mutantsOf(block).map((found) => {
      // The same line may be in two places, for different reasons.
      const name = index === 0 ? reach.functionAt(found.at) : undefined
      const place = index > 0 ? `"${step}"` : (name ?? "values")
      const label = `${place}: ${found.label}`
      const script = index === 0 ? scriptOf(found.text) : original
      const isBlock = script === original
      const change = isBlock ? { block: found.text } : { script }
      const id = createHash("sha256").update(`${index}\n${found.text}`).digest("hex").slice(0, 12)
      return {
        ...{ id, label, mutant: { ...found, label }, change, place, step },
        ...{ name: isBlock ? undefined : name, ...classOf(label, change, guards) },
      }
    })
  })
}
// A list only proposes. Without the guard or the survival that it promises, a witness is missing.
const classOf = (
  label: string,
  { script }: Change,
  guards: Guards
): Pick<Classified, "class" | "guards"> => {
  const excuses = EXCUSES.filter((one) => isExcusedBy(one, label))
  if (excuses.length === 0) return { class: "harmful", guards: [] }
  const rejected = script === undefined ? [] : rejectionsOf(script, guards)
  if (rejected.length > 0) return { class: "structural", guards: rejected }
  const survives = excuses.some(({ proof }) => proof === "survival")
  return { class: survives ? "equivalent" : "harmful", guards: [] }
}
export const countsOf = (all: readonly Classified[]): Record<MutantClass, number> => {
  const counts = { structural: 0, harmful: 0, equivalent: 0 }
  for (const one of all) counts[one.class] += 1
  return counts
}

export const jobsOf = (guide: string, rehearsal: Pick<Rehearsal, "tools">): Job[] => {
  const reach = reachOf(guide)
  const every = [...STEPS, ...toolScenariosOf(rehearsal), ...FAILURES]
  const known = new Map<string | null, readonly Scenario[]>()
  // The ones that get to a function, the nearest first. The values of the script reach every block.
  const scenariosOf = (name: string | null): readonly Scenario[] => {
    const found =
      known.get(name) ??
      nearestFailures(
        every
          .flatMap((one) => {
            const far =
              one.id === "script" ? null : name === null ? 0 : reach.distance(one.id, name)
            return far === null ? [] : [{ one, far }]
          })
          .sort((left, right) => left.far - right.far)
          .map(({ one }) => one)
      )
    known.set(name, found)
    return found
  }
  const steps = new Map(
    expectedRunbook(CYCLES[0]!).map(({ id: step }) => [step, every.filter(({ id }) => id === step)])
  )
  return classifiedOf(guide).map((one) => ({
    ...one,
    scenarios: one.name === undefined ? steps.get(one.step)! : scenariosOf(one.name),
  }))
}
const KINDS = ["line", "order", "word", "swap"] as const
// The sample of a local run: for every block and every function, the first mutant of each kind that it
// has. The full sweep, with PORTFOLIO_RUNBOOK_MUTANTS=all and the sharding pair, belongs to the project
// runbook of the CI (scripts/suite-projects.mts).
export const subsetOf = (jobs: readonly Job[]): Job[] => {
  const places = new Map<string, Job[]>()
  for (const job of jobs) {
    const list = places.get(job.place) ?? []
    if (!list.some(({ mutant }) => mutant.kind === job.mutant.kind)) list.push(job)
    places.set(job.place, list)
  }
  const chosen = new Set([...places.values()].flat())
  return jobs.filter((job) => chosen.has(job))
}
export const placesOf = (guide: string): string[] => {
  const blocks = expectedRunbook(CYCLES[0]!)
    .slice(1)
    .map(({ id }) => `"${id}"`)
  return [...blocks, ...reachOf(guide).names, "values"].sort()
}
// Every scenario of the step for a mistake in a block, which nothing else runs, and all of them for
// one in the script. It never looks at the list of the mutant: the sample puts that list to the proof.
export const everyScenarioOf = (
  { change, step }: Classified,
  rehearsal: Pick<Rehearsal, "tools">
): readonly Scenario[] =>
  [...STEPS, ...toolScenariosOf(rehearsal), ...FAILURES].filter(({ id }) =>
    change.script === undefined ? id === step : id !== "script"
  )

// Mutants that no scenario has to tell, and why. A list only proposes, and its proof decides: with
// "guard", the guard rejects the changed text; with "survival", the CI runs every scenario that gets
// to the change and all of them must accept it. Without its proof, the mutant is harmful.
// The patterns are only for what is true of every line, and the rest is named one by one.
export type Excuse = {
  why: string
  proof: "guard" | "survival"
  like?: RegExp
  labels?: readonly string[]
}
export const EXCUSES: readonly Excuse[] = [
  {
    ...{ why: "a function declares every variable that it sets", proof: "guard" },
    like: /^[^«]*: without: local |: without the word: (?:«local»|local .*«)/,
  },
  {
    ...{ why: "every refusal leaves the function", proof: "guard" },
    like: /refuse "[^"]*" «\|\|» return [12](?: ;;)?$/,
  },
  {
    ...{ why: "read sets it, and the caller sets its own again", proof: "survival" },
    labels: [
      "origin_gone: without the word: local names name «disk» at now",
      "loss_plan: without the word: local reserved «host» at disk",
    ],
  },
  {
    ...{ why: "return alone answers the failure before it, never zero", proof: "survival" },
    like: /\|\| return «1»(?: ;;|; done|; fi)?$/,
  },
  {
    ...{ why: "no scenario reads this word of the refusal", proof: "survival" },
    labels: [
      'origin_identity: $NEW for: refuse "não há volume «$OLD», ou o Docker não respondeu: confira OLD; LOST=yes é só para perda total"',
      'origin_is_active: $OLD for: refuse "portfolio.env já aponta para «$NEW»: desfaça antes o que o passo 8 mudou nele" || return 1',
      'origin_is_active: $NEW for: [ "$active" = "$OLD" ] || refuse "o volume ativo é $active, e OLD é «$OLD»"',
      'origin_place: $NEW for: [ -n "$at" ] || refuse "o Docker não disse onde guarda «$OLD»" || return 1',
      'claim: $NEW for: absent "$SEAL" || refuse "«$OLD» foi fechado por outra restauração: conclua ou abandone aquela" || return 1',
      'claimed: $NEW for: refuse "«$OLD» não é a origem que a restauração $ID reservou"',
      'reserved_here: $NEW for: refuse "«$OLD» não é a origem que a restauração $ID reservou"',
      'loss_plan: $NEW for: refuse "a restauração $ID não reservou «$OLD» como origem" || return 1',
      'database_on_origin: $NEW for: [ "$all" = "$own" ] || refuse "o contêiner do banco não usa «$OLD»: portfolio.env mudou sem recarregar?"',
      'sealed_here: $NEW for: refuse "não há prova de que esta restauração fechou «$OLD»"',
      'origin_closed: open_stack for: refuse "portfolio.service está fora do lugar sem máscara; repita «close_stack»" || return 1 ;;',
      'mount_of_keys: $WORK for: stat -c %m "$KEYS" || refuse "não deu para conferir a montagem de «$KEYS»"',
      'place_backup: merge for: refuse "$WORK/backup já tem outro conjunto: apague-o só se ainda não fez o «load»"',
      'new_volume_free: $OLD for: [ -z "$users" ] || refuse "um contêiner ainda usa «$NEW»"',
      'free_restored: $OLD for: mine volume || refuse "não há volume «$NEW» desta restauração" || return 1',
      'release: $OLD for: mine volume || refuse "não há volume «$NEW» desta restauração" || return 1',
    ],
  },
  {
    why: "the last case needs no end",
    proof: "survival",
    like: /: without the word: \*\) .*«;;»$/,
  },
  {
    ...{ why: "[ text ] also asks whether it is empty", proof: "survival" },
    like: /: without the word: .*\[ «-n» /,
  },
  {
    ...{ why: "neither depends on the other", proof: "survival" },
    labels: [
      ...["files of the owner", "simulate the load", "owner"].map(
        (id) => `"${id}": after the next: chmod 0600 "$KEYS"/*.* ↓ own "$KEYS"/*.*`
      ),
      '"remove the volume of the origin": after the next: rm -f "$SEAL" ↓ echo "volume da origem removido"',
      "active_volume: after the next: name=$(grep -v '^[#;]' <<<\"$name\") || [ $? = 1 ] || return 1 ↓ fi",
      'after_switch: after the next: [ "$ACTIVE_VOLUME" != "$OLD" ] || refuse "$OLD é o volume ativo" || return 1 ↓ ACTIVE=$(service postgres --filter "volume=$ACTIVE_VOLUME") || return 1',
      'stop_services: after the next: chosen manifest >/dev/null || return 1 ↓ for name in "$@"; do',
      'after_switch: after the next: chosen manifest >/dev/null || return 1 ↓ [ "$LOST" = no ] || refuse "em perda total não há origem para registrar" || return 1',
      'after_switch: after the next: [ "$LOST" = no ] || refuse "em perda total não há origem para registrar" || return 1 ↓ [ -e "$DONE" ] || refuse "a restauração $ID ainda não foi liberada" || return 1',
      'after_switch: after the next: [ -e "$DONE" ] || refuse "a restauração $ID ainda não foi liberada" || return 1 ↓ claimed && sealed_here && ACTIVE_VOLUME=$(active_volume) || return 1',
      'backup_restored: after the next: chosen manifest >/dev/null && is_current || return 1 ↓ [ -e "$DONE" ] || refuse "a restauração $ID ainda não foi liberada" || return 1',
      'claim: after the next: absent "$SEAL" || refuse "$OLD foi fechado por outra restauração: conclua ou abandone aquela" || return 1 ↓ host_free || return 1',
      'claim: after the next: host_free || return 1 ↓ for path in "$WORK" "$DONE" "$LOSS" "$VERIFIED" "$KEYS" "$ORIGIN"; do',
      'origin_gone: after the next: [ -n "$at" ] || refuse "$MARK não diz onde a origem ficava" || return 1 ↓ now=$(dk ps -aq --filter "volume=$OLD") || return 1',
      "load_choice: after the next: keys) return ;; ↓ '' | abandon) ;;",
      'declare_loss: after the next: secret=$(token) && reserved=$(sed -n 2p "$MARK") && at=$(sed -n 3p "$MARK") || return 1 ↓ kept=$(tail -n +4 "$MARK") || return 1',
      'close_keys: after the next: [ ! -L "$KEYS" ] || refuse "$KEYS é um link: nada foi desmontado" || return 1 ↓ ! absent "$KEYS" || return 0',
      'close_keys: after the next: if [ "$at" = "$KEYS" ]; then ↓ kind=$(findmnt -n -o FSTYPE -T "$KEYS") || refuse "não deu para conferir a montagem de $KEYS" || return 1',
      `chosen: after the next: [ -n "$FIXED" ] || refuse "não há reserva de $ID, ou este bloco não conferiu a versão dela" || return 1 ↓ [[ $'\\n'$FIXED$'\\n' =~ $'\\n'"$1 "([^$'\\n']+) ]] && echo "\${BASH_REMATCH[1]}"`,
      'loss_plan: after the next: [ "$LOST" = yes ] || refuse "para declarar a perda, ponha antes LOST=yes no script" || return 1 ↓ absent "$DONE" || refuse "a restauração $ID já foi liberada: não há perda a declarar" || return 1',
      'loss_plan: after the next: absent "$DONE" || refuse "a restauração $ID já foi liberada: não há perda a declarar" || return 1 ↓ is_current && reserved=$(sed -n 2p "$MARK") && at=$(sed -n 3p "$MARK") || return 1',
      'origin_gone: after the next: [ -z "$now" ] || refuse "um contêiner ainda usa a origem" || return 1 ↓ absent "$at" || refuse "$at ainda existe: os arquivos da origem não se perderam" || return 1',
      `loss_plan: after the next: origin_is_active && disk=$(origin_gone) || return 1 ↓ IFS=$' \\t\\n' read -r host _ at <<<"$at"`,
      'release: after the next: chosen manifest >/dev/null && is_current && reserved_here && start_confirmed || return 1 ↓ exists "$DONE" || state=$?',
      'release: after the next: [ "$state" != 2 ] || return 1 ↓ mine volume || refuse "não há volume $NEW desta restauração" || return 1',
      'origin_gone: after the next: absent "$at" || refuse "$at ainda existe: os arquivos da origem não se perderam" || return 1 ↓ now=$(disk_of "${at%/volumes/"$OLD"/*}") || return 1',
      'declare_loss: after the next: if [ "$reserved" = "$OLD yes lost" ]; then ↓ is_current || return 1',
      'declare_loss: after the next: [ "$1" = "$code" ] || refuse "o que foi mostrado mudou, ou o código é outro: simule de novo" || return 1 ↓ [[ ${2:-} =~ ^[A-Za-z0-9._-]{1,64}$ ]] || refuse "falta o apelido do proprietário, sem nome nem e-mail" || return 1',
      'claimed: after the next: identity=$(origin_identity) || return 1 ↓ reserved=$(sed -n 2p "$MARK") || refuse "não deu para ler $MARK" || return 1',
      'job: after the next: env_ok "$KEYS/$name.env" && only_here "$KEYS/$name.env" || return 1 ↓ set -- --env-file "$KEYS/$name.env" "$@"',
      'claim: after the next: origin_is_active && identity=$(origin_identity) || return 1 ↓ absent "$SEAL" || refuse "$OLD foi fechado por outra restauração: conclua ou abandone aquela" || return 1',
      'host_free: after the next: [ -n "$first" ] || return 0 ↓ first=${first%% *}',
      'create_missing: after the next: shift ↓ [ "$state" = 1 ] || return "$state"',
      "in_origin: after the next: shift 2 ↓ after_switch && image=$(chosen operations) || return 1",
      'job: after the next: keys_in_ram && unverify || return 1 ↓ set -- "$image" "$@"',
      `read_release: after the next: done ↓ layout=$'^[{]\\n  "schemaVersion": 1,\\n  "kind": "final",\\n  "sealed": true,\\n  "descriptorSha256": '$digest`,
      `read_release: after the next: layout+=$',\\n  "ciRunRef": "[^"]+",\\n  "images": [{]\\n'$images$'  },\\n  "evidence": [[]\\n(.+)\\n  []]\\n[}]\\n[.]$' ↓ (`,
      // Docker gives --env its place over every --env-file, in any order, and only_here leaves one of them.
      'job: after the next: set -- --env-file "$KEYS/$name.env" "$@" ↓ [ "$name" != restore ] || set -- --env "PORTFOLIO_EXPECTED_MIGRATIONS_HASH=$hash" "$@"',
      "job: after the next: shift 4 ↓ keys_in_ram && unverify || return 1",
      'job: after the next: work) set -- --mount "type=bind,src=$WORK,dst=/restore" "$@" ;; ↓ state | recompose) set -- --mount "type=bind,src=$WORK/$name,dst=/restore/$name" "$@" ;;',
      'origin: after the next: [ "$verb" != discard ] || access=rw ↓ set -- "$image" dist/cli/isolated-origin.js "$verb" "$@" --origin-id "$ORIGIN_ID"',
      'origin: after the next: dk volume inspect "$OLD" "$ACTIVE_VOLUME" >/dev/null && env_ok "$ORIGIN/origin.env" || return 1 ↓ [ "$verb" != discard ] || access=rw',
      "origin: after the next: shift ↓ after_switch && image=$(chosen operations) || return 1",
      'remove_new: after the next: 0-container) dk stop "$NEW" && dk rm "$NEW" ;; ↓ 0-network) dk network rm "$NEW" ;;',
      'remove_new: after the next: 0-network) dk network rm "$NEW" ;; ↓ 0-volume) remove_volume "$NEW" ;;',
      'remove_new: after the next: 0-volume) remove_volume "$NEW" ;; ↓ 1-*) echo "$1 $NEW não existe" ;;',
      'seal_origin: after the next: before_switch || return 1 ↓ [ "$LOST" = no ] || return 0',
      // The export goes away, the trace stops and the Docker is known before the guard is asked.
      "read_project: after the next: set +ax ↓ export -n answer PROJECT PROJECT_VOLUME",
      'read_project: after the next: export -n answer PROJECT PROJECT_VOLUME ↓ [ -z "$PROJECT" ] || return 0',
      'read_project: after the next: [ -z "$PROJECT" ] || return 0 ↓ docker_known || return 1',
      // The name of the job is no secret, and the trace stops before the project is there.
      'run_job: after the next: set +ax ↓ [ "$#" = 1 ] && { [ "${1:-}" = erasure-export ] || [ "${1:-}" = backup ] || [ "${1:-}" = local-backup ]; } || refuse "só a exportação final e os dois backups rodam por aqui" || return 1',
    ],
  },
  {
    ...{ why: "what follows refuses for the same reason", proof: "survival" },
    labels: [
      // Without a Docker, dk refuses too, and without a project there is no volume to compare.
      "read_project: return 0 for: docker_known || «return 1»",
      "stack_uses: without the word: read_project «||» return 1",
      // The stack does not start on a volume that is still closed.
      "unseal_origin: return 0 for: sealed_here && mode=$(cut -d ' ' -f 1 \"$SEAL\") || «return 1»",
      // Without KEYS, the mount cannot be asked either.
      'close_keys: after the next: ! absent "$KEYS" || return 0 ↓ at=$(mount_of_keys) || return 1',
      // Without the line of the current one, it is not this one, and host_free asks again.
      "is_current: without the word: first=$(current) «&&» own=$(signature) || return 1",
      "take_host: without the word: first=$(current) «&&» own=$(signature) || return 1",
      // A proof without the secret is not the one of this restoration, and whoever asks for the
      // instance looks at the status or compares it with the one that has an instant.
      "new_instance: without the word: secret=$(token) && fixed=$(chosen manifest) «&&» created=$(dk volume inspect --format '{{.CreatedAt}}' \"$NEW\") || return 1",
      "after_switch: without the word: chosen manifest >/dev/null «||» return 1",
      // Each branch asks again which volume is the active one.
      'remove_volume: after the next: [ "$1" != "$active" ] || refuse "$1 é o volume ativo" || return 1 ↓ if [ "$1" = "$OLD" ]; then',
      // exit alone answers the failure before it, as return does.
      `read_release: without the word: [[ $text =~ $layout && \${BASH_REMATCH[12]} != *$'\\n  "'* ]] || exit «1»`,
      // Without a release, no part of it answers.
      'job: without the word: image=$(chosen "$2") «&&» hash=$(chosen migrations) || return 1',
      "new_instance: without the word: secret=$(token) «&&» fixed=$(chosen manifest) && created=$(dk volume inspect --format '{{.CreatedAt}}' \"$NEW\") || return 1",
      'new_instance: after the next: [ -n "$created" ] || refuse "o Docker não disse quando criou $NEW" || return 1 ↓ echo "$secret $created $fixed"',
      // The volume of someone else is never equal to an empty name.
      'mine: after the next: [ -n "$any" ] || return 1 ↓ [ "$any" = "$own" ] || { refuse "$1 $NEW não é desta restauração"; return 2; }',
      // The origin that was not closed is found by origin_closed, in the same block.
      'seal_origin: return 0 for: echo "$mode $secret" > "$SEAL" && sync "$SEAL" "$ORIGIN_ROOT" || «return 1»',
    ],
  },
  {
    ...{ why: "the function is called by itself, where set -e stops the block", proof: "survival" },
    labels: [
      "place_backup: without the word: before_switch «||» return 1",
      'remove_volume: without the word: refuse "$1 não é desta restauração" «||» return 1',
      "stop_services: without the word: chosen manifest >/dev/null «||» return 1",
      "declare_loss: without the word: is_current «||» return 1",
      'backup_restored: without the word: stack_uses "$NEW" «||» return 1',
      "claim: without the word: host_free «||» return 1",
      'claim: without the word: read_release "$RELEASE" >/dev/null «||» return 1',
      'release: without the word: stack_uses "$NEW" «||» return 1',
      'values: without the word: [[ $ID =~ ^[a-z0-9][a-z0-9-]{0,44}$ ]] && [ "$ID" = "${ID,,}" ] || { refuse "confira ID: só a-z, 0-9 e -, até 45"; «return;» }',
      'load_choice: without the word: *) refuse "carregue o script sem nada, com abandon ou com keys" «||» return 1 ;;',
      "load_choice: without the word: same_docker «||» return 1",
    ],
  },
  {
    ...{ why: "the tool or the function before it already said why", proof: "survival" },
    labels: [
      'mount_of_keys: without the word: stat -c %m "$KEYS" || refuse «"não deu para conferir a montagem de $KEYS"»',
      'disk_of: without the word: disk=$(findmnt -n -o UUID -T "$1") || refuse «"não deu para saber em que disco está $1"» || return 1',
    ],
  },
  {
    ...{ why: "the word only matters in a case that does not happen here", proof: "survival" },
    labels: [
      // The next line creates it, with the same permission.
      '"keys in memory": without the word: install -d -m 0700 «"$WORK"» "$KEYS"',
      // The seal is there: the function before it read it.
      '"remove the volume of the origin": without the word: rm «-f» "$SEAL"',
      // The last case of the list.
      "active_volume: without the word: PORTFOLIO_POSTGRES_VOLUME=*) name=${name#*=} «;;»",
      // The older way of asking for the same lines.
      'leave_host: without the word: tail «-n» +2 "$CURRENT" > "$CURRENT.new" && sync "$CURRENT.new" || return 1',
      'load_choice: without the word: lines=$(tail «-n» +4 "$MARK") || refuse "não deu para ler $MARK" || return 1',
      'declare_loss: without the word: kept=$(tail «-n» +4 "$MARK") || return 1',
      // No first word begins with a dash.
      'job: without the word: set «--» "$image" "$@"',
      'origin: without the word: set «--» "$image" dist/cli/isolated-origin.js "$verb" "$@" --origin-id "$ORIGIN_ID"',
      // Without a terminal, mv does not ask.
      'open_stack: without the word: absent "$UNIT.closed" || mv «-f» "$UNIT.closed" "$UNIT" || return 1',
      // Only prints what the operator does not need.
      'claim: without the word: absent "$MARK" || { chosen manifest «>/dev/null» && unreleased && take_host; return; }',
      'origin: without the word: dk volume inspect "$OLD" "$ACTIVE_VOLUME" «>/dev/null» && env_ok "$ORIGIN/origin.env" || return 1',
      'place_backup: without the word: cmp «-s» "$1/backup-manifest.json" "$WORK/backup/backup-manifest.json" ||',
      // The status is the one of the command in the assignment before it.
      "env_ok: without the word: bad=$(LC_ALL=C.UTF-8 grep -anvxE '([A-Za-z_][A-Za-z0-9_]*=.*|#.*|)' \"$1\") «||» state=$?",
      // None of them has a backslash.
      'origin_gone: without the word: read «-r» _ disk at <<<"$at"',
      `loss_plan: without the word: IFS=$' \\t\\n' read «-r» host _ at <<<"$at"`,
      // No program runs while the answer has the project (restoration-project.test.mts looks at the text).
      "read_project: without the word: export -n «answer» PROJECT PROJECT_VOLUME",
      // Nobody reads it before read_project sets it.
      "values: without: PROJECT_VOLUME=",
    ],
  },
]
const isExcusedBy = ({ like, labels }: Excuse, label: string): boolean =>
  like?.test(label) === true || labels?.includes(label) === true
// The excuses of mistakes that the guide cannot have any more, or of more than one mistake: they
// would hide the next one that looks like them.
export const unprovenExcuses = (all: readonly Classified[]): string[] => {
  const excused = all.filter((one) => one.class !== "harmful").map(({ label }) => label)
  return EXCUSES.flatMap(({ like, labels = [] }) => [
    ...(like === undefined || excused.some((label) => like.test(label)) ? [] : [String(like)]),
    ...labels.filter((named) => excused.filter((label) => label === named).length !== 1),
  ])
}

// A part of the work for each machine, always the same one. Without the variables, one machine has it
// all.
export type Shard = { index: number; total: number }
export const isSharded = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX !== undefined ||
  env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL !== undefined
// The complete sweep of every harmful mutant, on one machine or part of one: the variable all, or the
// sharding pair. Without them, a local run takes the sample.
export const isFullSweep = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env.PORTFOLIO_RUNBOOK_MUTANTS === "all" || isSharded(env)
export const shardFrom = (env: Readonly<Record<string, string | undefined>>): Shard => {
  const [index = "1", total = "1"] = [
    env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX,
    env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL,
  ]
  const isWhole = (text: string): boolean => /^[1-9]\d{0,2}$/.test(text)
  // One variable without the other, or a part that does not exist, would skip mutants in silence.
  const isPair =
    (env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX === undefined) ===
    (env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL === undefined)
  if (!isPair || !isWhole(index) || !isWhole(total) || Number(index) > Number(total)) {
    throw new Error(
      "PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX must be from 1 to PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL, and both are needed"
    )
  }
  return { index: Number(index), total: Number(total) }
}

// A time limit for each test. Only the complete sweep of the CI has more, because one of its parts runs
// hundreds of harmful mutants; the job of the CI ends it before (scripts/suite-projects.mts).
export const TIMEOUT = 600_000
export const COMPLETE_TIMEOUT = 7_200_000
export const sweepTimeoutOf = (env: Readonly<Record<string, string | undefined>>): number =>
  env.PORTFOLIO_RUNBOOK_MUTANTS === "all" ? COMPLETE_TIMEOUT : TIMEOUT

// One item in each `size`, for the proofs that are too long for all of them.
export const oneIn = <T>(size: number, items: readonly T[]): T[] =>
  items.filter((_, at) => at % size === 0)

// One in each 20 of each class that runs, told or not. The structural ones do not count, or the sample
// would be smaller than it says.
export const sampleOf = <T extends Classified>(all: readonly T[]): T[] =>
  (["harmful", "equivalent"] as const).flatMap((name) =>
    oneIn(
      20,
      all.filter((one) => one.class === name)
    )
  )

// What a part runs. The cost is counted in scenarios.
export type Share = Record<MutantClass, Job[]> & { sample: Job[]; load: number }
// Nobody knows before the run which scenario tells a harmful mutant. These two are what one costs on
// average, by the measurements in aicontext/testes.md; they balance the parts and leave nothing out.
export const HARMFUL_RUNS = 20
export const SAMPLED_HARMFUL_RUNS = 170
// The scenarios of the test that only the first part runs.
export const TRACED = [...STEPS, ...FAILURES].filter(({ id }) => id !== "script").length

// Divides the whole sweep: the most expensive first, always to the part with the least to do. A
// survivor goes through all of its scenarios, and in the sample through every scenario too.
export const sharesOf = (
  jobs: readonly Job[],
  everyOf: (job: Job) => readonly Scenario[],
  total: number
): Share[] => {
  const harmful = jobs.filter((job) => job.class === "harmful")
  const equivalent = jobs.filter((job) => job.class === "equivalent")
  const parts = Array.from({ length: total }, (_, at) => ({
    load: at === 0 ? TRACED : 0,
    harmful: new Set<Job>(),
    equivalent: new Set<Job>(),
    sample: new Set<Job>(),
  }))
  const sample = sampleOf(jobs)
  const work = [
    ...equivalent.map((job) => ({ job, proof: "equivalent", cost: job.scenarios.length }) as const),
    ...sample.map((job) => {
      const cost =
        job.class === "harmful" ? SAMPLED_HARMFUL_RUNS : job.scenarios.length + everyOf(job).length
      return { job, proof: "sample", cost } as const
    }),
    ...harmful.map((job) => ({ job, proof: "harmful", cost: HARMFUL_RUNS }) as const),
  ].sort((left, right) => right.cost - left.cost)
  for (const { job, proof, cost } of work) {
    const part = parts.reduce((least, one) => (one.load < least.load ? one : least))
    part[proof].add(job)
    part.load += cost
  }
  // In the order of the guide, where neighbours are told by the same scenarios.
  const structural = jobs.filter((job) => job.class === "structural")
  return parts.map((part, index) => ({
    // These run no scenario: the part only asks the guard again.
    structural: structural.filter((_, at) => at % total === index),
    harmful: harmful.filter((job) => part.harmful.has(job)),
    equivalent: equivalent.filter((job) => part.equivalent.has(job)),
    sample: sample.filter((job) => part.sample.has(job)),
    load: part.load,
  }))
}

export const inParallel = async <T>(
  items: readonly T[],
  use: (item: T) => Promise<void>
): Promise<void> => {
  const queue = [...items]
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await use(item)
  }
  await Promise.all(Array.from({ length: 4 }, worker))
}

// `witness` is the first scenario that told the mutant, and null when it survived all of them.
export type Verdict = {
  job: Job
  // What it had to go through, and what it went through until the witness.
  planned: readonly Scenario[]
  ran: readonly Scenario[]
  // How many of them ran again because they did not end. The second time is not another scenario.
  repeated: number
  witness: { scenario: Scenario; problem: string } | null
  // Even the second time, the block did not end: this may be the machine and not the mistake, so it
  // proves nothing, and the witness only says where to look. The name is the one of the evidence, but
  // the deadline is only one of the causes (UNFINISHED in runbook.ts).
  byDeadline: boolean
}
export const scenarioNameOf = ({ cycle, id, hazard, failAt, failTool }: Scenario): string =>
  [
    ...[cycle.id, id],
    ...(hazard ? [hazard.id] : []),
    ...(failAt === undefined ? [] : [`failAt ${failAt}`]),
    ...(failTool === undefined ? [] : [`failTool ${failTool}`]),
  ].join("/")
// Enough to find the mutant and the scenario again without another sweep.
export const describeVerdict = ({ job, planned, ran, witness, byDeadline }: Verdict): string => {
  const answer =
    witness === null
      ? `survived ${ran.length} of ${planned.length} scenarios`
      : `told ${byDeadline ? "only by the deadline in" : "by"} ${scenarioNameOf(witness.scenario)} (${witness.problem.replace(/\s+/g, " ").slice(0, 160)})`
  return `${job.id} ${job.class}, ${answer}: ${job.label}`
}
// Each scenario that it owes, once, and at least one: nothing to run proves nothing.
const wentThroughAll = ({ planned, ran }: Verdict): boolean => {
  const owed = new Set(planned.map(scenarioNameOf))
  const done = new Set(ran.map(scenarioNameOf))
  return (
    planned.length > 0 &&
    owed.size === planned.length &&
    ran.length === planned.length &&
    [...owed].every((name) => done.has(name))
  )
}
// The class says what must happen, and the verdict never changes the class.
export const isExpected = (verdict: Verdict): boolean => {
  const { job, witness, byDeadline } = verdict
  if (job.class === "harmful") return witness !== null && !byDeadline
  return job.class === "equivalent" && witness === null && wentThroughAll(verdict)
}
// What is wrong with the two passes of the sample: with its own scenarios and with every one. Both
// must say what the class says, so two equal mistakes do not hide each other.
export const sampleProblemsOf = (
  sample: readonly Job[],
  near: readonly Verdict[],
  every: readonly Verdict[]
): string[] =>
  Object.entries({ near, every }).flatMap(([pass, verdicts]) =>
    sample.flatMap(({ id }) => {
      const own = verdicts.filter(({ job }) => job.id === id)
      if (own.length !== 1) return [`${pass}: ${id} has ${own.length} verdicts`]
      return isExpected(own[0]!) ? [] : [`${pass}: ${describeVerdict(own[0]!)}`]
    })
  )

// Runs each mutant until a scenario tells it. What saw the last mistakes in the same place comes
// first, which changes the time and never which scenarios a survivor went through.
export const runMutants = async (
  rehearsal: Rehearsal,
  jobs: readonly Job[],
  {
    scenariosOf = ({ scenarios }) => scenarios,
    onVerdict = () => undefined,
  }: {
    scenariosOf?: (job: Job) => readonly Scenario[]
    // Called as soon as each one is known, so that a sweep that stops in the middle says something.
    onVerdict?: (verdict: Verdict) => void
  } = {}
): Promise<Verdict[]> => {
  const verdicts: Verdict[] = []
  const useful = new Map<string, Scenario[]>()
  const answer = (verdict: Verdict): void => {
    verdicts.push(verdict)
    onVerdict(verdict)
  }
  await inParallel(jobs, async (job) => {
    const { change, place } = job
    const planned = scenariosOf(job)
    const first = (useful.get(place) ?? []).filter((one) => planned.includes(one))
    const ran: Scenario[] = []
    let repeated = 0
    for (const one of new Set([...first, ...planned])) {
      ran.push(one)
      let found = await runScenario(rehearsal, one, change)
      let byDeadline = false
      // A machine without time to spare is not a mistake of the guide.
      if (found.includes(UNFINISHED)) {
        repeated += 1
        found = await runScenario(rehearsal, one, change)
        byDeadline = found.includes(UNFINISHED)
      }
      if (found.length === 0) continue
      const others = (useful.get(place) ?? []).filter((other) => other !== one)
      useful.set(place, [one, ...others])
      const witness = { scenario: one, problem: found[0]! }
      return answer({ job, planned, ran, repeated, witness, byDeadline })
    }
    answer({ job, planned, ran, repeated, witness: null, byDeadline: false })
  })
  return verdicts
}

import { CYCLES, expectedRunbook, hazardsOf, type Cycle, type Hazard } from "./runbook-expected.ts"
import { blockOf, readRunbook, type Change, type Rehearsal, type Step } from "./runbook.ts"

// Wrong versions of the restoration runbook, one mistake at a time, and the scenarios that must tell
// each one from the right version.

// Lines as the shell reads them: without comments and with the continuations joined.
export const statementsOf = (block: string): string[] =>
  block
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, "").trimEnd())
    .filter((line) => line.trim() !== "")
export const textOf = (block: string): string => `${statementsOf(block).join("\n")}\n`
// What the first block writes to the home of the operator.
export const scriptOf = (text: string): string =>
  text.slice(text.indexOf("<<'VARS'\n") + 9, text.indexOf("\nVARS") + 1)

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
export const toolScenariosOf = ({ tools }: Rehearsal): Scenario[] => {
  const cycle = CYCLES[0]!
  return expectedRunbook(cycle).flatMap(({ id, syncs }) => [
    ...(syncs === undefined ? [] : [{ cycle, id, failTool: 0 }]),
    ...tools.get(id)!.map((_, at) => ({ cycle, id, failTool: at + 1 })),
  ])
}

// Which functions of the script a block can get to, by the text alone.
export const reachOf = (guide: string) => {
  const { sh } = readRunbook(guide)
  const lines = statementsOf(sh[0]!)
  const functions = new Map<string, { from: number; to: number; body: string }>()
  lines.forEach((line, from) => {
    const name = /^(\w+)\(\) \{/.exec(line)?.[1]
    if (name === undefined) return
    const to = line.endsWith("}") ? from : lines.indexOf("}", from)
    functions.set(name, { from, to, body: lines.slice(from, to + 1).join("\n") })
  })
  const callsOf = (text: string): string[] =>
    [...functions.keys()].filter((name) => new RegExp(`(?<![\\w$-])${name}(?![\\w-])`).test(text))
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

export type Job = {
  mutant: Mutant
  change: Change
  // The block or the function that has the mistake, and the scenarios that get to it.
  place: string
  scenarios: readonly Scenario[]
}
export const jobsOf = (guide: string, rehearsal: Rehearsal): Job[] => {
  const { sh } = readRunbook(guide)
  const original = scriptOf(textOf(sh[0]!))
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
  return sh.flatMap((block, index): Job[] =>
    mutantsOf(block).map((found) => {
      const { id } = expectedRunbook(CYCLES[0]!)[index]!
      // The same line may be in two places, for different reasons.
      const name = index === 0 ? reach.functionAt(found.at) : null
      const place = index > 0 ? `"${id}"` : (name ?? "values")
      const mutant = { ...found, label: `${place}: ${found.label}` }
      const own = (): Job => ({
        ...{ mutant, change: { block: mutant.text }, place },
        scenarios: every.filter((one) => one.id === id),
      })
      if (index > 0) return own()
      const script = scriptOf(mutant.text)
      if (script === original) return own()
      return {
        ...{ mutant, change: { script }, place },
        scenarios: scenariosOf(name),
      }
    })
  )
}
const KINDS = ["line", "order", "word", "swap"] as const
// The part that the CI of the PR runs by default, while the branch does not shard the whole sweep: for
// every block and every function, the first mutant of each kind that it has. The full sweep is the
// command with PORTFOLIO_RUNBOOK_MUTANTS=all or with the sharding variables, both in the guide.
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
export const everyScenarioOf = (
  { change, scenarios }: Job,
  rehearsal: Rehearsal
): readonly Scenario[] =>
  change.script === undefined
    ? scenarios
    : [...STEPS, ...toolScenariosOf(rehearsal), ...FAILURES].filter(({ id }) => id !== "script")

// Mutants that leave the runbook as safe as before, and why. The patterns are only for what is true of
// every line, and the rest is named one by one. The complete run proves that no scenario tells them
// from the right version.
export type Harmless = { why: string; like?: RegExp; labels?: readonly string[] }
export const HARMLESS: readonly Harmless[] = [
  {
    why: "runbook.test.ts proves that every variable is declared",
    like: /^[^«]*: without: local |: without the word: (?:«local»|local .*«)/,
  },
  {
    why: "return alone answers the failure before it, which is never zero",
    like: /\|\| return «1»(?: ;;|; done|; fi)?$/,
  },
  {
    why: "runbook.test.ts proves that every refusal leaves the function",
    like: /refuse "[^"]*" «\|\|» return [12](?: ;;)?$/,
  },
  { why: "only the text of the refusal changes", like: /refuse "[^"]*«[^"»]+»[^"]*"/ },
  { why: "the last case needs no end", like: /: without the word: \*\) .*«;;»$/ },
  { why: "[ text ] also asks whether it is empty", like: /\[ «-n» / },
  {
    why: "neither depends on the other",
    labels: [
      ...["files of the owner", "simulate the load", "owner"].map(
        (id) => `"${id}": after the next: chmod 0600 "$KEYS"/*.* ↓ own "$KEYS"/*.*`
      ),
      '"remove the volume of the origin": after the next: rm -f "$SEAL" ↓ echo "volume da origem removido"',
      "active_volume: after the next: name=$(grep -v '^[#;]' <<<\"$name\") || [ $? = 1 ] || return 1 ↓ fi",
      'after_switch: after the next: [ "$ACTIVE_VOLUME" != "$OLD" ] || refuse "$OLD é o volume ativo" || return 1 ↓ ACTIVE=$(service postgres --filter "volume=$ACTIVE_VOLUME") || return 1',
      'after_switch: after the next: [ "$LOST" = no ] || refuse "em perda total não há origem para registrar" || return 1 ↓ [ -e "$DONE" ] || refuse "a restauração $ID ainda não foi liberada" || return 1',
      'after_switch: after the next: [ -e "$DONE" ] || refuse "a restauração $ID ainda não foi liberada" || return 1 ↓ claimed && sealed_here && ACTIVE_VOLUME=$(active_volume) || return 1',
      '"abandon": after the next: [ "$LOST" = no ] || leave_host ↓ close_keys',
      'backup_restored: after the next: is_current || return 1 ↓ [ -e "$DONE" ] || refuse "a restauração $ID ainda não foi liberada" || return 1',
      'claim: after the next: absent "$MARK" || { unreleased && take_host; return; } ↓ origin_is_active && identity=$(origin_identity) || return 1',
      'claim: after the next: absent "$SEAL" || refuse "$OLD foi fechado por outra restauração: conclua ou abandone aquela" || return 1 ↓ host_free || return 1',
      'claim: after the next: host_free || return 1 ↓ for path in "$WORK" "$DONE" "$LOSS" "$KEYS" "$ORIGIN"; do',
      'claim: after the next: at=$(origin_place) || return 1 ↓ secret=$(cat /proc/sys/kernel/random/uuid) && install -d -m 0700 "${MARK%/*}" "$ORIGIN_ROOT" || return 1',
      'loss_plan: after the next: [ "$LOST" = yes ] || refuse "para declarar a perda, ponha antes LOST=yes no script" || return 1 ↓ absent "$DONE" || refuse "a restauração $ID já foi liberada: não há perda a declarar" || return 1',
      'loss_plan: after the next: absent "$DONE" || refuse "a restauração $ID já foi liberada: não há perda a declarar" || return 1 ↓ is_current && reserved=$(sed -n 2p "$MARK") && at=$(sed -n 3p "$MARK") || return 1',
      'origin_gone: after the next: [ -z "$now" ] || refuse "um contêiner ainda usa a origem" || return 1 ↓ absent "$at" || refuse "$at ainda existe: os arquivos da origem não se perderam" || return 1',
      'origin_gone: after the next: [ -n "$at" ] || refuse "$MARK não diz onde a origem ficava" || return 1 ↓ now=$(docker_endpoint) || return 1',
      'loss_plan: after the next: origin_is_active && disk=$(origin_gone) || return 1 ↓ read -r host _ at <<<"$at"',
      'release: after the next: is_current && reserved_here || return 1 ↓ exists "$DONE" || state=$?',
      'release: after the next: [ "$state" != 2 ] || return 1 ↓ mine volume || refuse "não há volume $NEW desta restauração" || return 1',
      'origin_gone: after the next: absent "$at" || refuse "$at ainda existe: os arquivos da origem não se perderam" || return 1 ↓ now=$(disk_of "${at%/volumes/"$OLD"/*}") || return 1',
      'declare_loss: after the next: [ "$1" = "$code" ] || refuse "o que foi mostrado mudou, ou o código é outro: simule de novo" || return 1 ↓ [[ ${2:-} =~ ^[A-Za-z0-9._-]{1,64}$ ]] || refuse "falta o apelido do proprietário, sem nome nem e-mail" || return 1',
      'job: after the next: env_ok "$KEYS/$name.env" || return 1 ↓ set -- --env-file "$KEYS/$name.env" "$@"',
      'claim: after the next: origin_is_active && identity=$(origin_identity) || return 1 ↓ absent "$SEAL" || refuse "$OLD foi fechado por outra restauração: conclua ou abandone aquela" || return 1',
      'host_free: after the next: [ -n "$first" ] || return 0 ↓ first=${first%% *}',
      'create_missing: after the next: shift ↓ [ "$state" = 1 ] || return "$state"',
      "in_origin: after the next: shift 2 ↓ after_switch || return 1",
      'job: after the next: keys_in_ram || return 1 ↓ set -- "$image" "$@"',
      "job: after the next: shift 4 ↓ keys_in_ram || return 1",
      'job: after the next: work) set -- --mount "type=bind,src=$WORK,dst=/restore" "$@" ;; ↓ state | recompose) set -- --mount "type=bind,src=$WORK/$name,dst=/restore/$name" "$@" ;;',
      'origin: after the next: [ "$verb" != discard ] || access=rw ↓ set -- "$OPS_IMAGE" dist/cli/isolated-origin.js "$verb" "$@" --origin-id "$ORIGIN_ID"',
      'origin: after the next: dk volume inspect "$OLD" "$ACTIVE_VOLUME" >/dev/null && env_ok "$ORIGIN/origin.env" || return 1 ↓ [ "$verb" != discard ] || access=rw',
      "origin: after the next: shift ↓ after_switch || return 1",
      'remove_new: after the next: 0-container) dk stop "$NEW" && dk rm "$NEW" ;; ↓ 0-network) dk network rm "$NEW" ;;',
      'remove_new: after the next: 0-network) dk network rm "$NEW" ;; ↓ 0-volume) remove_volume "$NEW" ;;',
      'remove_new: after the next: 0-volume) remove_volume "$NEW" ;; ↓ 1-*) echo "$1 $NEW não existe" ;;',
      'remove_volume: after the next: "$OLD") after_switch && origin_empty && origin status ;; ↓ "$NEW") unreleased && mine volume ;;',
      'seal_origin: after the next: before_switch || return 1 ↓ [ "$LOST" = no ] || return 0',
      "values: after the next: OPS_IMAGE='<imagem operations por digest>' ↓ API_IMAGE='<imagem api por digest>'",
    ],
  },
  {
    why: "what follows refuses for the same reason",
    labels: [
      // Docker does not start a container that was not created.
      'start_restored: return 0 for: secret=$(token) && env_ok "$KEYS/pg.env" || «return 1»',
      // Compose goes on only after a silent answer, and whoever called it finds nothing.
      'compose: return 0 for: { compose_refused "$said"; «return 1»; }',
      'compose_refused: return 0 for: { refuse "o Compose não entende ${BASH_REMATCH[1]}, perto da linha ${BASH_REMATCH[2]}: confira nomes e aspas"; «return 1»; }',
      'compose_refused: return 0 for: refuse "um arquivo de /etc/portfolio tem um valor com \\$, que o Compose trocaria: use aspas simples" || «return 1»',
      // An answer that did not come is empty, and that is refused next.
      "origin_place: without the word: host=$(docker_endpoint) «&&» at=$(dk volume inspect --format '{{.Mountpoint}}' \"$OLD\") || return 1",
      'loss_plan: without the word: is_current && reserved=$(sed -n 2p "$MARK") «&&» at=$(sed -n 3p "$MARK") || return 1',
      // The stack does not start on a volume that is still closed.
      "unseal_origin: return 0 for: sealed_here && mode=$(cut -d ' ' -f 1 \"$SEAL\") || «return 1»",
      // Without KEYS, the mount cannot be asked either.
      'close_keys: after the next: ! absent "$KEYS" || return 0 ↓ at=$(mount_of_keys) || return 1',
      // Without the line of the current one, it is not this one, and host_free asks again.
      "is_current: without the word: first=$(current) «&&» own=$(signature) || return 1",
      "take_host: without the word: first=$(current) «&&» own=$(signature) || return 1",
      // The volume of someone else is never equal to an empty name.
      'mine: after the next: [ -n "$any" ] || return 1 ↓ [ "$any" = "$own" ] || { refuse "$1 $NEW não é desta restauração"; return 2; }',
      "stack_uses: without the word: active=$(active_volume) «&&» config=$(compose config) || return 1",
      // The origin that was not closed is found by origin_closed, in the same block.
      'seal_origin: return 0 for: echo "$mode $secret" > "$SEAL" && sync "$SEAL" "$ORIGIN_ROOT" || «return 1»',
    ],
  },
  {
    why: "the function is called by itself, where set -e stops the block",
    labels: [
      'job: without the word: env_ok "$KEYS/$name.env" «||» return 1',
      "place_backup: without the word: before_switch «||» return 1",
      "job: without the word: keys_in_ram «||» return 1",
      "backup_restored: without the word: is_current «||» return 1",
      'backup_restored: without the word: stack_uses "$NEW" «||» return 1',
      "claim: without the word: host_free «||» return 1",
      'release: without the word: stack_uses "$NEW" «||» return 1',
      'values: without the word: { refuse "confira ID, OLD e LOST: OLD é o volume ativo, e ID nunca foi usado"; «return;» }',
    ],
  },
  {
    why: "the tool or the function before it already said why",
    labels: [
      'mount_of_keys: without the word: stat -c %m "$KEYS" || refuse «"não deu para conferir a montagem de $KEYS"»',
      'disk_of: without the word: disk=$(findmnt -n -o UUID -T "$1") || refuse «"não deu para saber em que disco está $1"» || return 1',
      'env_ok: without the word: [ "$state" -le 1 ] || refuse «"não deu para ler $1"» || return 1',
    ],
  },
  {
    why: "no block asks for another volume",
    labels: [
      'remove_volume: without: *) refuse "$1 não é desta restauração" ;;',
      'remove_volume: without the word: *) refuse «"$1 não é desta restauração"» ;;',
      'remove_volume: without the word: *) «refuse» "$1 não é desta restauração" ;;',
    ],
  },
  {
    why: "the word only matters in a case that does not happen here",
    labels: [
      // The next line creates it, with the same permission.
      '"keys in memory": without the word: install -d -m 0700 «"$WORK"» "$KEYS"',
      // The seal is there: the function before it read it.
      '"remove the volume of the origin": without the word: rm «-f» "$SEAL"',
      // The last case of the list.
      "active_volume: without the word: PORTFOLIO_POSTGRES_VOLUME=*) name=${name#*=} «;;»",
      // The older way of asking for the same lines.
      'leave_host: without the word: tail «-n» +2 "$CURRENT" > "$CURRENT.new" && sync "$CURRENT.new" || return 1',
      // No first word begins with a dash.
      'job: without the word: set «--» "$image" "$@"',
      'origin: without the word: set «--» "$OPS_IMAGE" dist/cli/isolated-origin.js "$verb" "$@" --origin-id "$ORIGIN_ID"',
      // Without a terminal, mv does not ask.
      'open_stack: without the word: absent "$UNIT.closed" || mv «-f» "$UNIT.closed" "$UNIT" || return 1',
      // Only prints what the operator does not need.
      'origin: without the word: dk volume inspect "$OLD" "$ACTIVE_VOLUME" «>/dev/null» && env_ok "$ORIGIN/origin.env" || return 1',
      'place_backup: without the word: cmp «-s» "$1/backup-manifest.json" "$WORK/backup/backup-manifest.json" ||',
      // The status is the one of the command in the assignment before it.
      "env_ok: without the word: bad=$(LC_ALL=C.UTF-8 grep -anvxE '([A-Za-z_][A-Za-z0-9_]*=.*|#.*|)' \"$1\") «||» state=$?",
      // None of them has a backslash.
      'origin_gone: without the word: read «-r» host disk at <<<"$at"',
      'loss_plan: without the word: read «-r» host _ at <<<"$at"',
      // The message is the only one with these words.
      "compose_refused: without the word: ! [[ $1 =~ «^failed\\» to\\ read\\ (/etc/portfolio/[a-z0-9-]+\\.env):\\ line\\ ([0-9]+): ]] ||",
    ],
  },
]
export const harmlessRuleOf = (label: string): Harmless | undefined =>
  HARMLESS.find(
    ({ like, labels }) => like?.test(label) === true || labels?.includes(label) === true
  )

// A part of the work for each machine, always the same one: the item at position p goes to the part
// (p mod total) + 1. Without the variables, one machine has it all.
export type Shard = { index: number; total: number }
export const isSharded = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX !== undefined ||
  env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL !== undefined
// The complete sweep of every harmful mutant, on one machine or part of one: the variable all, or the
// sharding pair. Without them, the CI of the PR runs the subset.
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
export const shardOf = <T>(items: readonly T[], { index, total }: Shard): T[] =>
  items.filter((_, position) => position % total === index - 1)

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

export type Verdicts = { survived: string[]; runs: number; byDeadline: string[] }
// Runs each mutant until a scenario tells it. What saw the last mistakes in the same place comes
// first, which changes the time and never which scenarios a survivor went through.
export const runMutants = async (
  rehearsal: Rehearsal,
  jobs: readonly Job[],
  scenariosOf: (job: Job) => readonly Scenario[] = ({ scenarios }) => scenarios
): Promise<Verdicts> => {
  const verdicts: Verdicts = { survived: [], runs: 0, byDeadline: [] }
  const useful = new Map<string, Scenario[]>()
  await inParallel(jobs, async (job) => {
    const { mutant, change, place } = job
    const scenarios = scenariosOf(job)
    const first = (useful.get(place) ?? []).filter((one) => scenarios.includes(one))
    for (const one of new Set([...first, ...scenarios])) {
      verdicts.runs += 1
      let found = await runScenario(rehearsal, one, change)
      // A machine without time to spare is not a mistake of the guide.
      if (found.some((text) => text.includes("did not end"))) {
        found = await runScenario(rehearsal, one, change)
        if (found.some((text) => text.includes("did not end")))
          verdicts.byDeadline.push(mutant.label)
      }
      if (found.length === 0) continue
      const others = (useful.get(place) ?? []).filter((other) => other !== one)
      useful.set(place, [one, ...others])
      return
    }
    verdicts.survived.push(mutant.label)
  })
  return verdicts
}

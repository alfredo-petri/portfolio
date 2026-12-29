import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { discardConfirmationSchema } from "./origin-isolation.ts"
import { configInventorySchema, restorationAuthorizationSchema } from "./restoration-files.ts"
import { refusalsThatGoOn, variablesOf } from "./testing/runbook-guards.ts"
import { CYCLES, hazardsOf } from "./testing/runbook-expected.ts"
import { classifiedOf, runScenario, STEPS } from "./testing/runbook-mutants.ts"
import {
  createHost,
  dropHost,
  readRunbook,
  rehearse,
  runScript,
  type Rehearsal,
} from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
const TIMEOUT = 300_000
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
      "the origin is not reserved without knowing where it is",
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
      const last = { cycle: CYCLES[1]!, id: "declare the loss", failAt: 10 }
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
    for (const lines of rest) {
      expect(lines.slice(0, 3), lines.join("\n")).toEqual([
        ...["(", "set -eu", ". ~/portfolio-restore.sh"],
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

  it("accepts for a volume the names that the unit accepts, and no other", () => {
    const accepts = (name: string): boolean =>
      spawnSync("bash", ["-c", `${functionOf("name_ok")}\nname_ok "$1"`, "bash", name], {
        timeout: 5_000,
      }).status === 0
    // Without Docker in its path, the check of the unit stops at the name or right after it.
    const unitAccepts = (name: string): boolean => {
      const { stderr } = spawnSync("/bin/sh", [join(repo, "infra/compose/postgres-volume.sh")], {
        encoding: "utf8",
        env: { PATH: "/nonexistent", PORTFOLIO_POSTGRES_VOLUME: name },
        timeout: 5_000,
      })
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

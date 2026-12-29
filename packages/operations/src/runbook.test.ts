import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { discardConfirmationSchema } from "./origin-isolation.ts"
import { configInventorySchema, restorationAuthorizationSchema } from "./restoration-files.ts"
import { refusalsThatGoOn, variablesOf } from "./testing/runbook-guards.ts"
import { readRunbook, rehearse, type Rehearsal } from "./testing/runbook.ts"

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

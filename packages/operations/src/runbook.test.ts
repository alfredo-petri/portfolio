import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { discardConfirmationSchema } from "./origin-isolation.ts"
import { configInventorySchema, restorationAuthorizationSchema } from "./restoration-files.ts"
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
    const repo = fileURLToPath(new URL("../../../", import.meta.url))
    const evaluator = readFileSync(join(repo, "infra/alerting/evaluator.py"), "utf8")
    const defaultRoot = /--origins[^\n]*default=Path\("([^"]+)"\)/.exec(evaluator)?.[1]
    expect(defaultRoot).toBe("/var/lib/portfolio/origins")
    const definition = readRunbook(guide).sh[0]!
    expect(/^ORIGIN_ROOT=(\S+)/m.exec(definition)?.[1]).toBe(defaultRoot)
    expect(/^ORIGIN=(\S+)/m.exec(definition)?.[1]).toBe("$ORIGIN_ROOT/$ORIGIN_ID")
    const tmpfiles = readFileSync(join(repo, "infra/tmpfiles.d/portfolio.conf"), "utf8")
    expect(tmpfiles).toContain(`d ${defaultRoot} 0700 root root -`)
  })
  it("accepts for the new database the names that the unit accepts, and no other", () => {
    const repo = fileURLToPath(new URL("../../../", import.meta.url))
    const definition = readRunbook(guide).sh[0]!
    const guard = /^\[\[ \$NEW =~ (\S+) \]\]/m.exec(definition)
    expect(guard).not.toBeNull()
    const accepts = (name: string): boolean =>
      spawnSync("bash", ["-c", `NEW=$1; [[ $NEW =~ ${guard![1]} ]]`, "bash", name]).status === 0
    // Without Docker in its path, the check of the unit stops at the name or right after it.
    const unitAccepts = (name: string): boolean => {
      const { stderr } = spawnSync("/bin/sh", [join(repo, "infra/compose/postgres-volume.sh")], {
        encoding: "utf8",
        env: { PATH: "/nonexistent", PORTFOLIO_POSTGRES_VOLUME: name },
      })
      expect(stderr).toMatch(/PORTFOLIO_POSTGRES_VOLUME must be|Docker did not list/)
      return !stderr.includes("must be")
    }
    const written = [
      ...definition.matchAll(/^NEW=(\S+)/gm),
      ...guide.matchAll(/`(portfolio-restored[\w-]*)`/g),
    ].map(([, name]) => name!)
    expect(written).toContain("portfolio-restored-2")
    for (const name of written) expect(accepts(name) && unitAccepts(name), name).toBe(true)
    for (const name of [
      ...["portfolio-", "portfolio", "portfolio-Restored", "portfolio-a_b", "portfolio-a b"],
      ...["portfolio-a\nb", "other-restored", `portfolio-${"a".repeat(54)}`],
      ...[`portfolio-${"a".repeat(55)}`, "portfolio_restored", "portfolio-é"],
    ]) {
      expect(accepts(name), JSON.stringify(name)).toBe(unitAccepts(name))
    }
    // The default volume of the unit is the origin, never the new database.
    expect(accepts("portfolio_postgres-data")).toBe(false)
  })
})

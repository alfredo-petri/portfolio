import { renameSync, writeFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { discardConfirmationSchema } from "./origin-isolation.ts"
import { configInventorySchema, restorationAuthorizationSchema } from "./restoration-files.ts"
import {
  canonicalBlock,
  inspectPlan,
  inspectRunbook,
  readRunbook,
  withRunbookSandbox,
} from "./testing/runbook.ts"

const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
const TIMEOUT = 180_000
const START = "### Roteiro de restauração e descarte da origem (P3x)"

const runbookRegion = (source: string): { start: number; end: number } => {
  const start = source.indexOf(START)
  const end = source.indexOf("\n### ", start + START.length)
  return { start, end: end < 0 ? source.length : end }
}

// Replaces the shell blocks of the runbook by the ones returned, keeping the rest of the guide.
// A null removes the block and its fences.
const withShellBlocks = (source: string, bodies: readonly (string | null)[]): string => {
  const { start, end } = runbookRegion(source)
  const section = source.slice(start, end)
  let index = 0
  const changed = section.replace(/```sh\n([\s\S]*?)```/g, (_whole, body: string) => {
    const next = index++ < bodies.length ? bodies[index - 1] : body
    return next === null ? "" : "```sh\n" + next + "```"
  })
  expect(index, "number of shell blocks in the section").toBe(40)
  return source.slice(0, start) + changed + source.slice(end)
}

type Field = {
  name: string
  pattern: RegExp
  replacement: (match: string) => string
}

// Systematic replacement of every occurrence of a field in the shell blocks.
const FIELDS: readonly Field[] = [
  {
    name: "image",
    pattern: /\$(?:OPS|API)_IMAGE/g,
    replacement: (match) => (match === "$OPS_IMAGE" ? "$API_IMAGE" : "$OPS_IMAGE"),
  },
  {
    name: "command path",
    pattern: /dist\/cli\/[a-z-]+\.js/g,
    replacement: (match) =>
      match === "dist/cli/fetch-backup.js"
        ? "dist/cli/restore-backup.js"
        : "dist/cli/fetch-backup.js",
  },
  {
    name: "database command",
    pattern: /node_modules\/@portfolio\/db\/dist\/cli\/[a-z-]+\.js/g,
    replacement: (match) =>
      match.endsWith("migrate.js")
        ? "node_modules/@portfolio/db/dist/cli/bootstrap-owner.js"
        : "node_modules/@portfolio/db/dist/cli/migrate.js",
  },
  {
    name: "subcommand",
    pattern: /\b(load|merge|verify|register|status|discard|recover|recompose|config)\b/g,
    replacement: (match) => (match === "discard" ? "status" : "discard"),
  },
  {
    name: "backup job",
    pattern: /\berasure-export\b/g,
    replacement: () => "backup",
  },
  {
    name: "network",
    pattern: /\$R2_NET|\$NEW(?=[ "])|\bnone\b/g,
    replacement: (match) => (match === "$R2_NET" ? "bridge" : match === "none" ? "bridge" : "$OLD"),
  },
  {
    name: "option",
    pattern: /--[a-z][a-z-]*/g,
    replacement: (match) => (match === "--dry-run" ? "--confirm" : `${match}-changed`),
  },
  {
    name: "read-only mount",
    pattern: /\breadonly\b/g,
    replacement: () => "",
  },
  {
    name: "mount and env name",
    pattern:
      /\b(?:state|recompose|backup|config|erasures|hold|rejected|work|clear|inventory\.json|identity\.txt|authorization\.json|owner\.json|r2|restore|target|migration|owner|provision|pg|signing)\b/g,
    replacement: (match) => (match === "state" ? "work" : "state"),
  },
  {
    name: "helper call",
    pattern:
      /\b(?:close_stack|open_stack|seal_origin|unseal_origin|origin_closed|keys_in_ram|wait_postgres)\b/g,
    replacement: () => "true",
  },
  {
    name: "variable value",
    pattern: /^[A-Z][A-Z0-9_]*=\S+$/gm,
    replacement: () => "CHANGED=wrong",
  },
]

// One mutation of one block at a time; every mutation of the expected text must be seen.
const cases = (): Array<{ label: string; guide: string }> => {
  const sh = readRunbook(guide).sh
  const out: Array<{ label: string; guide: string }> = []
  sh.forEach((body, index) => {
    out.push({
      label: `remove block ${index}`,
      guide: withShellBlocks(
        guide,
        sh.map((value, position) => (position === index ? null : value))
      ),
    })
    if (index + 1 < sh.length) {
      const swapped = [...sh]
      ;[swapped[index], swapped[index + 1]] = [swapped[index + 1]!, swapped[index]!]
      out.push({
        label: `swap blocks ${index} and ${index + 1}`,
        guide: withShellBlocks(guide, swapped),
      })
    }
    const statements = canonicalBlock(body).split("\n")
    statements.forEach((statement, position) => {
      if (statements.length < 2) return
      const without = statements.filter((_line, at) => at !== position)
      out.push({
        label: `remove statement ${position} of block ${index}: ${statement.slice(0, 60)}`,
        guide: withShellBlocks(
          guide,
          sh.map((value, at) => (at === index ? without.join("\n") : value))
        ),
      })
      if (position + 1 < statements.length) {
        const swappedStatements = [...statements]
        ;[swappedStatements[position], swappedStatements[position + 1]] = [
          swappedStatements[position + 1]!,
          swappedStatements[position]!,
        ]
        out.push({
          label: `reorder statement ${position} of block ${index}`,
          guide: withShellBlocks(
            guide,
            sh.map((value, at) => (at === index ? swappedStatements.join("\n") : value))
          ),
        })
      }
    })
    for (const field of FIELDS) {
      for (const match of body.matchAll(field.pattern)) {
        const occurrence = match[0]
        const replacement = field.replacement(occurrence)
        if (replacement === occurrence) continue
        const changed =
          body.slice(0, match.index) + replacement + body.slice(match.index + occurrence.length)
        if (canonicalBlock(changed) === canonicalBlock(body)) continue
        out.push({
          label: `change ${field.name} ${occurrence} in block ${index}`,
          guide: withShellBlocks(
            guide,
            sh.map((value, at) => (at === index ? changed : value))
          ),
        })
      }
    }
  })
  return out
}

// The guide is what the operator runs during an incident. Every block is compared with the expected
// runbook itself, statement by statement, and then run in order with the real bash and stand-ins for
// Docker and systemd; the calls are compared with the commands of this repository. The complete
// rehearsal with the release images stays manual.
describe("restoration runbook (Spec 004, 8.2)", () => {
  it(
    "matches the expected runbook step by step",
    () => {
      expect(inspectPlan(guide)).toEqual([])
      expect(inspectRunbook(guide)).toEqual([])
    },
    TIMEOUT
  )

  it("sees every removal, swap or reorder of the steps, statements and fields", () => {
    const mutations = cases()
    expect(mutations.length).toBeGreaterThan(300)
    const survived: string[] = []
    for (const { label, guide: mutated } of mutations) {
      if (inspectPlan(mutated).length === 0) survived.push(label)
    }
    expect(survived).toEqual([])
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
    const definition = canonicalBlock(readRunbook(guide).sh[0]!)
    expect(definition).toMatch(/^ORIGIN_ROOT=(\/var\/lib\/portfolio\/origins)$/m)
    expect(definition).toMatch(/^ORIGIN=\$ORIGIN_ROOT\/\$ORIGIN_ID$/m)
    expect(readRunbook(guide).sh.join("\n")).not.toMatch(/\/var\/lib\/portfolio\/origin\//)
    const tmpfiles = readFileSync(join(repo, "infra/tmpfiles.d/portfolio.conf"), "utf8")
    expect(tmpfiles).toContain(`d ${defaultRoot} 0700 root root -`)
  })

  it("restores the unit after a crash between the move and the mask and raises PostgreSQL again", () => {
    withRunbookSandbox(guide, 40, (sandbox) => {
      const unit = join(sandbox.root, "units", "portfolio.service")
      // The process died between moving the unit and masking it; after a reboot systemd sees no unit.
      renameSync(unit, `${unit}.closed`)
      const restored = sandbox.run(". ~/portfolio-restore.sh\nopen_stack")
      expect(restored.status, restored.stderr).toBe(0)
      expect(readFileSync(unit, "utf8")).toBe("unit\n")
      expect(sandbox.state("enabled")).toBe(true)
      expect(sandbox.state("masked")).toBe(false)
      expect(sandbox.state("up")).toBe(true)
    })
  })

  it("restores the volume mode with another WORK and only announces the origin with PostgreSQL healthy", () => {
    withRunbookSandbox(guide, 40, (sandbox) => {
      const mode = (): string =>
        readFileSync(join(sandbox.root, "state", "origin-mode"), "utf8").trim()
      const sealed = sandbox.run(". ~/portfolio-restore.sh\nseal_origin")
      expect(sealed.status, sealed.stderr).toBe(0)
      expect(mode()).toBe("0")
      // The operator starts a new working directory; the original mode was kept outside it.
      sandbox.editScript((text) =>
        text.replace(`WORK=${sandbox.paths.work}`, `WORK=${sandbox.paths.work}-2`)
      )
      writeFileSync(join(sandbox.root, "state", "unhealthy"), "")
      const failed = sandbox.run(
        '. ~/portfolio-restore.sh\nunseal_origin && open_stack && echo "origem de volta"'
      )
      expect(failed.status).not.toBe(0)
      expect(failed.stdout).not.toContain("origem de volta")
      expect(mode()).toBe("1777")
      // Without PostgreSQL answering, open_stack fails even after the unit is unmasked.
      writeFileSync(join(sandbox.root, "state", "unhealthy"), "")
      const reopened = sandbox.run(". ~/portfolio-restore.sh\nopen_stack")
      expect(reopened.status).not.toBe(0)
      const unitFile = join(sandbox.root, "units", "portfolio.service")
      expect(readFileSync(unitFile, "utf8")).toBe("unit\n")
      // With the database healthy the stack is started and confirmed.
      renameSync(unitFile, `${unitFile}.closed`)
      writeFileSync(join(sandbox.root, "state", "masked"), "")
      sandbox.run(". ~/portfolio-restore.sh\nseal_origin")
      expect(mode()).toBe("0")
      writeFileSync(join(sandbox.root, "state", "healthy"), "")
      // Remove the unhealthy marker through the stub's own directory.
      sandbox.run("rm -f $RUNBOOK_ROOT/state/unhealthy")
      const ok = sandbox.run(
        '. ~/portfolio-restore.sh\nunseal_origin && open_stack && echo "origem de volta"'
      )
      expect(ok.status, ok.stderr).toBe(0)
      expect(ok.stdout).toContain("origem de volta")
      expect(mode()).toBe("1777")
      expect(readFileSync(unitFile, "utf8")).toBe("unit\n")
    })
  }, 60_000)
})

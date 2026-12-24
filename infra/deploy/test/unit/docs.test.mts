import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"

const GUIDE = resolve(import.meta.dirname, "../../../../aicontext/infraestrutura.md")

describe("P3o infrastructure guide formatting (item 15)", () => {
  it("keeps the orchestrator section heading as a real level-2 heading, not a list item", () => {
    const guide = readFileSync(GUIDE, "utf8")
    assert.match(guide, /^## Orquestrador de slots e worker \(P3o\)$/m)
    assert.doesNotMatch(guide, /^\s*-\s*##\s+/m)
  })

  it("documents the STATE_CORRUPT recovery for a crash between include rename and state save", () => {
    const guide = readFileSync(GUIDE, "utf8")
    assert.match(guide, /Recuperação de `STATE_CORRUPT`/)
    assert.match(guide, /Nunca apague o estado, invente IDs nem sinalize/)
  })
})

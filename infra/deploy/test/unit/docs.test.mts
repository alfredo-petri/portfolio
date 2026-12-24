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

  it("documents a way out of every state in which the orchestrator refuses to act (round 4)", () => {
    const guide = readFileSync(GUIDE, "utf8")
    const start = guide.indexOf("### Recuperação do orquestrador")
    assert.ok(start >= 0)
    const section = guide.slice(start, guide.indexOf("\n**Troca borda", start))
    for (const sign of [
      "STATE_CORRUPT",
      "orphan_slot_container",
      "failed-target-left-running",
      "loaded_include_unproven",
      "old_worker_pids_alive",
      "termination_pending",
      "recovery_slot_not_alive",
      "recover-generation",
    ]) {
      assert.match(section, new RegExp(`^\\|.*${sign}.*\\|.*\\|.+\\|$`, "m"), sign)
    }
    assert.match(section, /docker kill --signal SIGTERM/)
    assert.match(section, /`nginx -T` lê os arquivos do disco/)
  })
})

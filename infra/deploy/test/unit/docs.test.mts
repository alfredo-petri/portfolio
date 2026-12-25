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
      "recovery_slot_not_ready",
      "slot_observation_failed",
      "rollback_slot_not_ready",
      "recovery_required",
      "service-unavailable",
      "active_slot_not_ready",
      "slot_unobservable",
      "recover-generation",
    ]) {
      assert.match(section, new RegExp(`^\\|.*${sign}.*\\|.*\\|.+\\|$`, "m"), sign)
    }
    assert.match(section, /docker kill --signal SIGTERM/)
    assert.match(section, /recusa de um serviço .* interrompe o `recover\(\)` inteiro/)
    assert.match(section, /^\|.*more than one container runs in.*StartedAt.*\|$/m)
    assert.match(section, /Se só o `exec` falha.*`docker stop <id>` e `recover\(\)`/)
    assert.match(section, /`nginx -T` lê os arquivos do disco/)
    const steps = ["recover()", "rollback(", "retire(", "promote("].map((step) =>
      section.search(new RegExp(`^\\d\\. .*${step.replace(/[()]/g, "\\$&")}`, "m"))
    )
    assert.ok(
      steps.every((position, index) => position > (steps[index - 1] ?? -1)),
      "the procedure keeps recover, rollback, retire and promote in this order"
    )
  })

  it("registers the mandatory P3o pendings before the CLI and production use", () => {
    const guide = readFileSync(GUIDE, "utf8")
    const start = guide.indexOf(
      "### Pendências obrigatórias antes da CLI e do uso em produção (P3o)"
    )
    assert.ok(start >= 0)
    const section = guide.slice(start, guide.indexOf("\n**Troca borda", start))
    assert.match(section, /CLI para `promote`, `rollback`, `retire` e `recover`/)
    assert.match(
      section,
      /código diferente de zero em todo resultado em que o serviço não esteja no ar/
    )
    assert.match(section, /restart policy, limites/)
    assert.match(section, /`restarting`, que o Docker e o orquestrador contam como vivo/)
    assert.match(section, /rotação de log/)
    assert.match(section, /múltiplas redes/)
    for (const service of ["web-a", "api-a", "rum-a", "worker"]) {
      assert.match(section, new RegExp(`\`${service}\`.*rótulos`))
    }
    assert.match(section, /Estado inicial/)
    assert.match(section, /`retire\(\)` periódico/)
    assert.match(section, /`portfolio\.service` e os slots/)
    assert.match(section, /Adaptador do Nginx do host/)
    assert.match(section, /título `nginx: worker process`/)
  })
})

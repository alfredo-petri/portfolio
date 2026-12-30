import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"

import { COMMANDS, EXIT } from "../../command.mts"
import { parseConfig } from "../../config.mts"
import { dockerCommands, wayOut } from "../helpers/guide.mts"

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
      "image_refused",
      "recovery_required",
      "service-unavailable",
      "active_slot_not_ready",
      "slot_unobservable",
      "recover-generation",
      "late_command_running",
    ]) {
      assert.match(section, new RegExp(`^\\|.*${sign}.*\\|.*\\|.+\\|$`, "m"), sign)
    }
    assert.match(section, /docker kill --signal SIGTERM/)
    // Where the CLI may die, for every command that changes something.
    const windows = section.slice(section.indexOf("| Operação e ponto |")).split("\n\n")[0] ?? ""
    for (const command of COMMANDS.filter((name) => name !== "status")) {
      assert.match(windows, new RegExp(`^\\|[^|]*\`${command}\``, "m"), command)
    }
    assert.match(section, /^\| `loaded_include_unproven` em `status`.*\| `recover\(\)` \|$/m)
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

  it("ends what the CLI will not end by itself, in an order that takes nothing off the air (round 6)", () => {
    const orphan = "orphan_slot_container"
    const retired = wayOut(orphan, "reason: not_recorded", "slot aposentado")
    assert.deepEqual(dockerCommands(retired, "web-x"), [
      ["stop", "web-x"],
      ["rm", "web-x"],
    ])
    assert.match(retired, /sem `-f`, e `recover\(\)`/)
    const created = wayOut(orphan, "it was created and never started")
    assert.deepEqual(dockerCommands(created, "web-x"), [
      ["inspect", "--format", "{{.State.Status}} {{.Name}}", "web-x"],
      ["rm", "web-x"],
    ])
    assert.match(created, /mostra `created` e o nome citado/)
    // Every reason that recover() gives has its way out.
    const nginx = readFileSync(resolve(import.meta.dirname, "../../nginx.mts"), "utf8")
    const [, union = ""] = /export type OrphanReason =\n((?: {2}\| "\w+"\n)+)/.exec(nginx) ?? []
    const reasons = [...union.matchAll(/"(\w+)"/g)].map(([, reason = ""]) => reason)
    assert.equal(reasons.length, 4)
    const running = wayOut(orphan, "failed-target-left-running", "na borda")
    for (const reason of reasons) assert.ok(running.includes(`\`${reason}\``), reason)
    const guide = readFileSync(GUIDE, "utf8")
    assert.match(guide, /apenas se o estado ainda registra o contêiner ou se a intenção do slot/)
    assert.doesNotMatch(guide, /retomada pela operação seguinte sem pendência no estado/)
  })

  it("tells the way out of a refused image for each command that refuses it (CA-40)", () => {
    const [stop, inspect, ...rest] = dockerCommands(wayOut("image_refused", "`recover()`"), "web-x")
    assert.deepEqual(stop, ["stop", "web-x"])
    assert.deepEqual(inspect, ["inspect", "--format", "{{.State.Status}}", "web-x"])
    assert.deepEqual(rest, [])
    assert.deepEqual(dockerCommands(wayOut("image_refused", "`rollback`"), "web-x"), [])
  })

  it("tells a rollback that gives the traffic back from one that starts a container (CA-40)", () => {
    const rows = readFileSync(GUIDE, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("| "))
    const [reactivated = "", ...others] = rows.filter((line) =>
      /^\| `image_refused` em `rollback`/.test(line)
    )
    assert.deepEqual(others, [])
    // Only the edge gives it back, and only to a slot that is still draining.
    assert.match(reactivated, /^\| [^|]*\bborda\b[^|]*`draining`[^|]*\|/)
    assert.match(reactivated, /nada foi alterado/)

    const [started = "", ...more] = rows.filter((line) =>
      /^\| `deployment_failed`[^|]*`startup`/.test(line)
    )
    assert.deepEqual(more, [])
    assert.match(started, /^\| [^|]*`promote`[^|]*`rollback`[^|]*\|/)
    assert.match(started, /worker[^|]*sempre/)
    assert.match(started, /contêiner \*\*parado\*\*[^|]*já pode ter sido removido/)
    // The code has more than one cause, and each one its own way out, as the CLI says them.
    const cell = wayOut("deployment_failed", "`startup`")
    for (const cause of [
      "has test content",
      "does not have the digest",
      "is not on this machine",
    ]) {
      assert.ok(cell.includes(cause), cause)
    }
    assert.match(cell, /`docker pull`/)
    assert.deepEqual(dockerCommands(cell, "web-x"), [])
    // A refused rollback of the worker leaves the previous one draining, and nothing is promoted until
    // all of them ended.
    assert.match(
      cell,
      /worker[^|]*`draining`[^|]*`promotion_blocked_by_draining`[^|]*`retire\(worker\)` até `retired: true`[^|]*`promote\(\)`/
    )
    assert.doesNotMatch(cell, /aprovado\. `is not on this machine`/)
    const [admitted = ""] =
      /^\*\*Imagem admitida \(CA-40\):\*\*.*$/m.exec(readFileSync(GUIDE, "utf8")) ?? []
    assert.match(admitted, /`rollback` da borda para slot em `draining`/)
    assert.doesNotMatch(admitted, /`rollback` para slot em `draining`/)
  })

  it("uses in the example of deploy.json the Docker context of the units", () => {
    const guide = readFileSync(GUIDE, "utf8")
    const [, json = ""] =
      /Exemplo mínimo de `deploy\.json`:\n\n```json\n([^`]*)```/.exec(guide) ?? []
    const { dockerContext, stateDirectory } = parseConfig(json)
    assert.equal(stateDirectory, "/var/lib/portfolio/deploy/state")
    const units = resolve(import.meta.dirname, "../../../systemd")
    const contexts = readdirSync(units).flatMap((name) =>
      name.endsWith(".service")
        ? [
            ...readFileSync(resolve(units, name), "utf8").matchAll(
              /^Environment=PORTFOLIO_DOCKER_CONTEXT=(.*)$/gm
            ),
          ].map(([, context]) => context)
        : []
    )
    assert.ok(contexts.length >= 8)
    assert.deepEqual([...new Set(contexts)], [dockerContext])
    assert.match(guide, /`dockerContext` precisa ser o mesmo contexto das unidades/)
  })

  it("documents every exit code and command of the CLI", () => {
    const guide = readFileSync(GUIDE, "utf8")
    const start = guide.indexOf("### CLI de operação (P3y)")
    assert.ok(start >= 0)
    const section = guide.slice(start, guide.indexOf("\n### Pendências", start))
    for (const code of Object.values(EXIT))
      assert.match(section, new RegExp(`^\\| \`${code}\` \\|`, "m"))
    assert.match(section, /`KillMode=mixed`/)
    for (const command of COMMANDS) assert.match(section, new RegExp(`^\\| \`${command}\\b`, "m"))
  })

  it("explains every problem that the final check names", () => {
    const guide = readFileSync(GUIDE, "utf8")
    const source = readFileSync(resolve(import.meta.dirname, "../../inspection.mts"), "utf8")
    const codes = [...source.matchAll(/code: "(\w+)"/g)].map(([, code = ""]) => code)
    assert.ok(codes.length > 6)
    for (const code of new Set([
      ...codes,
      "active_slot_stopped",
      "state_unreadable",
      "inspection_failed",
    ])) {
      assert.match(guide, new RegExp(`^\\|.*\`${code}\`.*\\|$`, "m"), code)
    }
  })

  it("registers what is still mandatory before production use", () => {
    const guide = readFileSync(GUIDE, "utf8")
    const start = guide.indexOf("### Pendências obrigatórias antes do uso em produção (P3o)")
    assert.ok(start >= 0)
    const section = guide.slice(start, guide.indexOf("\n**Troca borda", start))
    assert.match(section, /não use o orquestrador em produção/)
    for (const service of ["web-a", "api-a", "rum-a", "worker"]) {
      assert.match(section, new RegExp(`\`${service}\`.*rótulos`))
    }
    assert.match(section, /`portfolio\.service` e os slots/)
    assert.match(section, /Timer do `retire`/)
    assert.match(section, /Node 26 no host/)
    assert.match(section, /fora do `PATH` geral/)
    assert.match(section, /teste que recuse nas demais/)
    assert.doesNotMatch(section, /decisão pendente do proprietário/)
    assert.match(section, /Manifesto final selado/)
  })
  it("registers the owner exception for Node on the host in the decisions", () => {
    const decisions = readFileSync(
      resolve(import.meta.dirname, "../../../../aicontext/decisoes.md"),
      "utf8"
    )
    assert.match(decisions, /Exceção de Node no host para a CLI de deploy/)
    assert.match(decisions, /infra\/deploy\/cli\.mts/)
    assert.match(decisions, /timer do `retire`/)
    assert.match(decisions, /Alternativa rejeitada/)
  })
})

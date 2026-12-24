import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"

const GUIDE = resolve(import.meta.dirname, "../aicontext/infraestrutura.md")
const DECISIONS = resolve(import.meta.dirname, "../aicontext/decisoes.md")

describe("P3q documentation current state", () => {
  it("does not describe R2 delivery as a future P3q task", () => {
    const guide = readFileSync(GUIDE, "utf8")
    const decisions = readFileSync(DECISIONS, "utf8")
    assert.doesNotMatch(guide, /será ligado na P3q/i)
    assert.doesNotMatch(guide, /R2, GFS e envio remoto ficam para a P3q/i)
    assert.doesNotMatch(decisions, /R2, GFS e envio remoto ficam para a P3q/i)
    assert.match(guide, /a P3q publica o mesmo lote no destino R2 configurado/i)
    const stale = guide.replace(
      "a P3q publica o mesmo lote no destino R2 configurado",
      "o envio ao R2 será ligado na P3q"
    )
    assert.match(stale, /será ligado na P3q/i)
  })
})

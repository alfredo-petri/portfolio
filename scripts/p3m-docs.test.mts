import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"

const SPEC = resolve(import.meta.dirname, "../specs/004-infraestrutura.md")

const separatedReviewParagraphs = (text: string): boolean =>
  /\*\*Revisão 1 da P3m:\*\*[\s\S]*?segunda subida\.\n\n(?:\*\*Revisão 2 da P3m:\*\*[\s\S]*?\n\n)?\*\*Implementado na P3n/.test(
    text
  )

describe("P3m documentation formatting (review round 2)", () => {
  it("keeps the P3m review paragraphs separate from the P3n paragraph", () => {
    const spec = readFileSync(SPEC, "utf8")
    assert.equal(
      separatedReviewParagraphs(spec),
      true,
      "Spec 004 must separate Revisão 1/2 da P3m and Implementado na P3n with blank lines"
    )
    assert.equal(
      separatedReviewParagraphs(spec.replace("segunda subida.\n\n", "segunda subida. ")),
      false,
      "concatenating the P3m review to the P3n paragraph must fail"
    )
  })
})

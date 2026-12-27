// The guide is what the operator follows in an outage, so the tests take the commands from it.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const GUIDE = join(import.meta.dirname, "../../../../aicontext/infraestrutura.md")

// The way out in the row of the recovery table whose first cell has every one of these texts.
export const wayOut = (...sign: readonly string[]): string => {
  const rows = readFileSync(GUIDE, "utf8")
    .split("\n")
    .map((line) => line.split(/(?<!\\)\| /).map((cell) => cell.replace(/ \|$/, "").trim()))
    .filter(([, first = ""]) => sign.every((text) => first.includes(text)))
  assert.equal(rows.length, 1, `rows for ${sign.join(", ")}`)
  return rows[0]?.at(-1) ?? ""
}

// The Docker commands of that cell, in order, as arguments, about one container.
export const dockerCommands = (cell: string, containerId: string): readonly string[][] =>
  [...cell.matchAll(/`docker ([^`]*<containerId>[^`]*)`/g)].map(([, command = ""]) =>
    [...command.matchAll(/'([^']*)'|(\S+)/g)].map(([, quoted, plain = ""]) =>
      (quoted ?? plain).replace("<containerId>", containerId)
    )
  )

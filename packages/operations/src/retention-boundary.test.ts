import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../../../", import.meta.url))

describe("P3p/P3m retention boundary (coordination round 3)", () => {
  it("keeps systemd units out of P3p and records the one-shot container timer as a P3m requirement", () => {
    expect(existsSync(`${root}/infra/systemd`)).toBe(false)
    const guide = readFileSync(`${root}/aicontext/infraestrutura.md`, "utf8")
    const changeset = readFileSync(`${root}/.changeset/local-backup-operations.md`, "utf8")
    for (const text of [guide, changeset]) {
      expect(text).toContain("P3m")
      expect(text).toMatch(/contêiner one-shot|one-shot container/)
      expect(text).toMatch(/rede do PostgreSQL|PostgreSQL network/)
    }
  })
})

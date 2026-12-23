import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

const PACKAGE = fileURLToPath(new URL("../..", import.meta.url))

// Runs the real command on a copy of the package, because it always reads its own migrations.
describe("check-migrations", () => {
  let copy: string

  beforeEach(() => {
    copy = mkdtempSync(join(tmpdir(), "portfolio-check-migrations-"))
    for (const name of ["package.json", "src", "migrations"]) {
      cpSync(join(PACKAGE, name), join(copy, name), { recursive: true })
    }
    symlinkSync(join(PACKAGE, "node_modules"), join(copy, "node_modules"))
  })

  afterEach(() => {
    rmSync(copy, { recursive: true, force: true })
  })

  const run = () => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [join(copy, "src/cli/check-migrations.ts")],
      { encoding: "utf8" }
    )
    return { status, stdout, stderr }
  }

  it("accepts the committed migrations", () => {
    expect(run()).toEqual({ status: 0, stdout: "Migrations match the schema.\n", stderr: "" })
  })

  it("exits with code 1 and names the table when a migration loses UNLOGGED", () => {
    const migration = join(copy, "migrations/0001_contact_rate_limit.sql")
    const sql = readFileSync(migration, "utf8")
    writeFileSync(migration, sql.replace("CREATE UNLOGGED TABLE", "CREATE TABLE"))

    expect(run()).toEqual({
      status: 1,
      stdout: "",
      stderr: "The migrations must create these tables as UNLOGGED: app.contact_rate_limit\n",
    })
  })

  it("exits with code 1 when a migration generated again loses the erasure trigger", () => {
    const migration = join(copy, "migrations/0002_erasure_registry.sql")
    const sql = readFileSync(migration, "utf8")
    writeFileSync(migration, sql.slice(0, sql.indexOf("CREATE FUNCTION")))

    expect(run()).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "The migrations must keep these parts of the erasure registry: function app.register_erasure, trigger register_erasure on app.operation, erasure registry backfill\n",
    })
  })
})

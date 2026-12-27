import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, describe, expect, it } from "vitest"

import { setupTestDatabase } from "../testing/test-database.ts"

const CLI = fileURLToPath(new URL("./bootstrap-owner.ts", import.meta.url))
const root = mkdtempSync(join(tmpdir(), "portfolio-owner-file-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

// The owner arrives by a private file: neither argv nor any output carries the personal data.
describe("bootstrap-owner from a private owner file (Spec 004, 8.2, P3x)", () => {
  const database = setupTestDatabase()

  const file = (name: string, content: unknown, mode = 0o600): string => {
    const path = join(root, name)
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), { mode })
    return path
  }
  const run = (env: Record<string, string>, args: string[] = []) =>
    spawnSync(process.execPath, ["--conditions=development", CLI, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
      ...{ timeout: 60_000, killSignal: "SIGKILL" },
    })
  const noEcho = (output: string, values: string[]): void => {
    for (const value of values) expect(output).not.toContain(value)
  }

  it("creates the owner without exposing e-mail or name in arguments or output", () => {
    const organizationId = randomUUID()
    const email = `owner-${randomUUID()}@example.com`
    const name = "Synthetic Person Name"
    const owner = file(`owner-${organizationId}.json`, {
      email,
      name,
      organizationName: "Synthetic Organization",
    })
    const env = {
      DATABASE_URL: database.url,
      PORTFOLIO_ORGANIZATION_ID: organizationId,
      PORTFOLIO_OWNER_FILE: owner,
    }
    const created = run(env)
    expect({ code: created.status, stderr: created.stderr }).toEqual({ code: 0, stderr: "" })
    expect(created.stdout).toBe(`organization ${organizationId}: owner grant created\n`)
    noEcho(created.stdout + created.stderr, [email, name])
    const repeated = run(env)
    expect(repeated.stdout).toBe(`organization ${organizationId}: owner grant already active\n`)
    expect(repeated.status).toBe(0)

    // The flags remain for compatibility with existing callers.
    const other = randomUUID()
    const legacy = run(
      {
        DATABASE_URL: database.url,
        PORTFOLIO_ORGANIZATION_ID: other,
      },
      [
        "--email",
        "legacy@example.com",
        "--name",
        "Legacy Owner",
        "--organization-name",
        "Synthetic Organization",
      ]
    )
    expect(legacy.status, legacy.stderr).toBe(0)
    expect(legacy.stdout).toBe(`organization ${other}: owner grant created\n`)
  })

  it("refuses a file that is not private, not regular or not exactly the owner document", () => {
    const organizationId = randomUUID()
    const content = {
      email: "person@example.com",
      name: "Synthetic Person",
      organizationName: "Synthetic Organization",
    }
    const env = (path: string, extra: Record<string, string> = {}) => ({
      DATABASE_URL: database.url,
      PORTFOLIO_ORGANIZATION_ID: organizationId,
      PORTFOLIO_OWNER_FILE: path,
      ...extra,
    })
    const broad = file("broad.json", content, 0o644)
    const link = join(root, "owner-link.json")
    symlinkSync(file("real.json", content), link)
    const cases: ReadonlyArray<readonly [string, string, Record<string, string>]> = [
      ["too broad", broad, {}],
      ["symlink", link, {}],
      ["missing", join(root, "absent.json"), {}],
      ["extra field", file("extra.json", { ...content, role: "owner" }), {}],
      ["empty field", file("empty.json", { ...content, name: " " }), {}],
      ["not JSON", file("broken.json", "{"), {}],
      ["conflict with options", file("conflict.json", content), {}],
    ]
    for (const [name, path, extra] of cases) {
      const args = name === "conflict with options" ? ["--email", "x@example.com"] : []
      const refused = run(env(path, extra), args)
      expect(refused.status, name).toBe(1)
      expect(refused.stdout, name).toBe("")
      expect(refused.stderr, name).toMatch(
        /PORTFOLIO_OWNER_FILE (must be a private|or the --email)|invalid arguments|Use --email/
      )
      noEcho(refused.stdout + refused.stderr, ["person@example.com", "Synthetic Person"])
    }
    return database.pool
      .query<{
        total: number
      }>("select count(*)::int as total from auth.user where email = 'person@example.com'")
      .then(({ rows }) => expect(rows[0]!.total).toBe(0))
  })
})

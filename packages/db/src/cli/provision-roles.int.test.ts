import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { describe, expect, inject, it } from "vitest"

import { ROLE_PASSWORD_ENV, testRolePasswords } from "../roles.ts"

const CLI = fileURLToPath(new URL("./provision-roles.ts", import.meta.url))
const USAGE =
  "provision-roles: DATABASE_ADMIN_URL and PORTFOLIO_MIGRATION_PASSWORD, PORTFOLIO_API_PASSWORD, PORTFOLIO_WORKER_PASSWORD, PORTFOLIO_BACKUP_PASSWORD are required.\n"

describe("provision-roles CLI", () => {
  it("refuses missing configuration with fixed names and no values", () => {
    const secret = "secret-value-must-not-echo"
    const result = spawnSync(process.execPath, [CLI], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_ADMIN_URL: "", PORTFOLIO_API_PASSWORD: secret },
    })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe(USAGE)
    expect(result.stderr).not.toContain(secret)
    expect(USAGE).toContain(ROLE_PASSWORD_ENV.api)
  })

  it("refuses a password that clients could normalize differently, without echoing it", () => {
    const result = spawnSync(process.execPath, [CLI], {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_ADMIN_URL: "postgres://nobody@127.0.0.1:1/none",
        [ROLE_PASSWORD_ENV.migration]: "fine",
        [ROLE_PASSWORD_ENV.api]: "senha-não-ascii",
        [ROLE_PASSWORD_ENV.worker]: "fine",
        [ROLE_PASSWORD_ENV.backup]: "line\nbreak",
      },
    })
    expect(result).toMatchObject({
      status: 1,
      stdout: "",
      stderr:
        "provision-roles: PORTFOLIO_API_PASSWORD, PORTFOLIO_BACKUP_PASSWORD must be printable ASCII text.\n",
    })
  })

  it("provisions idempotently without printing credentials", () => {
    const adminUrl = inject("adminDatabaseUrl")
    const passwords = testRolePasswords(adminUrl)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_ADMIN_URL: adminUrl,
      [ROLE_PASSWORD_ENV.migration]: passwords.migration,
      [ROLE_PASSWORD_ENV.api]: passwords.api,
      [ROLE_PASSWORD_ENV.worker]: passwords.worker,
      [ROLE_PASSWORD_ENV.backup]: passwords.backup,
    }
    const result = spawnSync(process.execPath, [CLI], { encoding: "utf8", env })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("PostgreSQL roles provisioned.\n")
    expect(result.stderr).toBe("")
    const admin = new URL(adminUrl)
    for (const value of [
      adminUrl,
      decodeURIComponent(admin.password),
      ...Object.values(passwords),
    ]) {
      expect(result.stdout).not.toContain(value)
      expect(result.stderr).not.toContain(value)
    }
  })
})

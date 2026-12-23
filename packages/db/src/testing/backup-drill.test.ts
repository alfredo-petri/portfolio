import { describe, expect, it } from "vitest"

import { redactSecrets, skipsBackupDrill } from "./backup-drill.ts"

describe("skipsBackupDrill (A15)", () => {
  it("skips only outside CI and without a Docker context", () => {
    expect(skipsBackupDrill({})).toBe(true)
    expect(skipsBackupDrill({ PORTFOLIO_DOCKER_CONTEXT: "rootless" })).toBe(false)
    expect(skipsBackupDrill({ CI: "true" })).toBe(false)
    expect(skipsBackupDrill({ CI: "true", PORTFOLIO_DOCKER_CONTEXT: "" })).toBe(false)
  })
})

describe("redactSecrets", () => {
  it("keeps the diagnosis and removes passwords", () => {
    const stderr = [
      "docker: Error response from daemon: port is already allocated",
      "connecting to postgres://postgres:url-password@127.0.0.1:5432/portfolio",
      "PGPASSWORD=env-password POSTGRES_PASSWORD='quoted-password' psql",
      "FATAL: password portfolio-backup-password-0123456789abcdef refused",
    ].join("\n")

    expect(redactSecrets(stderr)).toBe(
      [
        "docker: Error response from daemon: port is already allocated",
        "connecting to postgres://***@127.0.0.1:5432/portfolio",
        "PGPASSWORD=*** POSTGRES_PASSWORD=*** psql",
        "FATAL: password *** refused",
      ].join("\n")
    )
  })
})

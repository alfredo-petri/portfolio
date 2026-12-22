import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const CLI = fileURLToPath(new URL("./migrate.ts", import.meta.url))

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })

describe("migrate CLI errors", () => {
  it("prints only a fixed category and safe code without host, port, user or password", async () => {
    const port = await freePort()
    const username = `migrate_user_${randomUUID()}`
    const password = `migrate-password-${randomUUID()}`
    const result = spawnSync(process.execPath, [CLI], {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: `postgres://${username}:${password}@127.0.0.1:${port}/postgres`,
      },
    })

    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("migrate failed: could not connect to the database (ECONNREFUSED)\n")
    for (const leak of [
      "127.0.0.1",
      String(port),
      username,
      password,
      "postgres://",
      "Unhandled",
      "at ",
    ]) {
      expect(result.stderr).not.toContain(leak)
    }
  })
})

// Every PostgreSQL container on a Portfolio volume holds the lock of the volume (Spec 004, 8.2, T41/T44).
// Real PostgreSQL 18 containers share one volume: 20 later starts never get a second active server,
// the first database stays readable and writable, the message names its holder, and a crash releases
// the lock without cleanup.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { describe, it } from "node:test"

import { docker, uniqueName, waitFor } from "../helpers/fixture.mts"

const POSTGRES_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
const LOCK_SOURCE = resolve(import.meta.dirname, "../../postgres-lock.sh")
const PASSWORD = "lock-test-password"
const MOUNT = `type=bind,src=${LOCK_SOURCE},dst=/usr/local/libexec/portfolio/postgres-lock.sh,readonly`

const serverArguments = (name: string, volume: string): string[] => [
  ...["--name", name, "--network", "none", "--mount", MOUNT],
  ...["--entrypoint", "/bin/sh"],
  ...["--env", `POSTGRES_PASSWORD=${PASSWORD}`, "--env", "POSTGRES_DB=portfolio"],
  ...["--volume", `${volume}:/var/lib/postgresql`],
  POSTGRES_IMAGE,
  "/usr/local/libexec/portfolio/postgres-lock.sh",
  "postgres",
]

describe("exclusive lock of the PostgreSQL volume (T41/T44)", { timeout: 600_000 }, () => {
  it("keeps one active server through 20 real races and releases the lock after a crash", async () => {
    const volume = uniqueName("pg-lock")
    const first = uniqueName("pg-first")
    const next = uniqueName("pg-next")
    const names = [first]
    const create = () => docker(["volume", "create", volume])
    const rm = (container: string) => docker(["rm", "--force", container], { allowFailure: true })
    const sql = (container: string, statement: string): string =>
      docker([
        ...["exec", "--env", `PGPASSWORD=${PASSWORD}`, container],
        ...["psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "portfolio"],
        ...["-At", "-v", "ON_ERROR_STOP=1", "-c", statement],
      ]).stdout.trim()
    const ready = (container: string): Promise<unknown> =>
      waitFor(
        () =>
          docker(
            [
              "exec",
              container,
              "pg_isready",
              "-q",
              "-h",
              "127.0.0.1",
              "-U",
              "postgres",
              "-d",
              "portfolio",
            ],
            { allowFailure: true, timeout: 10_000 }
          ).status === 0 || undefined,
        60_000,
        `PostgreSQL ${container}`
      )
    try {
      create()
      docker(["run", "--detach", "--pull", "never", ...serverArguments(first, volume)])
      await ready(first)
      const firstId = docker(["inspect", "--format", "{{.Id}}", first]).stdout.trim()
      const holder = firstId.slice(0, 12)
      sql(first, "create table marker (name text not null)")
      sql(first, "insert into marker (name) values ('first')")
      assert.equal(sql(first, "select name from marker"), "first")

      for (let race = 1; race <= 20; race += 1) {
        const rival = uniqueName(`pg-rival-${race}`)
        const result = docker(["run", "--rm", ...serverArguments(rival, volume)], {
          allowFailure: true,
          timeout: 60_000,
        })
        assert.notEqual(result.status, 0, `race ${race}: a second server started`)
        assert.match(
          `${result.stderr}\n${result.stdout}`,
          new RegExp(`already in use by container ${holder}`),
          `race ${race}: ${result.stderr}`
        )
        assert.equal(
          docker(["inspect", "--format", "{{.State.Running}}", first]).stdout.trim(),
          "true",
          `race ${race}: the first server stopped`
        )
        assert.deepEqual(
          docker(["ps", "--filter", `volume=${volume}`, "--format", "{{.Names}}"])
            .stdout.trim()
            .split("\n")
            .filter(Boolean),
          [first],
          `race ${race}: another active container mounts the volume`
        )
        // Read and write on the first server, which never shared its files with another one.
        sql(first, `insert into marker (name) values ('race-${race}')`)
        assert.equal(sql(first, "select name from marker where name = 'first'"), "first")
        assert.equal(
          sql(first, "select count(*) from marker"),
          String(race + 1),
          `race ${race}: count`
        )
      }

      // A crash leaves the file with the last holder, but no lock held by the kernel.
      docker(["kill", "--signal", "KILL", first])
      rm(first)
      names.splice(names.indexOf(first), 1)
      docker(["run", "--detach", "--pull", "never", ...serverArguments(next, volume)])
      names.push(next)
      await ready(next)
      assert.equal(sql(next, "select count(*) from marker"), "21")
      sql(next, "insert into marker (name) values ('recovered')")
      assert.equal(sql(next, "select count(*) from marker"), "22")
      assert.equal(sql(next, "select count(*) from marker where name = 'recovered'"), "1")
    } finally {
      for (const name of names) rm(name)
      docker(["volume", "rm", "--force", volume], { allowFailure: true })
    }
  })
})

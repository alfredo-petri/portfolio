import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"

import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { uuidv7 } from "@portfolio/shared-kernel"

import {
  DATABASE_ROLE_NAMES,
  LOGIN_ROLES,
  databaseUrlForRole,
  provisionDatabaseRoles,
  type LoginRole,
  type RolePasswords,
} from "./roles.ts"
import { skipsBackupDrill } from "./testing/backup-drill.ts"
import { startIsolatedCluster, type IsolatedCluster } from "./testing/isolated-cluster.ts"

const MIGRATE = fileURLToPath(new URL("./cli/migrate.ts", import.meta.url))
const TIMEOUT_MS = 120_000

const newPasswords = (): RolePasswords => {
  const password = () => `plain-${randomBytes(12).toString("hex")}`
  return { migration: password(), api: password(), worker: password(), backup: password() }
}

const withClient = async <T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> => {
  const client = new pg.Client({ connectionString: url })
  client.on("error", () => undefined)
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

describe.skipIf(skipsBackupDrill(process.env))(
  "role provisioning on a server of its own (Spec 004, 6.4)",
  { timeout: TIMEOUT_MS },
  () => {
    let cluster: IsolatedCluster

    beforeAll(() => {
      cluster = startIsolatedCluster()
    }, TIMEOUT_MS)
    afterAll(() => cluster?.stop())

    const createDatabase = async () => {
      const name = `portfolio_test_${randomBytes(6).toString("hex")}`
      await withClient(cluster.adminUrl, (admin) => admin.query(`create database ${name}`))
      const adminUrl = new URL(cluster.adminUrl)
      adminUrl.pathname = `/${name}`
      const database = {
        name,
        adminUrl: adminUrl.toString(),
        url: (role: LoginRole, passwords: RolePasswords) =>
          databaseUrlForRole(cluster.adminUrl, name, role, passwords),
        provision: (passwords: RolePasswords) =>
          provisionDatabaseRoles(adminUrl.toString(), passwords),
        migrate: (passwords: RolePasswords) => {
          const { status, stdout, stderr } = spawnSync(process.execPath, [MIGRATE], {
            encoding: "utf8",
            env: { ...process.env, DATABASE_URL: database.url("migration", passwords) },
          })
          return { status, stdout, stderr }
        },
        triggerOwner: () =>
          withClient(database.adminUrl, async (admin) => {
            const { rows } = await admin.query<{ owner: string }>(
              `select proowner::regrole::text as owner from pg_proc
                where oid = 'app.register_erasure()'::regprocedure`
            )
            return rows[0]?.owner
          }),
      }
      return database
    }
    type Database = Awaited<ReturnType<typeof createDatabase>>

    const MIGRATED = { status: 0, stdout: "Migrations applied.\n", stderr: "" }
    const TRIGGER_OWNER = "portfolio_erasure_trigger"

    // The API requests an erasure and the worker finishes it, each with its own login.
    const registeredErasure = async (database: Database, passwords: RolePasswords) => {
      const [organizationId, operationId] = [uuidv7(), uuidv7()]
      await withClient(database.url("migration", passwords), (migration) =>
        migration.query("insert into app.organization (id, name) values ($1, 'Example')", [
          organizationId,
        ])
      )
      const states: unknown[] = []
      const state = () =>
        withClient(database.adminUrl, async (admin) => {
          const { rows } = await admin.query<{ state: string }>(
            "select state from app.erasure_registry where operation_id = $1",
            [operationId]
          )
          states.push(rows[0]?.state)
        })
      await withClient(database.url("api", passwords), (api) =>
        api.query(
          `insert into app.operation (organization_id, id, actor_key, action, resource_type,
              resource_id, idempotency_key, request_hash, status, created_at)
            values ($1, $2, 'user:example', 'contact-message.erase', 'contact-message', $3, $4,
              'hash', 'pending', now())`,
          [organizationId, operationId, uuidv7(), uuidv7()]
        )
      )
      await state()
      await withClient(database.url("worker", passwords), (worker) =>
        worker.query(
          "update app.operation set status = 'succeeded', completed_at = now() where id = $1",
          [operationId]
        )
      )
      await state()
      return states
    }

    it("keeps the trigger owner and the migrations working after new passwords", async () => {
      const database = await createDatabase()
      const [old, current] = [newPasswords(), newPasswords()]
      await database.provision(old)
      expect(database.migrate(old)).toEqual(MIGRATED)

      await database.provision(current)

      expect(await database.triggerOwner()).toBe(TRIGGER_OWNER)
      expect(database.migrate(current)).toEqual(MIGRATED)
      expect(database.migrate(current)).toEqual(MIGRATED)
      expect(await database.triggerOwner()).toBe(TRIGGER_OWNER)
      expect(await registeredErasure(database, current)).toEqual(["pending", "done"])
      for (const role of LOGIN_ROLES) {
        await expect(
          withClient(database.url(role, old), async () => undefined),
          role
        ).rejects.toMatchObject({ code: "28P01" })
      }
    })

    it.each(["provision", "migrate"] as const)(
      "returns the trigger to its owner when the wrong one is found by %s",
      async (repair) => {
        const database = await createDatabase()
        const passwords = newPasswords()
        await database.provision(passwords)
        expect(database.migrate(passwords)).toEqual(MIGRATED)
        await withClient(database.adminUrl, (admin) =>
          admin.query("alter function app.register_erasure() owner to portfolio_migration")
        )

        if (repair === "provision") await database.provision(passwords)
        else expect(database.migrate(passwords)).toEqual(MIGRATED)

        expect(await database.triggerOwner()).toBe(TRIGGER_OWNER)
        expect(database.migrate(passwords)).toEqual(MIGRATED)
        expect(await registeredErasure(database, passwords)).toEqual(["pending", "done"])
      }
    )

    it("gives the same result to a restored database provisioned afterwards", async () => {
      const [source, target] = [await createDatabase(), await createDatabase()]
      const [old, current] = [newPasswords(), newPasswords()]
      await source.provision(old)
      expect(source.migrate(old)).toEqual(MIGRATED)
      await registeredErasure(source, old)
      const file = `/tmp/${source.name}.dump`
      expect(
        cluster.exec(
          [
            ...["pg_dump", "-h", "127.0.0.1", "-U", "portfolio_backup", "-d", source.name],
            ...["-Fc", "--exclude-table-data=app.contact_rate_limit", "-f", file],
          ],
          { PGPASSWORD: old.backup }
        )
      ).toEqual({ status: 0, stdout: "", stderr: "" })
      expect(
        cluster.exec([
          ...["pg_restore", "-U", "postgres", "-d", target.name],
          ...["--no-owner", "--no-acl", "--exit-on-error", file],
        ])
      ).toEqual({ status: 0, stdout: "", stderr: "" })

      await target.provision(current)

      expect(await target.triggerOwner()).toBe(TRIGGER_OWNER)
      expect(target.migrate(current)).toEqual(MIGRATED)
      expect(target.migrate(current)).toEqual(MIGRATED)
      expect(await registeredErasure(target, current)).toEqual(["pending", "done"])
    })

    it("serializes provisioning started at once in several databases", async () => {
      const databases = await Promise.all(Array.from({ length: 6 }, createDatabase))
      const passwords = newPasswords()

      const results = await Promise.allSettled(
        databases.flatMap((database) => [
          database.provision(passwords),
          database.provision(passwords),
        ])
      )

      expect(results.filter((result) => result.status === "rejected")).toEqual([])
    })

    it("keeps CONNECT and TEMPORARY closed on postgres and other databases while the admin login reaches postgres", async () => {
      const database = await createDatabase()
      const otherName = `portfolio_other_${randomBytes(4).toString("hex")}`
      const passwords = newPasswords()
      await withClient(cluster.adminUrl, (admin) => admin.query(`create database "${otherName}"`))
      try {
        await database.provision(passwords)
        await withClient(cluster.adminUrl, async (admin) => {
          const roleNames = LOGIN_ROLES.map((role) => DATABASE_ROLE_NAMES[role])
          const trigger = DATABASE_ROLE_NAMES.erasureTrigger
          for (const name of ["postgres", otherName]) {
            for (const role of [...roleNames, trigger]) {
              const { rows } = await admin.query<{ connect: boolean; temporary: boolean }>(
                `select pg_catalog.has_database_privilege($1, $2, 'CONNECT') as connect,
                        pg_catalog.has_database_privilege($1, $2, 'TEMPORARY') as temporary`,
                [role, name]
              )
              expect(rows[0], `${role} on ${name}`).toEqual({ connect: false, temporary: false })
            }
            const publicAcl = await admin.query<{ count: number }>(
              `select count(*)::int as count
                 from pg_catalog.pg_database d,
                      lateral aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
                where d.datname = $1 and a.grantee = 0`,
              [name]
            )
            expect(publicAcl.rows[0]?.count, `PUBLIC ACL on ${name}`).toBe(0)
          }
          const adminGrant = await admin.query<{ ok: boolean }>(
            `select exists (
               select 1
                 from pg_catalog.pg_database d,
                      lateral aclexplode(d.datacl) a
                where d.datname = 'postgres'
                  and a.grantee = (select oid from pg_catalog.pg_roles where rolname = current_user)
                  and a.privilege_type = 'CONNECT'
             ) as ok`
          )
          expect(adminGrant.rows[0]?.ok).toBe(true)
          expect(
            await admin.query("select 1 from pg_catalog.pg_database where datname = 'postgres'")
          ).toMatchObject({ rowCount: 1 })
        })
        // The administrative login keeps reaching postgres for the provisioning lock.
        await withClient(
          (() => {
            const url = new URL(cluster.adminUrl)
            url.pathname = "/postgres"
            return url.toString()
          })(),
          (admin) => admin.query("select 1")
        )
        for (const role of LOGIN_ROLES) {
          await expect(
            withClient(
              databaseUrlForRole(cluster.adminUrl, otherName, role, passwords),
              async () => undefined
            ),
            `other database ${role}`
          ).rejects.toMatchObject({ code: "42501" })
          await expect(
            withClient(databaseUrlForRole(cluster.adminUrl, otherName, role, passwords), (client) =>
              client.query("select 1")
            ),
            `other database query ${role}`
          ).rejects.toMatchObject({ code: "42501" })
        }
        for (const role of LOGIN_ROLES) {
          await withClient(database.url(role, passwords), async (client) => {
            const privileges = await client.query<{ connect: boolean; temporary: boolean }>(
              `select pg_catalog.has_database_privilege(current_user, current_database(), 'CONNECT') as connect,
                      pg_catalog.has_database_privilege(current_user, current_database(), 'TEMPORARY') as temporary`
            )
            expect(privileges.rows[0], `${role} on target`).toEqual({
              connect: true,
              temporary: false,
            })
          })
        }
        await withClient(database.url("api", passwords), async (api) => {
          await expect(
            api.query("create temp table forbidden_temp (id integer)")
          ).rejects.toMatchObject({ code: "42501" })
        })
      } finally {
        await withClient(cluster.adminUrl, (admin) =>
          admin.query(`drop database if exists "${otherName}" with (force)`)
        )
      }
    })

    describe("with every statement in the server log", () => {
      beforeAll(async () => {
        await withClient(cluster.adminUrl, async (admin) => {
          await admin.query("alter system set log_statement = 'all'")
          await admin.query("select pg_reload_conf()")
        })
      })

      it("never sends a password that the log would keep, even when ALTER ROLE fails", async () => {
        const database = await createDatabase()
        const passwords = newPasswords()
        await database.provision(passwords)
        await withClient(database.url("api", passwords), (api) => api.query("select 1"))

        // The contrib module refuses a password equal to the name of the role.
        const refusing = new URL(database.adminUrl)
        refusing.searchParams.set("options", "-c session_preload_libraries=passwordcheck")
        const failing = { ...newPasswords(), backup: "portfolio_backup" }
        await expect(provisionDatabaseRoles(refusing.toString(), failing)).rejects.toMatchObject({
          code: "22023",
        })

        const marker = `portfolio_log_sync_${randomBytes(8).toString("hex")}`
        await withClient(cluster.adminUrl, (admin) => admin.query(`select '${marker}'`))

        const log = await cluster.serverLogUntil(marker)
        for (const password of [
          ...Object.values(passwords),
          ...[failing.migration, failing.api, failing.worker],
        ]) {
          expect(log).not.toContain(password)
        }
        expect(log).toMatch(/ERROR: {2}password must not/)
        expect(log).not.toMatch(/PASSWORD '(?!SCRAM-SHA-256\$)/)
        expect(log).toMatch(/ALTER ROLE portfolio_api PASSWORD 'SCRAM-SHA-256\$/)
      })
    })
  }
)

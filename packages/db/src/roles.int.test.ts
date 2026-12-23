import pg from "pg"
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"

import { uuidv7 } from "@portfolio/shared-kernel"

import { provisionDatabaseRoles, testRolePasswords } from "./roles.ts"
import { dropDatabase, uniqueTestDatabaseName } from "./testing/index.ts"
import { setupTestDatabase, type TestDatabase } from "./testing/test-database.ts"

const ROLES = {
  migration: "portfolio_migration",
  api: "portfolio_api",
  worker: "portfolio_worker",
  backup: "portfolio_backup",
  trigger: "portfolio_erasure_trigger",
} as const

type ManagedRole =
  | (typeof ROLES)["api"]
  | (typeof ROLES)["worker"]
  | (typeof ROLES)["backup"]
  | (typeof ROLES)["trigger"]
type TablePrivilege =
  | "SELECT"
  | "INSERT"
  | "UPDATE"
  | "DELETE"
  | "TRUNCATE"
  | "REFERENCES"
  | "TRIGGER"
type ColumnPrivilege = "SELECT" | "INSERT" | "UPDATE"

type ExpectedAccess = {
  table?: Partial<Record<TablePrivilege, boolean>>
  columns?: Partial<Record<ColumnPrivilege, readonly string[]>>
}

const ALL_TABLE_PRIVILEGES: readonly TablePrivilege[] = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
]
const COLUMN_PRIVILEGES: readonly ColumnPrivilege[] = ["SELECT", "INSERT", "UPDATE"]

const APP_TABLES = {
  access_grant: [
    "organization_id",
    "id",
    "user_id",
    "role",
    "locales",
    "granted_by",
    "created_at",
    "expires_at",
    "revoked_at",
  ],
  audit_entry: [
    "organization_id",
    "id",
    "actor_key",
    "action",
    "resource_type",
    "resource_id",
    "decision",
    "reason",
    "operation_id",
    "trace_id",
    "occurred_at",
  ],
  contact_message: [
    "organization_id",
    "id",
    "locale",
    "name",
    "email",
    "message",
    "received_at",
    "erased_at",
  ],
  contact_notification: ["organization_id", "message_id", "notified_at"],
  contact_rate_limit: ["client_key", "hits", "expires_at"],
  domain_event: [
    "organization_id",
    "id",
    "type",
    "version",
    "occurred_at",
    "actor_type",
    "actor_id",
    "subject_type",
    "subject_id",
    "operation_id",
    "traceparent",
    "payload",
  ],
  operation: [
    "organization_id",
    "id",
    "actor_key",
    "action",
    "resource_type",
    "resource_id",
    "idempotency_key",
    "request_hash",
    "status",
    "response",
    "result",
    "created_at",
    "completed_at",
    "exhausted_at",
  ],
  organization: ["id", "name", "created_at"],
  erasure_registry: [
    "organization_id",
    "operation_id",
    "message_id",
    "state",
    "state_version",
    "reason",
    "occurred_at",
    "sequence",
  ],
} as const

const JOB_INSERT_COLUMNS = [
  "id",
  "name",
  "priority",
  "data",
  "start_after",
  "created_on",
  "singleton_key",
  "singleton_on",
  "group_id",
  "group_tier",
  "expire_seconds",
  "deletion_seconds",
  "keep_until",
  "retry_limit",
  "retry_delay",
  "retry_backoff",
  "retry_delay_max",
  "policy",
  "dead_letter",
  "heartbeat_seconds",
  "blocked",
  "blocking",
  "pending_dependencies",
  "trace_context",
] as const

const QUEUE_UPDATE_COLUMNS = [
  "monitor_claim_on",
  "monitor_on",
  "maintain_on",
  "deferred_count",
  "blocked_count",
  "queued_count",
  "ready_count",
  "active_count",
  "failed_count",
  "singletons_active",
  "retained_count",
  "retained_on",
  "total_count",
  "created_delta",
  "completed_delta",
  "failed_delta",
  "delta_seconds",
  "delta_on",
  "wait_bins",
  "run_bins",
  "ready_oldest_seconds",
  "ready_history",
] as const

const EXPECTED: Record<ManagedRole, Record<string, ExpectedAccess>> = {
  portfolio_api: {
    "app.access_grant": {
      columns: { SELECT: APP_TABLES.access_grant, UPDATE: ["created_at"] },
    },
    "app.audit_entry": { columns: { INSERT: APP_TABLES.audit_entry } },
    "app.contact_message": {
      columns: {
        SELECT: APP_TABLES.contact_message,
        INSERT: APP_TABLES.contact_message,
        UPDATE: ["name", "email", "message", "erased_at"],
      },
    },
    "app.contact_notification": {
      columns: {
        SELECT: ["organization_id", "message_id"],
        INSERT: APP_TABLES.contact_notification,
      },
    },
    "app.contact_rate_limit": {
      table: { DELETE: true },
      columns: {
        SELECT: APP_TABLES.contact_rate_limit,
        INSERT: APP_TABLES.contact_rate_limit,
        UPDATE: ["hits", "expires_at"],
      },
    },
    "app.domain_event": { columns: { INSERT: APP_TABLES.domain_event } },
    "app.operation": {
      columns: {
        SELECT: APP_TABLES.operation,
        INSERT: APP_TABLES.operation,
        UPDATE: ["status", "result", "completed_at"],
      },
    },
    "auth.user": { table: { SELECT: true, INSERT: true, UPDATE: true } },
    "auth.session": { table: { SELECT: true, INSERT: true, UPDATE: true, DELETE: true } },
    "auth.account": { table: { SELECT: true, INSERT: true, UPDATE: true } },
    "auth.verification": { table: { SELECT: true, INSERT: true, UPDATE: true, DELETE: true } },
    "drizzle.__drizzle_migrations": { columns: { SELECT: ["hash", "id"] } },
    "pgboss.queue": { table: { SELECT: true } },
    "pgboss.version": { columns: { SELECT: ["version"] } },
    "pgboss.job_common": {
      columns: { INSERT: JOB_INSERT_COLUMNS, SELECT: ["id"] },
    },
  },
  portfolio_worker: {
    "app.access_grant": {
      columns: { SELECT: APP_TABLES.access_grant, UPDATE: ["created_at"] },
    },
    "app.audit_entry": { columns: { INSERT: APP_TABLES.audit_entry } },
    "app.contact_message": {
      columns: {
        SELECT: APP_TABLES.contact_message,
        UPDATE: ["name", "email", "message", "erased_at"],
      },
    },
    "app.contact_notification": {
      columns: {
        SELECT: ["organization_id", "message_id"],
        INSERT: APP_TABLES.contact_notification,
      },
    },
    "app.domain_event": { columns: { INSERT: APP_TABLES.domain_event } },
    "app.operation": {
      table: { DELETE: true },
      columns: {
        SELECT: APP_TABLES.operation,
        UPDATE: ["status", "result", "completed_at", "exhausted_at"],
      },
    },
    "drizzle.__drizzle_migrations": { columns: { SELECT: ["hash", "id"] } },
    "pgboss.queue": {
      table: { SELECT: true },
      columns: { UPDATE: QUEUE_UPDATE_COLUMNS },
    },
    "pgboss.version": {
      table: { SELECT: true },
      columns: { UPDATE: ["cron_on", "flow_on", "monitor_backoff_on", "reindex_on"] },
    },
    "pgboss.schedule": {
      table: { SELECT: true },
      columns: { UPDATE: ["sent_on", "last_job_id", "kind"] },
    },
    "pgboss.job": { table: { SELECT: true, INSERT: true } },
    "pgboss.job_common": {
      table: { SELECT: true, INSERT: true, UPDATE: true, DELETE: true },
    },
    "pgboss.instance": {
      table: { SELECT: true, INSERT: true, UPDATE: true, DELETE: true },
    },
    "pgboss.job_dependency": { table: { SELECT: true, DELETE: true } },
  },
  portfolio_backup: {
    "app.organization": { columns: { SELECT: APP_TABLES.organization } },
    "app.access_grant": { columns: { SELECT: APP_TABLES.access_grant } },
    "app.audit_entry": { columns: { SELECT: APP_TABLES.audit_entry } },
    "app.contact_message": { columns: { SELECT: APP_TABLES.contact_message } },
    "app.contact_notification": { columns: { SELECT: APP_TABLES.contact_notification } },
    "app.domain_event": { columns: { SELECT: APP_TABLES.domain_event } },
    "app.erasure_registry": { columns: { SELECT: APP_TABLES.erasure_registry } },
    "app.operation": { columns: { SELECT: APP_TABLES.operation } },
    "auth.user": { table: { SELECT: true } },
    "auth.session": { table: { SELECT: true } },
    "auth.account": { table: { SELECT: true } },
    "auth.verification": { table: { SELECT: true } },
    "drizzle.__drizzle_migrations": { columns: { SELECT: ["id", "hash", "created_at"] } },
  },
  portfolio_erasure_trigger: {
    "app.operation": {
      columns: {
        SELECT: ["organization_id", "id", "resource_id", "status", "completed_at", "created_at"],
      },
    },
    "app.erasure_registry": {
      table: { SELECT: true },
      columns: {
        INSERT: APP_TABLES.erasure_registry,
        UPDATE: ["state", "state_version", "reason", "occurred_at", "sequence"],
      },
    },
  },
}

const SCHEMA_EXPECTED: Record<
  ManagedRole,
  { usage: readonly string[]; create: readonly string[] }
> = {
  portfolio_api: { usage: ["app", "auth", "pgboss", "drizzle"], create: [] },
  portfolio_worker: { usage: ["app", "pgboss", "drizzle"], create: [] },
  portfolio_backup: { usage: ["app", "auth", "pgboss", "drizzle"], create: [] },
  portfolio_erasure_trigger: { usage: ["app"], create: [] },
}

const FUNCTION_EXPECTED: Record<ManagedRole, readonly string[]> = {
  portfolio_api: ["app.register_erasure", "pgboss.job_now"],
  portfolio_worker: ["app.register_erasure", "pgboss.job_now", "pgboss.create_queue"],
  portfolio_backup: [],
  portfolio_erasure_trigger: ["app.register_erasure"],
}

const MANAGES_SCHEMAS = ["app", "auth", "pgboss", "drizzle"] as const
const PUBLIC_TABLE_SCHEMA = [
  "job",
  "job_common",
  "queue",
  "version",
  "schedule",
  "subscription",
  "bam",
  "warning",
  "queue_stats",
  "instance",
  "job_dependency",
] as const

const catalog = (database: TestDatabase) => {
  const query = async <T extends pg.QueryResultRow>(text: string, values?: unknown[]) =>
    (await database.pool.query<T>(text, values)).rows
  return {
    tableLevel: async (role: string, table: string, privilege: TablePrivilege) =>
      (
        await query<{ ok: boolean }>("SELECT pg_catalog.has_table_privilege($1, $2, $3) AS ok", [
          role,
          table,
          privilege,
        ])
      )[0]!.ok,
    columnLevel: async (role: string, table: string, column: string, privilege: ColumnPrivilege) =>
      (
        await query<{ ok: boolean }>(
          "SELECT pg_catalog.has_column_privilege($1, $2, $3, $4) AS ok",
          [role, table, column, privilege]
        )
      )[0]!.ok,
    schema: async (role: string, schema: string, privilege: "USAGE" | "CREATE") =>
      (
        await query<{ ok: boolean }>("SELECT pg_catalog.has_schema_privilege($1, $2, $3) AS ok", [
          role,
          schema,
          privilege,
        ])
      )[0]!.ok,
    sequence: async (role: string, sequence: string, privilege: "USAGE" | "SELECT" | "UPDATE") =>
      (
        await query<{ ok: boolean }>("SELECT pg_catalog.has_sequence_privilege($1, $2, $3) AS ok", [
          role,
          sequence,
          privilege,
        ])
      )[0]!.ok,
    function: async (role: string, qualifiedName: string) => {
      const [schema, name] = qualifiedName.split(".")
      return (
        await query<{ ok: boolean }>(
          `select exists (
             select 1
               from pg_catalog.pg_proc p
               join pg_catalog.pg_namespace n on n.oid = p.pronamespace
              where n.nspname = $2 and p.proname = $3
                and pg_catalog.has_function_privilege($1, p.oid, 'EXECUTE')
           ) as ok`,
          [role, schema, name]
        )
      )[0]!.ok
    },
    database: async (role: string, privilege: "CONNECT" | "CREATE" | "TEMPORARY") =>
      (
        await query<{ ok: boolean }>(
          "SELECT pg_catalog.has_database_privilege($1, pg_catalog.current_database(), $2) AS ok",
          [role, privilege]
        )
      )[0]!.ok,
    tables: () =>
      query<{ schema: string; table: string }>(
        `select n.nspname as schema, c.relname as table
           from pg_catalog.pg_class c
           join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where n.nspname = any($1) and c.relkind in ('r', 'p', 'v', 'm')
          order by 1, 2`,
        [MANAGES_SCHEMAS]
      ),
    columns: (schema: string, table: string) =>
      query<{ column: string }>(
        `select attname as column
           from pg_catalog.pg_attribute
          where attrelid = $1::regclass and attnum > 0 and not attisdropped
          order by attnum`,
        [`${schema}.${table}`]
      ),
    objectsWithPublicAcl: () =>
      query<{ object: string }>(
        `select 'schema ' || n.nspname as object
           from pg_catalog.pg_namespace n,
                lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
          where grantee = 0
            and (n.nspname = any($1) or n.nspname = 'public')
         union all
         select 'rel ' || n.nspname || '.' || c.relname
           from pg_catalog.pg_class c
           join pg_catalog.pg_namespace n on n.oid = c.relnamespace,
                lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
          where grantee = 0 and n.nspname = any($1)
         union all
         select 'function ' || n.nspname || '.' || p.proname
           from pg_catalog.pg_proc p
           join pg_catalog.pg_namespace n on n.oid = p.pronamespace,
                lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          where grantee = 0 and n.nspname = any($1)
         order by 1`,
        [MANAGES_SCHEMAS]
      ),
  }
}

describe("PostgreSQL roles and privileges", () => {
  const database = setupTestDatabase()
  const catalogHelpers = catalog(database)
  let api: pg.Pool
  let worker: pg.Pool
  let backup: pg.Pool
  let organizationId: string
  let grantId: string

  beforeAll(async () => {
    organizationId = await database.createOrganization()
    grantId = uuidv7()
    await database.pool.query(
      `insert into app.access_grant (organization_id, id, user_id, role, granted_by)
       values ($1, $2, 'example-user', 'admin', null)`,
      [organizationId, grantId]
    )
    api = new pg.Pool({ connectionString: database.apiUrl, max: 2 })
    worker = new pg.Pool({ connectionString: database.workerUrl, max: 2 })
    backup = new pg.Pool({ connectionString: database.backupUrl, max: 2 })
    for (const pool of [api, worker, backup]) pool.on("error", () => undefined)
  })

  afterAll(async () => {
    await Promise.all([api, worker, backup].map((pool) => pool?.end().catch(() => undefined)))
  })

  it("does not let the API role delete an access grant", async () => {
    await expect(
      api.query("delete from app.access_grant where organization_id = $1 and id = $2", [
        organizationId,
        grantId,
      ])
    ).rejects.toMatchObject({ code: "42501" })
  })

  it("creates idempotent least-privilege roles without granting login to the trigger owner", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const passwords = testRolePasswords(adminUrl)
    await provisionDatabaseRoles(adminUrl, passwords)
    await provisionDatabaseRoles(adminUrl, passwords)

    const roles = await database.adminPool.query<{
      rolname: string
      rolcanlogin: boolean
      rolsuper: boolean
      rolcreatedb: boolean
      rolcreaterole: boolean
      rolreplication: boolean
      rolbypassrls: boolean
    }>(
      `select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
         from pg_catalog.pg_roles where rolname = any($1) order by rolname`,
      [Object.values(ROLES)]
    )
    expect(roles.rows).toEqual(
      [
        { name: "portfolio_api", login: true },
        { name: "portfolio_backup", login: true },
        { name: "portfolio_erasure_trigger", login: false },
        { name: "portfolio_migration", login: true },
        { name: "portfolio_worker", login: true },
      ].map(({ name, login }) => ({
        rolname: name,
        rolcanlogin: login,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
      }))
    )

    const membership = await database.adminPool.query<{
      inherit_option: boolean
      set_option: boolean
      admin_option: boolean
    }>(
      `select m.inherit_option, m.set_option, m.admin_option
         from pg_catalog.pg_auth_members m
         join pg_catalog.pg_roles granted on granted.oid = m.roleid
         join pg_catalog.pg_roles member on member.oid = m.member
        where granted.rolname = $1 and member.rolname = $2`,
      [ROLES.trigger, ROLES.migration]
    )
    expect(membership.rows).toEqual([
      { inherit_option: false, set_option: true, admin_option: false },
    ])
  })

  it("adopts existing managed objects for the migration role", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName()
    const admin = new pg.Client({ connectionString: adminUrl })
    admin.on("error", () => undefined)
    await admin.connect()
    try {
      await admin.query(`create database "${name}"`)
      const legacy = new URL(adminUrl)
      legacy.pathname = `/${name}`
      const legacyAdmin = new pg.Client({ connectionString: legacy.toString() })
      legacyAdmin.on("error", () => undefined)
      await legacyAdmin.connect()
      try {
        await legacyAdmin.query(`
          create schema app;
          create table app.legacy (id integer);
          create sequence app.legacy_seq;
          create function app.legacy_fn() returns integer language sql as 'select 1';
          create type app.legacy_state as enum ('old');
        `)
      } finally {
        await legacyAdmin.end()
      }
      await provisionDatabaseRoles(legacy.toString(), testRolePasswords(adminUrl))
      const ownerClient = new pg.Client({ connectionString: legacy.toString() })
      ownerClient.on("error", () => undefined)
      await ownerClient.connect()
      try {
        const owners = await ownerClient.query<{ owner: string }>(`
          select pg_get_userbyid(n.nspowner) as owner from pg_namespace n where n.nspname = 'app'
          union all
          select pg_get_userbyid(c.relowner) from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'app'
          union all
          select pg_get_userbyid(p.proowner) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'app'
          union all
          select pg_get_userbyid(t.typowner) from pg_type t join pg_namespace n on n.oid = t.typnamespace
            where n.nspname = 'app' and t.typtype = 'e'
        `)
        expect(owners.rows.length).toBeGreaterThanOrEqual(4)
        expect(new Set(owners.rows.map((row) => row.owner))).toEqual(
          new Set(["portfolio_migration"])
        )
      } finally {
        await ownerClient.end()
      }
    } finally {
      await admin.query(`drop database if exists "${name}" with (force)`)
      await admin.end()
    }
  })

  it("covers every managed object with the reviewed matrix", async () => {
    const tables = await catalogHelpers.tables()
    const names = tables.map(({ schema, table }) => `${schema}.${table}`)
    const fixed = [
      ...Object.keys(APP_TABLES).map((table) => `app.${table}`),
      ...["account", "session", "user", "verification"].map((table) => `auth.${table}`),
      "drizzle.__drizzle_migrations",
      ...PUBLIC_TABLE_SCHEMA.map((table) => `pgboss.${table}`),
    ]
    for (const name of names) {
      if (fixed.includes(name)) continue
      expect(name, `unreviewed managed table ${name}`).toMatch(/^pgboss\.queue_stats_\d{8}$/)
    }
    expect(names.filter((name) => /^pgboss\.queue_stats_\d{8}$/.test(name)).length).toBeGreaterThan(
      0
    )

    const sequences = await database.pool.query<{ name: string }>(
      `select n.nspname || '.' || c.relname as name
         from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'S' and n.nspname = any($1) order by 1`,
      [MANAGES_SCHEMAS]
    )
    expect(sequences.rows.map((row) => row.name)).toEqual([
      "app.erasure_registry_sequence",
      "drizzle.__drizzle_migrations_id_seq",
    ])

    const functions = await database.pool.query<{ signature: string }>(
      `select n.nspname || '.' || p.proname || '(' ||
              replace(pg_catalog.oidvectortypes(p.proargtypes), ' ', '') || ')' as signature
         from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = any($1) order by 1`,
      [MANAGES_SCHEMAS]
    )
    expect(functions.rows.map((row) => row.signature)).toEqual(
      [
        "app.register_erasure()",
        "pgboss.create_queue(text,jsonb)",
        "pgboss.create_queue_unchecked(text,jsonb)",
        "pgboss.delete_queue(text)",
        "pgboss.job_now()",
        "pgboss.job_table_format(text,text)",
        "pgboss.job_table_run(text,text,text)",
        "pgboss.job_table_run_async(text,integer,text,text,text)",
      ].sort()
    )
    const owners = await database.pool.query<{ object: string; owner: string }>(
      `select 'schema ' || n.nspname as object, pg_catalog.pg_get_userbyid(n.nspowner) as owner
         from pg_catalog.pg_namespace n where n.nspname = any($1)
       union all
       select 'relation ' || n.nspname || '.' || c.relname, pg_catalog.pg_get_userbyid(c.relowner)
         from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = any($1) and c.relkind in ('r', 'p', 'v', 'm', 'S')
       union all
       select 'function ' || n.nspname || '.' || p.proname, pg_catalog.pg_get_userbyid(p.proowner)
         from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = any($1)
       order by 1`,
      [MANAGES_SCHEMAS]
    )
    for (const { object, owner } of owners.rows) {
      const expectedOwner =
        object === "function app.register_erasure" ? ROLES.trigger : ROLES.migration
      expect(owner, `${object} owner`).toBe(expectedOwner)
    }
  })

  it("matches exact table and column grants for every application role and every table", async () => {
    const tables = await catalogHelpers.tables()
    for (const role of Object.keys(EXPECTED) as ManagedRole[]) {
      for (const { schema, table } of tables) {
        const qualified = `${schema}.${table}`
        const expected: ExpectedAccess =
          schema === "pgboss" && role === ROLES.backup
            ? { table: { SELECT: true } }
            : schema === "pgboss" && /^queue_stats_\d{8}$/.test(table)
              ? {}
              : (EXPECTED[role][qualified] ?? {})
        const columns = (await catalogHelpers.columns(schema, table)).map((column) => column.column)
        for (const privilege of ALL_TABLE_PRIVILEGES) {
          const expectedTable = expected.table?.[privilege] ?? false
          expect(
            await catalogHelpers.tableLevel(role, qualified, privilege),
            `${role} ${qualified} table ${privilege}`
          ).toBe(expectedTable)
        }
        for (const privilege of COLUMN_PRIVILEGES) {
          const expectedTable = expected.table?.[privilege] ?? false
          const allowed = expected.columns?.[privilege]
          for (const column of columns) {
            const expectedColumn = expectedTable || (allowed?.includes(column) ?? false)
            expect(
              await catalogHelpers.columnLevel(role, qualified, column, privilege),
              `${role} ${qualified}.${column} ${privilege}`
            ).toBe(expectedColumn)
          }
        }
      }
    }
  })

  it("matches exact schema, sequence, function and database grants", async () => {
    for (const role of Object.keys(EXPECTED) as ManagedRole[]) {
      const schemas = SCHEMA_EXPECTED[role]
      for (const schema of [...MANAGES_SCHEMAS, "public"]) {
        expect(await catalogHelpers.schema(role, schema, "USAGE"), `${role} ${schema} USAGE`).toBe(
          schemas.usage.includes(schema)
        )
        expect(
          await catalogHelpers.schema(role, schema, "CREATE"),
          `${role} ${schema} CREATE`
        ).toBe(schemas.create.includes(schema))
      }
      for (const sequence of [
        "app.erasure_registry_sequence",
        "drizzle.__drizzle_migrations_id_seq",
      ]) {
        const expected =
          role === ROLES.backup
            ? ["SELECT"]
            : role === ROLES.trigger && sequence === "app.erasure_registry_sequence"
              ? ["USAGE"]
              : []
        for (const privilege of ["USAGE", "SELECT", "UPDATE"] as const) {
          expect(
            await catalogHelpers.sequence(role, sequence, privilege),
            `${role} ${sequence} ${privilege}`
          ).toBe(expected.includes(privilege))
        }
      }
      const functionNames = [
        "app.register_erasure",
        "pgboss.create_queue",
        "pgboss.create_queue_unchecked",
        "pgboss.delete_queue",
        "pgboss.job_now",
        "pgboss.job_table_format",
        "pgboss.job_table_run",
        "pgboss.job_table_run_async",
      ]
      for (const functionName of functionNames) {
        expect(
          await catalogHelpers.function(role, functionName),
          `${role} function ${functionName}`
        ).toBe(FUNCTION_EXPECTED[role].includes(functionName))
      }
      expect(await catalogHelpers.database(role, "CONNECT"), `${role} CONNECT`).toBe(
        role !== ROLES.trigger
      )
      expect(await catalogHelpers.database(role, "CREATE"), `${role} CREATE`).toBe(false)
      expect(await catalogHelpers.database(role, "TEMPORARY"), `${role} TEMPORARY`).toBe(false)
    }
  })

  it("leaves PUBLIC without privileges and denies unreviewed new objects by default", async () => {
    expect(await catalogHelpers.objectsWithPublicAcl()).toEqual([])
    const adminUrl = inject("adminDatabaseUrl")
    const publicAcl = await database.adminPool.query<{ count: number }>(
      `select count(*)::int as count
         from pg_catalog.pg_database d,
              lateral aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
        where d.datname = $1 and grantee = 0`,
      [new URL(adminUrl).pathname.slice(1)]
    )
    expect(publicAcl.rows).toEqual([{ count: 0 }])

    const migration = new pg.Pool({ connectionString: database.url, max: 1 })
    migration.on("error", () => undefined)
    try {
      await migration.query("create table app.unreviewed_probe (id integer)")
      await migration.query(
        "create function app.unreviewed_probe_fn() returns integer language sql as 'select 1'"
      )
      for (const role of Object.values(ROLES)) {
        expect(await catalogHelpers.tableLevel(role, "app.unreviewed_probe", "SELECT")).toBe(
          role === ROLES.migration
        )
        expect(await catalogHelpers.tableLevel(role, "app.unreviewed_probe", "INSERT")).toBe(
          role === ROLES.migration
        )
        expect(await catalogHelpers.function(role, "app.unreviewed_probe_fn")).toBe(
          role === ROLES.migration
        )
      }
      expect(await catalogHelpers.objectsWithPublicAcl()).toEqual([])
    } finally {
      await migration
        .query(
          "drop table if exists app.unreviewed_probe; drop function if exists app.unreviewed_probe_fn()"
        )
        .catch(() => undefined)
      await migration.end().catch(() => undefined)
    }
  })

  it("denies direct registry and sequence access while the trigger registers erasures from API and worker", async () => {
    for (const role of [api, worker]) {
      await expect(role.query("select * from app.erasure_registry")).rejects.toMatchObject({
        code: "42501",
      })
      await expect(
        role.query(
          `insert into app.erasure_registry
             (organization_id, operation_id, message_id, state, state_version, reason, occurred_at, sequence)
           values ($1, $2, $3, 'pending', 1, null, now(), nextval('app.erasure_registry_sequence'))`,
          [organizationId, uuidv7(), uuidv7()]
        )
      ).rejects.toMatchObject({ code: "42501" })
      await expect(
        role.query("select nextval('app.erasure_registry_sequence')")
      ).rejects.toMatchObject({
        code: "42501",
      })
    }

    const operationId = uuidv7()
    await api.query(
      `insert into app.operation
         (organization_id, id, actor_key, action, resource_type, resource_id,
          idempotency_key, request_hash, status, created_at)
       values ($1, $2, 'user:example-owner', 'contact-message.erase', 'contact-message', $3,
               $4, 'hash', 'pending', now())`,
      [organizationId, operationId, uuidv7(), uuidv7()]
    )
    await expect(
      worker.query(
        `update app.operation set status = 'succeeded', result = '{"outcome":"erased"}'::jsonb,
                completed_at = now() where organization_id = $1 and id = $2`,
        [organizationId, operationId]
      )
    ).resolves.toMatchObject({ rowCount: 1 })

    const entries = await database.pool.query<{ state: string; sequence: string }>(
      "select state, sequence::text from app.erasure_registry where operation_id = $1",
      [operationId]
    )
    expect(entries.rows).toEqual([{ state: "done", sequence: expect.any(String) }])
  })

  it("allows the worker only to pass through the pre-created internal pg-boss queue", async () => {
    await expect(
      worker.query("select pgboss.create_queue('forbidden_queue', '{}'::jsonb)")
    ).rejects.toMatchObject({
      code: "42501",
    })
    await expect(
      worker.query("insert into pgboss.queue (name, policy) values ('forbidden_queue', 'standard')")
    ).rejects.toMatchObject({ code: "42501" })
    await expect(
      api.query("select pgboss.create_queue('forbidden_queue', '{}'::jsonb)")
    ).rejects.toMatchObject({
      code: "42501",
    })
    await expect(
      worker.query("select pgboss.create_queue('__pgboss__send-it', '{}'::jsonb)")
    ).resolves.toBeDefined()
    const queues = await database.pool.query<{ name: string }>(
      "select name from pgboss.queue where name = 'forbidden_queue'"
    )
    expect(queues.rows).toEqual([])
  })

  it("gives backup read-only access to backup and erasure-export tables but not the rate limit", async () => {
    await expect(backup.query("select count(*) from app.erasure_registry")).resolves.toBeDefined()
    await expect(backup.query("select count(*) from app.operation")).resolves.toBeDefined()
    await expect(backup.query("select count(*) from pgboss.queue")).resolves.toBeDefined()
    await expect(backup.query("select count(*) from auth.user")).resolves.toBeDefined()
    await expect(backup.query("select * from app.contact_rate_limit")).rejects.toMatchObject({
      code: "42501",
    })
    await expect(
      backup.query("insert into app.organization (id, name) values ($1, 'Forbidden')", [uuidv7()])
    ).rejects.toMatchObject({ code: "42501" })
    await expect(
      backup.query("select nextval('app.erasure_registry_sequence')")
    ).rejects.toMatchObject({
      code: "42501",
    })
  })
})

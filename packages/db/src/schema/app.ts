import { sql } from "drizzle-orm"
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core"

export const app = pgSchema("app")

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })

export const organization = app.table("organization", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
})

export const accessGrant = app.table(
  "access_grant",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id),
    id: uuid("id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role").notNull(),
    locales: text("locales").array(),
    grantedBy: text("granted_by"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at"),
    revokedAt: timestamptz("revoked_at"),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.id] }),
    index("access_grant_user_idx").on(table.organizationId, table.userId),
    check("access_grant_role_check", sql`${table.role} in ('owner', 'admin')`),
  ]
)

export const contactMessage = app.table(
  "contact_message",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id),
    id: uuid("id").notNull(),
    locale: text("locale").notNull(),
    name: text("name"),
    email: text("email"),
    message: text("message"),
    receivedAt: timestamptz("received_at").notNull(),
    erasedAt: timestamptz("erased_at"),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.id] }),
    index("contact_message_listing_idx").on(table.organizationId, table.receivedAt, table.id),
    check("contact_message_locale_check", sql`${table.locale} in ('en', 'pt-BR')`),
    check(
      "contact_message_erasure_check",
      sql`(${table.erasedAt} is null and ${table.name} is not null and ${table.email} is not null and ${table.message} is not null)
        or (${table.erasedAt} is not null and ${table.name} is null and ${table.email} is null and ${table.message} is null)`
    ),
  ]
)

export const contactNotification = app.table(
  "contact_notification",
  {
    organizationId: uuid("organization_id").notNull(),
    messageId: uuid("message_id").notNull(),
    notifiedAt: timestamptz("notified_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.messageId] }),
    foreignKey({
      columns: [table.organizationId, table.messageId],
      foreignColumns: [contactMessage.organizationId, contactMessage.id],
    }),
  ]
)

export const operation = app.table(
  "operation",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id),
    id: uuid("id").notNull(),
    actorKey: text("actor_key").notNull(),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: uuid("resource_id"),
    idempotencyKey: uuid("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    status: text("status").notNull(),
    response: jsonb("response"),
    result: jsonb("result"),
    createdAt: timestamptz("created_at").notNull(),
    completedAt: timestamptz("completed_at"),
    // The queue gave up on the operation, which stays pending until a person decides (Spec 004, 8.1).
    exhaustedAt: timestamptz("exhausted_at"),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.id] }),
    unique("operation_idempotency_key").on(
      table.organizationId,
      table.actorKey,
      table.action,
      table.idempotencyKey
    ),
    index("operation_resource_idx").on(table.organizationId, table.resourceType, table.resourceId),
    index("operation_created_idx").on(table.action, table.createdAt),
    check(
      "operation_status_check",
      sql`${table.status} in ('pending', 'succeeded', 'denied', 'failed')`
    ),
  ]
)

export const domainEvent = app.table(
  "domain_event",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id),
    id: uuid("id").notNull(),
    type: text("type").notNull(),
    version: integer("version").notNull(),
    occurredAt: timestamptz("occurred_at").notNull(),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    subjectType: text("subject_type").notNull(),
    subjectId: uuid("subject_id").notNull(),
    operationId: uuid("operation_id"),
    traceparent: text("traceparent"),
    payload: jsonb("payload").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.id] }),
    index("domain_event_subject_idx").on(table.organizationId, table.subjectType, table.subjectId),
  ]
)

export const auditEntry = app.table(
  "audit_entry",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id),
    id: uuid("id").notNull(),
    actorKey: text("actor_key").notNull(),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: uuid("resource_id"),
    decision: text("decision").notNull(),
    reason: text("reason"),
    operationId: uuid("operation_id"),
    traceId: text("trace_id"),
    occurredAt: timestamptz("occurred_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.id] }),
    // An operation is audited at most once per decision, so a redelivered job adds no entry.
    uniqueIndex("audit_entry_operation_idx")
      .on(table.organizationId, table.operationId, table.action, table.decision)
      .where(sql`${table.operationId} is not null`),
    check("audit_entry_decision_check", sql`${table.decision} in ('allowed', 'denied')`),
  ]
)

export const erasureRegistrySequence = app.sequence("erasure_registry_sequence")

// One row per erasure operation, without personal data; backups and restorations read it (Spec 004,
// 8.1). Triggers of app.operation write it, and Drizzle knows nothing about them: their SQL is in
// migration 0002. The operation has no foreign key because a restoration may register an erasure
// whose operation was lost.
export const erasureRegistry = app.table(
  "erasure_registry",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organization.id),
    operationId: uuid("operation_id").notNull(),
    messageId: uuid("message_id").notNull(),
    state: text("state").notNull(),
    stateVersion: integer("state_version").notNull(),
    reason: text("reason"),
    occurredAt: timestamptz("occurred_at").notNull(),
    sequence: bigint("sequence", { mode: "bigint" }).notNull().unique(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.operationId] }),
    check(
      "erasure_registry_state_check",
      sql`case ${table.state}
        when 'pending' then ${table.stateVersion} = 1 and ${table.reason} is null
        when 'done' then ${table.stateVersion} = 2 and ${table.reason} is null
        when 'denied' then ${table.stateVersion} = 2 and coalesce(${table.reason} in ('denied', 'failed'), false)
        else false end`
    ),
  ]
)

// Shared by every API instance (Spec 004, D-032). UNLOGGED is not expressible in Drizzle: the
// generated migration is edited by hand, and db:check refuses the table when it is logged.
export const contactRateLimit = app.table(
  "contact_rate_limit",
  {
    clientKey: text("client_key").primaryKey(),
    hits: integer("hits").notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
  },
  (table) => [
    // Only the HMAC-SHA-256 of the client address fits, never the address itself.
    check("contact_rate_limit_key_check", sql`${table.clientKey} ~ '^[0-9a-f]{64}$'`),
  ]
)

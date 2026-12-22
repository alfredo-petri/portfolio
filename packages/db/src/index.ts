// Apps use these re-exports so that every package shares one drizzle-orm instance and its types.
export { sql } from "drizzle-orm"
export { drizzle as createDatabase } from "drizzle-orm/node-postgres"
export * as schema from "./schema/app.ts"
export * as authSchema from "./schema/auth.ts"
export { runMigrations, MIGRATIONS_FOLDER } from "./migrate.ts"
export { closePool, listenPoolErrors } from "./pool.ts"
export { isDatabaseReady } from "./readiness.ts"
export { PGBOSS_SCHEMA, QUEUES, QUEUE_DEFINITIONS, SCHEDULES, type QueueName } from "./queues.ts"
export {
  createContactMessageRepository,
  createContactErasurePorts,
  createContactErasureUnitOfWork,
  createContactNotificationLog,
  createContactReadUnitOfWork,
  createOperationReader,
  createContactUnitOfWork,
  createOperationStore,
  type Database,
  type Transaction,
  type UnitOfWorkOptions,
} from "./adapters/unit-of-work.ts"
export {
  createAuditLog,
  createGrantReader,
  insertGrant,
  revokeGrant,
  type NewGrant,
} from "./adapters/access.ts"
export { bootstrapOwner, type BootstrapOwnerInput, type BootstrapOwnerResult } from "./bootstrap.ts"

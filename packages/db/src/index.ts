// Apps use these re-exports so that every package shares one drizzle-orm instance and its types.
export { sql } from "drizzle-orm"
export { createDatabase } from "./database.ts"
export * as schema from "./schema/app.ts"
export * as authSchema from "./schema/auth.ts"
export { runMigrations, MIGRATIONS_FOLDER } from "./migrate.ts"
export { closePool, listenPoolErrors } from "./pool.ts"
export { describeCliError, safeErrorCode } from "./safe-error.ts"
export {
  DATABASE_ROLE_NAMES,
  LOGIN_ROLES,
  ROLE_PASSWORD_ENV,
  configureDatabaseAccess,
  provisionDatabaseRoles,
  readRolePasswords,
  type DatabaseRole,
  type LoginRole,
  type RolePasswords,
} from "./roles.ts"
export { isDatabaseReady } from "./readiness.ts"
export {
  PGBOSS_SCHEMA,
  PGBOSS_SEND_IT_QUEUE,
  QUEUES,
  QUEUE_DEFINITIONS,
  SCHEDULES,
  type QueueName,
} from "./queues.ts"
export { readReadyQueueDelays, type QueueDelay } from "./queue-delays.ts"
export {
  createContactMessageRepository,
  createContactErasurePorts,
  createContactErasureRecoveryUnitOfWork,
  createContactErasureUnitOfWork,
  createContactNotificationLog,
  createContactReadUnitOfWork,
  createOperationReader,
  createContactUnitOfWork,
  createOperationStore,
  type Database,
  type Transaction,
} from "./adapters/unit-of-work.ts"
export {
  createAuditLog,
  createGrantReader,
  insertGrant,
  revokeGrant,
  type NewGrant,
} from "./adapters/access.ts"
export {
  createRateLimitStore,
  type RateLimitHit,
  type RateLimitStore,
} from "./adapters/rate-limit.ts"
export {
  ActiveOwnerError,
  bootstrapOwner,
  type BootstrapOwnerInput,
  type BootstrapOwnerResult,
} from "./bootstrap.ts"
export {
  REVOKE_GRANT_ACTION,
  revokeAccessGrant,
  type RevokeAccessGrantInput,
  type RevokeAccessGrantResult,
} from "./revoke-grant.ts"

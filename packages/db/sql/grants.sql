-- Exact PostgreSQL privileges for the Portfolio database (Spec 004, 6.1, 6.4 and T02).
-- Applied by the migration role after Drizzle and pg-boss have created every object. Repeating it
-- is safe: every managed object first loses all grants to PUBLIC and application roles, and the
-- matrix below then grants only what each role uses. Default privileges deny PUBLIC on future
-- objects, and the integration matrix fails when a new object has no approved entry.

-- A database restored without owners leaves the erasure trigger with the migration role, and its
-- migration 0003/0004 does not run again. CREATE is only needed to receive the functions; the
-- revocations below take it back in this same transaction. Both SECURITY DEFINER functions must
-- change owner before the SET ROLE block below, or its REVOKE/GRANT would have no effect.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = to_regprocedure('app.register_erasure()')
       AND pg_catalog.pg_get_userbyid(p.proowner) = 'portfolio_migration'
  ) THEN
    GRANT USAGE, CREATE ON SCHEMA app TO portfolio_erasure_trigger;
    ALTER FUNCTION app.register_erasure() OWNER TO portfolio_erasure_trigger;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = to_regprocedure('app.erasure_registry_state(uuid,uuid)')
       AND pg_catalog.pg_get_userbyid(p.proowner) = 'portfolio_migration'
  ) THEN
    GRANT USAGE, CREATE ON SCHEMA app TO portfolio_erasure_trigger;
    ALTER FUNCTION app.erasure_registry_state(uuid, uuid) OWNER TO portfolio_erasure_trigger;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA app, auth, pgboss, drizzle FROM PUBLIC;
REVOKE ALL ON SCHEMA app, auth, pgboss, drizzle FROM
  portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;

GRANT USAGE ON SCHEMA app TO portfolio_erasure_trigger;
GRANT USAGE ON SCHEMA app, auth, pgboss, drizzle TO portfolio_api;
GRANT USAGE ON SCHEMA app, pgboss, drizzle TO portfolio_worker;
GRANT USAGE ON SCHEMA app, auth, pgboss, drizzle TO portfolio_backup;

ALTER DEFAULT PRIVILEGES FOR ROLE portfolio_migration REVOKE ALL ON TABLES FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
ALTER DEFAULT PRIVILEGES FOR ROLE portfolio_migration REVOKE ALL ON SEQUENCES FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
ALTER DEFAULT PRIVILEGES FOR ROLE portfolio_migration REVOKE ALL ON FUNCTIONS FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;

REVOKE ALL ON ALL TABLES IN SCHEMA app, auth, pgboss, drizzle FROM
  PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA app, auth, pgboss, drizzle FROM
  PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
-- Functions created before default privileges existed (or by a different owner) must lose the
-- implicit PUBLIC EXECUTE too; the grants below restore only the reviewed entry points. The
-- trigger-owned SECURITY DEFINER function is excluded here and handled with SET ROLE at the end
-- (the migration role cannot revoke ACLs on an object owned by another role without switching).
DO $$
DECLARE
  item record;
BEGIN
  FOR item IN
    SELECT p.oid::regprocedure::text AS signature
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = ANY (ARRAY['app', 'auth', 'pgboss', 'drizzle'])
       AND pg_catalog.pg_get_userbyid(p.proowner) <> 'portfolio_erasure_trigger'
     ORDER BY p.oid::regprocedure::text
  LOOP
    EXECUTE format(
      'REVOKE ALL ON FUNCTION %s FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger',
      item.signature
    );
  END LOOP;
END
$$;

-- The API stores and lists messages, writes operations, events, audits, rate-limit counters and queue
-- jobs, and only reads grants (locking them for authorization) and the readiness metadata. The worker
-- notifies and erases: it never reads what the sender wrote, nor the stored responses and hashes.
-- Drizzle names every column in an INSERT, so the API needs INSERT also on those it leaves empty.
GRANT SELECT (
  organization_id, id, user_id, role, locales, granted_by, created_at, expires_at, revoked_at
) ON app.access_grant TO portfolio_api, portfolio_worker;
-- SELECT ... FOR SHARE needs UPDATE on at least one column; created_at is never changed by a grant
-- read and makes no grant on app.organization necessary.
GRANT UPDATE (created_at) ON app.access_grant TO portfolio_api, portfolio_worker;

GRANT INSERT (
  organization_id, id, actor_key, action, resource_type, resource_id, decision, reason,
  operation_id, trace_id, occurred_at
) ON app.audit_entry TO portfolio_api, portfolio_worker;

GRANT SELECT (
  organization_id, id, locale, name, email, message, received_at, erased_at
) ON app.contact_message TO portfolio_api;
GRANT INSERT (
  organization_id, id, locale, name, email, message, received_at, erased_at
) ON app.contact_message TO portfolio_api;
GRANT SELECT (organization_id, id, locale, erased_at),
  UPDATE (name, email, message, erased_at) ON app.contact_message TO portfolio_worker;

GRANT SELECT (organization_id, message_id), INSERT (organization_id, message_id, notified_at)
  ON app.contact_notification TO portfolio_worker;

GRANT SELECT (client_key, hits, expires_at), INSERT (client_key, hits, expires_at),
  UPDATE (hits, expires_at), DELETE ON app.contact_rate_limit TO portfolio_api;

GRANT INSERT (
  organization_id, id, type, version, occurred_at, actor_type, actor_id, subject_type,
  subject_id, operation_id, traceparent, payload
) ON app.domain_event TO portfolio_api, portfolio_worker;

GRANT SELECT (
  organization_id, id, actor_key, action, resource_id, idempotency_key, request_hash, status,
  response, result, completed_at
) ON app.operation TO portfolio_api;
GRANT SELECT (
  organization_id, id, actor_key, action, resource_id, status, result, created_at, completed_at,
  exhausted_at
) ON app.operation TO portfolio_worker;
GRANT INSERT (
  organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
  request_hash, status, response, result, created_at, completed_at, exhausted_at
) ON app.operation TO portfolio_api;
GRANT UPDATE (status, result, completed_at) ON app.operation TO portfolio_api;
GRANT UPDATE (status, result, completed_at, exhausted_at), DELETE ON app.operation TO portfolio_worker;

GRANT SELECT, INSERT, UPDATE ON auth.user TO portfolio_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.session TO portfolio_api;
GRANT SELECT, INSERT, UPDATE ON auth.account TO portfolio_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.verification TO portfolio_api;

GRANT SELECT (hash, id) ON drizzle.__drizzle_migrations TO portfolio_api, portfolio_worker;

-- The SECURITY DEFINER erasure trigger owner only reads the columns it needs from the operation and
-- writes the registry with the table sequence. API and worker never touch either object directly.
GRANT SELECT (
  organization_id, id, resource_id, status, completed_at, created_at
) ON app.operation TO portfolio_erasure_trigger;
GRANT SELECT ON app.erasure_registry TO portfolio_erasure_trigger;
GRANT INSERT (
  organization_id, operation_id, message_id, state, state_version, reason, occurred_at, sequence
) ON app.erasure_registry TO portfolio_erasure_trigger;
GRANT UPDATE (state, state_version, reason, occurred_at, sequence)
  ON app.erasure_registry TO portfolio_erasure_trigger;
GRANT USAGE ON SEQUENCE app.erasure_registry_sequence TO portfolio_erasure_trigger;

-- Backup runs the pg_dump of Spec 004, 8.1, and the erasure export. pg_dump locks every table it
-- describes, and only a privilege on the whole table allows LOCK TABLE. The data of the rate limit
-- never enters a dump, but its definition does: MAINTAIN allows the lock without reading or writing
-- the client keys. It also allows VACUUM, REINDEX and stronger locks on that one table, which is the
-- recorded exception to a read-only role.
GRANT SELECT ON
  app.organization, app.access_grant, app.audit_entry, app.contact_message, app.contact_notification,
  app.domain_event, app.erasure_registry, app.operation,
  auth.user, auth.session, auth.account, auth.verification,
  drizzle.__drizzle_migrations
  TO portfolio_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA pgboss TO portfolio_backup;
GRANT SELECT ON SEQUENCE app.erasure_registry_sequence, drizzle.__drizzle_migrations_id_seq TO portfolio_backup;
GRANT MAINTAIN ON app.contact_rate_limit TO portfolio_backup;

-- API and worker queue reads and writes. Only the worker runs pg-boss maintenance, schedules and
-- fetches; the API only caches queue metadata and sends jobs.
GRANT SELECT ON pgboss.queue TO portfolio_api;
GRANT SELECT (version) ON pgboss.version TO portfolio_api;
GRANT INSERT (
  id, name, priority, data, start_after, created_on, singleton_key, singleton_on, group_id,
  group_tier, expire_seconds, deletion_seconds, keep_until, retry_limit, retry_delay,
  retry_backoff, retry_delay_max, policy, dead_letter, heartbeat_seconds, blocked, blocking,
  pending_dependencies, trace_context
) ON pgboss.job_common TO portfolio_api;
GRANT SELECT (id) ON pgboss.job_common TO portfolio_api;

GRANT SELECT ON pgboss.queue, pgboss.version, pgboss.schedule, pgboss.job,
  pgboss.instance, pgboss.job_dependency TO portfolio_worker;
GRANT INSERT ON pgboss.job TO portfolio_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON pgboss.job_common TO portfolio_worker;
GRANT UPDATE (
  monitor_claim_on, monitor_on, maintain_on, deferred_count, blocked_count, queued_count,
  ready_count, active_count, failed_count, singletons_active, retained_count, retained_on,
  total_count, created_delta, completed_delta, failed_delta, delta_seconds, delta_on, wait_bins,
  run_bins, ready_oldest_seconds, ready_history
) ON pgboss.queue TO portfolio_worker;
GRANT UPDATE (cron_on, flow_on, monitor_backoff_on) ON pgboss.version TO portfolio_worker;
GRANT UPDATE (sent_on, last_job_id, kind) ON pgboss.schedule TO portfolio_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON pgboss.instance TO portfolio_worker;
GRANT SELECT, DELETE ON pgboss.job_dependency TO portfolio_worker;

-- pg-boss creates its internal compatibility queue on every start of a scheduling worker. This
-- wrapper keeps create_queue for the migration role and lets the worker only pass through when that
-- single queue already exists: the worker can never create a queue.
--
-- An upgrade of pg-boss may define create_queue again, over the wrapper. Whatever is there and is not
-- the wrapper is the function of the installed version, and takes the place of the one kept before.
DO $$
DECLARE
  body text;
BEGIN
  SELECT p.prosrc INTO body FROM pg_catalog.pg_proc p
    WHERE p.oid = to_regprocedure('pgboss.create_queue(text, jsonb)');
  IF body IS NULL THEN
    RAISE EXCEPTION 'pg-boss no longer has create_queue(text, jsonb): review its wrapper';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'pgboss'
       AND p.proname = 'create_queue'
       AND p.oid <> to_regprocedure('pgboss.create_queue(text, jsonb)')
  ) THEN
    RAISE EXCEPTION 'pg-boss has a new create_queue overload: review its wrapper';
  END IF;
  IF position('pgboss.create_queue_unchecked' IN body) = 0 THEN
    DROP FUNCTION IF EXISTS pgboss.create_queue_unchecked(text, jsonb);
    ALTER FUNCTION pgboss.create_queue(text, jsonb) RENAME TO create_queue_unchecked;
  END IF;
END
$$;
CREATE OR REPLACE FUNCTION pgboss.create_queue(queue_name text, options jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  allowed boolean;
BEGIN
  SELECT pg_catalog.pg_has_role(session_user, 'portfolio_migration', 'USAGE')
      OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles
        WHERE rolname = session_user AND rolsuper
      )
    INTO allowed;
  IF NOT allowed THEN
    IF queue_name = '__pgboss__send-it'
      AND EXISTS (SELECT 1 FROM pgboss.queue WHERE name = queue_name) THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'queue creation is reserved for the migration role' USING ERRCODE = '42501';
  END IF;
  PERFORM pgboss.create_queue_unchecked(queue_name, options);
END
$$;
ALTER FUNCTION pgboss.create_queue(text, jsonb) OWNER TO portfolio_migration;
REVOKE ALL ON FUNCTION pgboss.create_queue(text, jsonb) FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
REVOKE ALL ON FUNCTION pgboss.create_queue_unchecked(text, jsonb) FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
REVOKE ALL ON FUNCTION pgboss.delete_queue(text) FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
REVOKE ALL ON FUNCTION pgboss.job_now() FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
REVOKE ALL ON FUNCTION pgboss.job_table_format(text, text) FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
REVOKE ALL ON FUNCTION pgboss.job_table_run(text, text, text) FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
REVOKE ALL ON FUNCTION pgboss.job_table_run_async(text, integer, text, text, text) FROM PUBLIC, portfolio_api, portfolio_worker, portfolio_backup, portfolio_erasure_trigger;
GRANT EXECUTE ON FUNCTION pgboss.create_queue(text, jsonb) TO portfolio_worker;
GRANT EXECUTE ON FUNCTION pgboss.job_now() TO portfolio_api, portfolio_worker;

-- PostgreSQL checks EXECUTE on a trigger function when the trigger is created, not when it fires, so
-- nobody else needs it.
SET ROLE portfolio_erasure_trigger;
REVOKE ALL ON FUNCTION app.register_erasure() FROM
  PUBLIC, portfolio_migration, portfolio_api, portfolio_worker, portfolio_backup;
REVOKE ALL ON FUNCTION app.erasure_registry_state(uuid, uuid) FROM
  PUBLIC, portfolio_migration, portfolio_api, portfolio_worker, portfolio_backup;
GRANT EXECUTE ON FUNCTION app.erasure_registry_state(uuid, uuid) TO portfolio_worker, portfolio_migration;
RESET ROLE;

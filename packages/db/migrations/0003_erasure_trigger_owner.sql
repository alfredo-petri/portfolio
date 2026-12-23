-- The erasure registry trigger runs with its own NOLOGIN owner, so API and worker write operations
-- without direct privileges on app.erasure_registry or its sequence (Spec 004, 6.4).
CREATE OR REPLACE FUNCTION "app"."register_erasure"() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  -- Held until the commit, so the sequence follows the order of the commits. It must stay the last
  -- lock of the transaction (aicontext/seguranca.md): the trigger is deferred to the commit.
  PERFORM pg_advisory_xact_lock(7303004);
  INSERT INTO app.erasure_registry AS registered
    (organization_id, operation_id, message_id, state, state_version, reason, occurred_at, sequence)
  SELECT o.organization_id, o.id, o.resource_id,
      CASE o.status WHEN 'pending' THEN 'pending' WHEN 'succeeded' THEN 'done' ELSE 'denied' END,
      CASE o.status WHEN 'pending' THEN 1 ELSE 2 END,
      CASE WHEN o.status IN ('denied', 'failed') THEN o.status END,
      coalesce(o.completed_at, o.created_at),
      nextval('app.erasure_registry_sequence')
    FROM app.operation o
    WHERE o.organization_id = NEW.organization_id AND o.id = NEW.id
  ON CONFLICT (organization_id, operation_id) DO UPDATE SET
      state = excluded.state, state_version = excluded.state_version, reason = excluded.reason,
      occurred_at = excluded.occurred_at, sequence = excluded.sequence
    WHERE registered.state_version < excluded.state_version;
  RETURN NULL;
END $$;--> statement-breakpoint
-- The trigger owner must be able to own (and future migrations to replace) the function in app.
GRANT USAGE, CREATE ON SCHEMA "app" TO "portfolio_erasure_trigger";--> statement-breakpoint
GRANT SELECT ("organization_id", "id", "resource_id", "status", "completed_at", "created_at") ON "app"."operation" TO "portfolio_erasure_trigger";--> statement-breakpoint
GRANT SELECT ON "app"."erasure_registry" TO "portfolio_erasure_trigger";--> statement-breakpoint
GRANT INSERT ("organization_id", "operation_id", "message_id", "state", "state_version", "reason", "occurred_at", "sequence") ON "app"."erasure_registry" TO "portfolio_erasure_trigger";--> statement-breakpoint
GRANT UPDATE ("state", "state_version", "reason", "occurred_at", "sequence") ON "app"."erasure_registry" TO "portfolio_erasure_trigger";--> statement-breakpoint
GRANT USAGE ON SEQUENCE "app"."erasure_registry_sequence" TO "portfolio_erasure_trigger";--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."register_erasure"() FROM PUBLIC;--> statement-breakpoint
ALTER FUNCTION "app"."register_erasure"() OWNER TO "portfolio_erasure_trigger";--> statement-breakpoint
SET ROLE "portfolio_erasure_trigger";--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."register_erasure"() FROM PUBLIC;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA "app" FROM "portfolio_erasure_trigger";

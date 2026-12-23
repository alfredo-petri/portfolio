-- A stuck transaction must not hold the submissions that would queue behind this migration: it gives
-- up without effect and can be repeated.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
CREATE SEQUENCE "app"."erasure_registry_sequence" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "app"."erasure_registry" (
	"organization_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"state" text NOT NULL,
	"state_version" integer NOT NULL,
	"reason" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"sequence" bigint NOT NULL,
	CONSTRAINT "erasure_registry_organization_id_operation_id_pk" PRIMARY KEY("organization_id","operation_id"),
	CONSTRAINT "erasure_registry_sequence_unique" UNIQUE("sequence"),
	CONSTRAINT "erasure_registry_state_check" CHECK (case "app"."erasure_registry"."state"
        when 'pending' then "app"."erasure_registry"."state_version" = 1 and "app"."erasure_registry"."reason" is null
        when 'done' then "app"."erasure_registry"."state_version" = 2 and "app"."erasure_registry"."reason" is null
        when 'denied' then "app"."erasure_registry"."state_version" = 2 and coalesce("app"."erasure_registry"."reason" in ('denied', 'failed'), false)
        else false end)
);
--> statement-breakpoint
ALTER TABLE "app"."operation" ADD COLUMN "exhausted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."erasure_registry" ADD CONSTRAINT "erasure_registry_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE FUNCTION "app"."register_erasure"() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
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
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "register_erasure" AFTER INSERT OR UPDATE OF "status" ON "app"."operation"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW."action" = 'contact-message.erase')
  EXECUTE FUNCTION "app"."register_erasure"();
--> statement-breakpoint
-- Backfill (Spec 004, 8.1). The changes to app.operation come first: they wait for the transactions
-- that are writing operations and hold new ones until this migration commits, so none is missed.
INSERT INTO "app"."erasure_registry"
  ("organization_id", "operation_id", "message_id", "state", "state_version", "reason", "occurred_at", "sequence")
SELECT organization_id, operation_id, message_id, state,
    CASE state WHEN 'pending' THEN 1 ELSE 2 END,
    reason, occurred_at, nextval('app.erasure_registry_sequence')
  FROM (
    SELECT * FROM (
      -- Terminal operation first, then a terminal event, then the last request.
      SELECT DISTINCT ON (organization_id, operation_id) *
        FROM (
          SELECT organization_id, id AS operation_id, resource_id AS message_id,
              CASE status WHEN 'pending' THEN 'pending' WHEN 'succeeded' THEN 'done' ELSE 'denied' END AS state,
              CASE WHEN status IN ('denied', 'failed') THEN status END AS reason,
              coalesce(completed_at, created_at) AS occurred_at,
              CASE status WHEN 'pending' THEN 3 ELSE 0 END AS precedence
            FROM "app"."operation"
            WHERE action = 'contact-message.erase'
          UNION ALL
          SELECT organization_id, operation_id, subject_id,
              CASE type WHEN 'contact.message-erased' THEN 'done' ELSE 'pending' END,
              NULL, occurred_at,
              CASE type WHEN 'contact.message-erased' THEN 1 ELSE 2 END
            FROM "app"."domain_event"
            WHERE type IN ('contact.message-erased', 'contact.message-erasure-requested')
              AND operation_id IS NOT NULL
        ) AS source
        ORDER BY organization_id, operation_id, precedence, occurred_at DESC
    ) AS latest
    ORDER BY occurred_at, organization_id, operation_id
  ) AS ordered;

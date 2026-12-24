-- The worker consults the erasure registry state of a pending operation without direct table
-- privileges (Spec 004, 6.3/8.1, P3r). The SECURITY DEFINER function belongs to the trigger owner.
CREATE FUNCTION "app"."erasure_registry_state"(p_organization_id uuid, p_operation_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT state
    FROM app.erasure_registry
   WHERE organization_id = p_organization_id AND operation_id = p_operation_id
$$;--> statement-breakpoint
GRANT USAGE, CREATE ON SCHEMA "app" TO "portfolio_erasure_trigger";--> statement-breakpoint
ALTER FUNCTION "app"."erasure_registry_state"(uuid, uuid) OWNER TO "portfolio_erasure_trigger";--> statement-breakpoint
SET ROLE "portfolio_erasure_trigger";--> statement-breakpoint
REVOKE ALL ON FUNCTION "app"."erasure_registry_state"(uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "app"."erasure_registry_state"(uuid, uuid) TO "portfolio_worker", "portfolio_migration";--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA "app" FROM "portfolio_erasure_trigger";

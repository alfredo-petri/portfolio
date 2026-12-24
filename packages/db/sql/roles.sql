-- Cluster-wide PostgreSQL roles for the Portfolio database (Spec 004, 6.1, 6.4 and T02).
-- Passwords are never stored here: the provisioning command sends only their SCRAM verifiers.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'portfolio_migration') THEN
    CREATE ROLE portfolio_migration LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'portfolio_api') THEN
    CREATE ROLE portfolio_api LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'portfolio_worker') THEN
    CREATE ROLE portfolio_worker LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'portfolio_backup') THEN
    CREATE ROLE portfolio_backup LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'portfolio_erasure_trigger') THEN
    CREATE ROLE portfolio_erasure_trigger NOLOGIN;
  END IF;
END
$$;

ALTER ROLE portfolio_migration LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE portfolio_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE portfolio_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE portfolio_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE portfolio_erasure_trigger NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

ALTER ROLE portfolio_migration SET synchronous_commit = 'on';
ALTER ROLE portfolio_api SET synchronous_commit = 'on';
ALTER ROLE portfolio_worker SET synchronous_commit = 'on';
ALTER ROLE portfolio_backup SET synchronous_commit = 'on';

-- The migration role may switch into the trigger owner to create and own the SECURITY DEFINER
-- function, but it does not inherit the trigger owner's rights.
GRANT portfolio_erasure_trigger TO portfolio_migration WITH INHERIT FALSE, SET TRUE, ADMIN FALSE;

-- Existing databases migrated by an earlier administrative login adopt the migration role as owner
-- of the managed schemas and their objects, so DDL, grants and pg-boss migrations run as that role.
-- The erasure trigger is the exception since migration 0003 made it SECURITY DEFINER: it always goes
-- (back) to its own owner, or it would run with every right of the migration role.
DO $$
DECLARE
  managed constant text[] := ARRAY['app', 'auth', 'pgboss', 'drizzle'];
  item record;
BEGIN
  FOR item IN
    SELECT n.nspname
      FROM pg_catalog.pg_namespace n
     WHERE n.nspname = ANY(managed)
     ORDER BY n.nspname
  LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO portfolio_migration', item.nspname);
  END LOOP;

  FOR item IN
    SELECT n.nspname, c.relname, c.relkind
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY(managed)
       AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
       AND pg_catalog.pg_get_userbyid(c.relowner) <> 'portfolio_migration'
     ORDER BY n.nspname, c.relname
  LOOP
    CASE item.relkind
      WHEN 'S' THEN
        EXECUTE format('ALTER SEQUENCE %I.%I OWNER TO portfolio_migration', item.nspname, item.relname);
      WHEN 'v' THEN
        EXECUTE format('ALTER VIEW %I.%I OWNER TO portfolio_migration', item.nspname, item.relname);
      WHEN 'm' THEN
        EXECUTE format('ALTER MATERIALIZED VIEW %I.%I OWNER TO portfolio_migration', item.nspname, item.relname);
      ELSE
        EXECUTE format('ALTER TABLE %I.%I OWNER TO portfolio_migration', item.nspname, item.relname);
    END CASE;
  END LOOP;

  FOR item IN
    SELECT n.nspname, t.typname
      FROM pg_catalog.pg_type t
      JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = ANY(managed)
       AND t.typtype = 'e'
       AND pg_catalog.pg_get_userbyid(t.typowner) <> 'portfolio_migration'
     ORDER BY n.nspname, t.typname
  LOOP
    EXECUTE format('ALTER TYPE %I.%I OWNER TO portfolio_migration', item.nspname, item.typname);
  END LOOP;

  FOR item IN
    SELECT n.nspname, p.proname, p.prokind,
           pg_catalog.pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = ANY(managed)
       AND p.prokind IN ('f', 'p')
       AND NOT (n.nspname = 'app' AND p.proname IN ('register_erasure', 'erasure_registry_state') AND p.prosecdef)
       AND pg_catalog.pg_get_userbyid(p.proowner) <> 'portfolio_migration'
     ORDER BY n.nspname, p.proname, args
  LOOP
    IF item.prokind = 'p' THEN
      EXECUTE format('ALTER PROCEDURE %I.%I(%s) OWNER TO portfolio_migration', item.nspname, item.proname, item.args);
    ELSE
      EXECUTE format('ALTER FUNCTION %I.%I(%s) OWNER TO portfolio_migration', item.nspname, item.proname, item.args);
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = to_regprocedure('app.register_erasure()')
       AND p.prosecdef
       AND pg_catalog.pg_get_userbyid(p.proowner) <> 'portfolio_erasure_trigger'
  ) THEN
    ALTER FUNCTION app.register_erasure() OWNER TO portfolio_erasure_trigger;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = to_regprocedure('app.erasure_registry_state(uuid,uuid)')
       AND p.prosecdef
       AND pg_catalog.pg_get_userbyid(p.proowner) <> 'portfolio_erasure_trigger'
  ) THEN
    ALTER FUNCTION app.erasure_registry_state(uuid, uuid) OWNER TO portfolio_erasure_trigger;
  END IF;
END
$$;

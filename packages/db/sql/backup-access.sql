-- Read access for portfolio_backup on objects that already exist before the next db:migrate.
-- On a legacy 0.4.2 database, provision-roles runs first and the pre-migration backup/dump must
-- work before db:migrate applies grants.sql. Only the documented backup read privileges are added:
-- the UNLOGGED contact_rate_limit keeps MAINTAIN alone, and future objects remain ungranted until
-- grants.sql reviews them.
DO $$
DECLARE
  schema_name text;
  table_name text;
  backup_tables constant text[] := ARRAY[
    'app.organization', 'app.access_grant', 'app.audit_entry', 'app.contact_message',
    'app.contact_notification', 'app.domain_event', 'app.erasure_registry', 'app.operation',
    'auth.user', 'auth.session', 'auth.account', 'auth.verification'
  ];
BEGIN
  FOREACH schema_name IN ARRAY ARRAY['app', 'auth', 'pgboss', 'drizzle'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = schema_name) THEN
      EXECUTE format('GRANT USAGE ON SCHEMA %I TO portfolio_backup', schema_name);
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'pgboss') THEN
    EXECUTE 'GRANT SELECT ON ALL TABLES IN SCHEMA pgboss TO portfolio_backup';
  END IF;

  FOREACH table_name IN ARRAY backup_tables LOOP
    IF to_regclass(table_name) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON TABLE %s TO portfolio_backup', table_name);
    END IF;
  END LOOP;

  IF to_regclass('app.contact_rate_limit') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE app.contact_rate_limit FROM portfolio_backup';
    EXECUTE 'GRANT MAINTAIN ON TABLE app.contact_rate_limit TO portfolio_backup';
  END IF;

  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON TABLE drizzle.__drizzle_migrations TO portfolio_backup';
  END IF;
  IF to_regclass('app.erasure_registry_sequence') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON SEQUENCE app.erasure_registry_sequence TO portfolio_backup';
  END IF;
  IF to_regclass('drizzle.__drizzle_migrations_id_seq') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON SEQUENCE drizzle.__drizzle_migrations_id_seq TO portfolio_backup';
  END IF;
END
$$;

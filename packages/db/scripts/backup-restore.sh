#!/usr/bin/env sh
# CA22: backs up a freshly migrated database with synthetic rows and restores it into a new database.
# Everything runs inside a disposable PostgreSQL 18 container started from the pinned image: the
# pg_dump/pg_restore binaries come from that same image. No host binaries, real data or shared
# databases are used. The Docker context is explicit because DOCKER_HOST overrides DOCKER_CONTEXT.
#
# Usage: backup-restore.sh [sql]
# The optional SQL runs on the restored database before the comparison, so that tests can prove that
# a wrong restoration is refused.
set -eu

TAMPER_SQL="${1:-}"

IMAGE="${PORTFOLIO_BACKUP_POSTGRES_IMAGE:-postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5}"
NODE_BIN="${NODE_BIN:-node}"

if [ -z "${PORTFOLIO_DOCKER_CONTEXT:-}" ]; then
  echo "Set PORTFOLIO_DOCKER_CONTEXT to the Docker context that may run the isolated test container." >&2
  exit 1
fi
CONTEXT="$PORTFOLIO_DOCKER_CONTEXT"

docker_cmd() {
  docker --context "$CONTEXT" "$@"
}

fail() {
  echo "backup-restore: $1" >&2
  exit 1
}

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
DB_DIR="$(dirname "$SCRIPT_DIR")"

suffix="$(date +%s)_$$_$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
container_suffix="$(printf '%s' "$suffix" | tr '_' '-')"
CONTAINER="portfolio-backup-test-$container_suffix"
SOURCE="portfolio_test_backup_${suffix}_source"
TARGET="portfolio_test_backup_${suffix}_target"
case "$CONTAINER" in
  portfolio-backup-test-[a-z0-9-]*) ;;
  *) fail "unexpected container name" ;;
esac
case "$SOURCE" in
  portfolio_test_backup_[a-z0-9_]*) ;;
  *) fail "unexpected source database name" ;;
esac
case "$TARGET" in
  portfolio_test_backup_[a-z0-9_]*) ;;
  *) fail "unexpected target database name" ;;
esac

if docker_cmd container inspect "$CONTAINER" >/dev/null 2>&1; then
  fail "container $CONTAINER already exists"
fi

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/portfolio-backup-restore.XXXXXX")" || fail "cannot create temp dir"
chmod 700 "$WORKDIR"
DUMP="$WORKDIR/portfolio.dump"
password="portfolio-backup-password-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
migration_password="portfolio-migration-password-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
api_password="portfolio-api-password-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
worker_password="portfolio-worker-password-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
backup_password="portfolio-backup-role-password-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"

cleanup() {
  code=$?
  trap - EXIT INT TERM
  docker_cmd rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$WORKDIR"
  exit "$code"
}
trap cleanup EXIT INT TERM

# Rootless Docker picks the published port without seeing the ones in use on the host, so a taken
# port is worth another attempt. Any other failure is not.
starts=0
until docker_cmd run -d --rm --name "$CONTAINER" \
  -e "POSTGRES_PASSWORD=$password" \
  -p 127.0.0.1::5432 "$IMAGE" >/dev/null 2>"$WORKDIR/start.log"; do
  starts=$((starts + 1))
  if [ "$starts" -ge 5 ] || ! grep -q "address already in use" "$WORKDIR/start.log"; then
    cat "$WORKDIR/start.log" >&2
    fail "could not start isolated PostgreSQL container"
  fi
  docker_cmd rm -f "$CONTAINER" >/dev/null 2>&1 || true
done

attempts=0
until docker_cmd exec "$CONTAINER" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do
  attempts=$((attempts + 1))
  [ "$attempts" -le 60 ] || fail "PostgreSQL did not become ready"
  sleep 1
done

port_output="$(docker_cmd port "$CONTAINER" 5432/tcp)" || fail "could not read the published port"
mapping="${port_output%%[[:space:]]*}"
port="${mapping##*:}"
case "$port" in
  '' | *[!0-9]*) fail "invalid published port" ;;
esac

run_psql() {
  database="$1"
  shift
  PGPASSWORD="$password" docker_cmd exec -i -e PGPASSWORD "$CONTAINER" \
    psql -h 127.0.0.1 -U postgres -d "$database" -v ON_ERROR_STOP=1 "$@"
}

run_migration_psql() {
  database="$1"
  shift
  PGPASSWORD="$migration_password" docker_cmd exec -i -e PGPASSWORD "$CONTAINER" \
    psql -h 127.0.0.1 -U portfolio_migration -d "$database" -v ON_ERROR_STOP=1 "$@"
}

run_psql postgres -c "create database \"$SOURCE\"" >/dev/null || fail "could not create source database"

DATABASE_ADMIN_URL="postgres://postgres:${password}@127.0.0.1:${port}/${SOURCE}" \
  PORTFOLIO_MIGRATION_PASSWORD="$migration_password" \
  PORTFOLIO_API_PASSWORD="$api_password" \
  PORTFOLIO_WORKER_PASSWORD="$worker_password" \
  PORTFOLIO_BACKUP_PASSWORD="$backup_password" \
  NODE_DISABLE_COMPILE_CACHE=1 "$NODE_BIN" "$DB_DIR/src/cli/provision-roles.ts" >/dev/null ||
  fail "role provisioning of the source database failed"

DATABASE_URL="postgres://portfolio_migration:${migration_password}@127.0.0.1:${port}/${SOURCE}" \
  NODE_DISABLE_COMPILE_CACHE=1 "$NODE_BIN" "$DB_DIR/src/cli/migrate.ts" >/dev/null ||
  fail "migration of the source database failed"

run_migration_psql "$SOURCE" >/dev/null <<'SQL'
insert into app.organization (id, name) values
  ('0190d5a0-0000-7000-8000-00000000b301', 'Synthetic Backup Organization');

insert into app.access_grant (organization_id, id, user_id, role, locales, granted_by) values
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b302', 'synthetic-owner', 'owner', null, 'synthetic');

insert into app.contact_message (organization_id, id, locale, name, email, message, received_at) values
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b310', 'en', 'Synthetic Person One', 'one@example.com', 'Synthetic message one for backup testing', '2026-12-21T10:00:00Z'),
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b311', 'pt-BR', 'Synthetic Person Two', 'two@example.com', 'Mensagem sintética dois para teste de backup', '2026-12-21T10:01:00Z');
insert into app.contact_message (organization_id, id, locale, name, email, message, received_at, erased_at) values
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b312', 'en', null, null, null, '2026-12-21T10:02:00Z', '2026-12-21T10:03:00Z');

insert into app.contact_notification (organization_id, message_id, notified_at) values
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b310', '2026-12-21T10:04:00Z');

insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key, request_hash, status, response, result, created_at, completed_at) values
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b320', 'anonymous', 'contact-message.submit', 'contact-message', '0190d5a0-0000-7000-8000-00000000b310', '0190d5a0-0000-7000-8000-00000000b321', 'synthetic-hash-1', 'succeeded', '{"statusCode":202,"body":{"id":"0190d5a0-0000-7000-8000-00000000b310","status":"received"}}'::jsonb, '{"messageId":"0190d5a0-0000-7000-8000-00000000b310"}'::jsonb, '2026-12-21T10:00:00Z', '2026-12-21T10:00:00Z'),
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b322', 'user:synthetic-owner', 'contact-message.erase', 'contact-message', '0190d5a0-0000-7000-8000-00000000b312', '0190d5a0-0000-7000-8000-00000000b323', 'synthetic-hash-2', 'pending', '{"statusCode":202,"body":{"operationId":"0190d5a0-0000-7000-8000-00000000b322","status":"pending"}}'::jsonb, null, '2026-12-21T10:03:00Z', null);

insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type, actor_id, subject_type, subject_id, operation_id, payload) values
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b330', 'contact.message-received', 1, '2026-12-21T10:00:00Z', 'anonymous', null, 'contact-message', '0190d5a0-0000-7000-8000-00000000b310', '0190d5a0-0000-7000-8000-00000000b320', '{"messageId":"0190d5a0-0000-7000-8000-00000000b310","locale":"en"}'::jsonb);

insert into app.audit_entry (organization_id, id, actor_key, action, resource_type, resource_id, decision, reason, occurred_at) values
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b340', 'anonymous', 'contact-message.submit', 'contact-message', '0190d5a0-0000-7000-8000-00000000b310', 'allowed', null, '2026-12-21T10:00:00Z');

insert into auth.user (id, name, email, email_verified) values
  ('synthetic-owner', 'Synthetic Owner', 'synthetic-owner@example.com', true);
insert into auth.session (id, expires_at, token, user_id, ip_address) values
  ('synthetic-session', '2027-01-21T10:00:00Z', 'synthetic-token', 'synthetic-owner', '');
insert into auth.account (id, account_id, provider_id, user_id) values
  ('synthetic-account', 'synthetic-0001', 'github', 'synthetic-owner');
insert into auth.verification (id, identifier, value, expires_at) values
  ('synthetic-verification', 'synthetic-identifier', 'synthetic-value', '2027-01-21T10:00:00Z');

insert into pgboss.job (name, data) values
  ('contact.erase', '{"operationId":"0190d5a0-0000-7000-8000-00000000b322"}'::jsonb);

insert into app.contact_rate_limit (client_key, hits, expires_at) values
  (repeat('a', 64), 3, now() + interval '10 minutes');
SQL

# One "schema.table=rows" line per table. The rate limit is left out: its rows never enter a backup.
table_counts() {
  run_psql "$1" -At <<'SQL'
select format('select %L || count(*) from %I.%I', schemaname || '.' || tablename || '=', schemaname, tablename)
  from pg_tables
  where schemaname in ('app', 'auth', 'pgboss')
    and (schemaname, tablename) <> ('app', 'contact_rate_limit')
  order by schemaname, tablename \gexec
SQL
}
rate_limit_sql="select relpersistence::text || ',' || (select count(*) from app.contact_rate_limit) from pg_class where oid = 'app.contact_rate_limit'::regclass;"
hash_sql="select md5(string_agg(hash, ',' order by id)) from drizzle.__drizzle_migrations;"

table_counts "$SOURCE" >"$WORKDIR/source.counts" || fail "could not read source counts"
[ "$(run_psql "$SOURCE" -Atc "$rate_limit_sql")" = "u,1" ] || fail "the source rate limit table is not ready"
source_hash="$(run_psql "$SOURCE" -Atc "$hash_sql")" || fail "could not read source migration hash"
[ -n "$source_hash" ] || fail "empty source migration hash"

PGPASSWORD="$password" docker_cmd run --rm --network "container:$CONTAINER" -e PGPASSWORD "$IMAGE" \
  pg_dump -h 127.0.0.1 -U postgres -d "$SOURCE" -Fc \
  --exclude-table-data=app.contact_rate_limit >"$DUMP" || fail "pg_dump failed"
dump_bytes="$(wc -c <"$DUMP" | tr -d ' ')"
[ "$dump_bytes" -gt 0 ] || fail "pg_dump produced an empty file"

run_psql postgres -c "create database \"$TARGET\"" >/dev/null || fail "could not create target database"
PGPASSWORD="$password" docker_cmd run --rm -i --network "container:$CONTAINER" -e PGPASSWORD "$IMAGE" \
  pg_restore -h 127.0.0.1 -U postgres -d "$TARGET" --exit-on-error <"$DUMP" >/dev/null ||
  fail "pg_restore failed"

if [ -n "$TAMPER_SQL" ]; then
  run_psql "$TARGET" -c "$TAMPER_SQL" >/dev/null || fail "could not change the restored database"
fi

table_counts "$TARGET" >"$WORKDIR/target.counts" || fail "could not read target counts"
target_hash="$(run_psql "$TARGET" -Atc "$hash_sql")" || fail "could not read target migration hash"
target_rate_limit="$(run_psql "$TARGET" -Atc "$rate_limit_sql")" || fail "the restored rate limit table is missing"

diff -U0 "$WORKDIR/source.counts" "$WORKDIR/target.counts" >&2 || fail "restored counts differ from the source"
[ "$source_hash" = "$target_hash" ] || fail "restored migration hash differs from the source"
[ "$target_rate_limit" = "u,0" ] || fail "the restored rate limit table must be unlogged and empty"

# The restored database must go on registering erasures, after the ones that came in the backup.
previous="$(run_psql "$TARGET" -Atc "select max(sequence) from app.erasure_registry;")" ||
  fail "could not read the restored erasure registry"
[ "${previous:-0}" -gt 0 ] || fail "the restored erasure registry is empty"
run_migration_psql "$TARGET" >/dev/null <<'SQL' || fail "could not write an erasure to the restored database"
insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key, request_hash, status, created_at) values
  ('0190d5a0-0000-7000-8000-00000000b301', '0190d5a0-0000-7000-8000-00000000b324', 'user:synthetic-owner', 'contact-message.erase', 'contact-message', '0190d5a0-0000-7000-8000-00000000b310', '0190d5a0-0000-7000-8000-00000000b325', 'synthetic-hash-3', 'pending', now());
SQL
registered="$(run_psql "$TARGET" -Atc "select count(*) from app.erasure_registry
  where operation_id = '0190d5a0-0000-7000-8000-00000000b324' and state = 'pending' and sequence > $previous;")" ||
  fail "could not read the restored erasure registry"
[ "$registered" = "1" ] || fail "the restored database did not register a new erasure after the previous ones"

tables="$(tr '\n' ',' <"$WORKDIR/source.counts")"
echo "backup-restore: OK tables=${tables%,} rate_limit=unlogged,empty migrations_hash=$source_hash dump_bytes=$dump_bytes source=$SOURCE target=$TARGET"

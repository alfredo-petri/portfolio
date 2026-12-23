#!/usr/bin/env sh
# Starts or stops the disposable PostgreSQL used by integration tests.
# The Docker context is always passed explicitly because DOCKER_HOST overrides DOCKER_CONTEXT.
set -eu

IMAGE="postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
# The default name is derived from the checkout path so that parallel worktrees never share a container.
CHECKOUT="$(cd "$(dirname "$0")/../../.." && pwd)"
CHECKSUM="$(printf '%s' "$CHECKOUT" | cksum)"
CONTAINER="${PORTFOLIO_TEST_PG_CONTAINER:-portfolio-test-pg-${CHECKSUM%% *}}"

if [ -z "${PORTFOLIO_DOCKER_CONTEXT:-}" ]; then
  echo "Set PORTFOLIO_DOCKER_CONTEXT to the Docker context that may run the test database." >&2
  exit 1
fi

docker_cmd() {
  docker --context "$PORTFOLIO_DOCKER_CONTEXT" "$@"
}

fail() {
  echo "$1" >&2
  exit 1
}

# Each Docker query runs on its own, without pipelines, so that a failure stops the script.
url() {
  mapping="$(docker_cmd port "$CONTAINER" 5432/tcp)" || fail "Container $CONTAINER does not publish PostgreSQL."
  mapping="${mapping%%
*}"
  port="${mapping##*:}"
  case "$port" in
    '' | *[!0-9]*) fail "Container $CONTAINER has no valid published port." ;;
  esac

  environment="$(docker_cmd inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER")" ||
    fail "Container $CONTAINER could not be inspected."
  password=""
  while IFS= read -r line; do
    case "$line" in
      POSTGRES_PASSWORD=*) password="${line#POSTGRES_PASSWORD=}" ;;
    esac
  done <<EOF
$environment
EOF
  [ -n "$password" ] || fail "Container $CONTAINER has no PostgreSQL password."

  echo "postgres://postgres:${password}@127.0.0.1:${port}/postgres"
}

case "${1:-}" in
  start)
    password="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    # Rootless Docker picks the published port without seeing the ones in use on the host, so only a
    # taken port is worth another attempt. The container of a failed attempt is ours to remove.
    starts=0
    until error="$(docker_cmd run -d --rm --name "$CONTAINER" \
      -e POSTGRES_PASSWORD="$password" \
      -p 127.0.0.1::5432 "$IMAGE" 2>&1 >/dev/null)"; do
      starts=$((starts + 1))
      case "$error" in
        *"address already in use"*) [ "$starts" -lt 5 ] || fail "$error" ;;
        *) fail "$error" ;;
      esac
      docker_cmd rm -f "$CONTAINER" >/dev/null 2>&1 || true
    done
    attempts=0
    until docker_cmd exec "$CONTAINER" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do
      attempts=$((attempts + 1))
      if [ "$attempts" -gt 60 ]; then
        fail "PostgreSQL did not become ready."
      fi
      sleep 1
    done
    url
    ;;
  url)
    url
    ;;
  stop)
    docker_cmd rm -f "$CONTAINER" >/dev/null
    ;;
  *)
    echo "Usage: $0 start|url|stop" >&2
    exit 2
    ;;
esac

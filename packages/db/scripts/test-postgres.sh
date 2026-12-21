#!/usr/bin/env sh
# Starts or stops the disposable PostgreSQL used by integration tests.
# The Docker context is always passed explicitly because DOCKER_HOST overrides DOCKER_CONTEXT.
set -eu

IMAGE="postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
# The default name is derived from the checkout path so that parallel worktrees never share a container.
CHECKOUT="$(cd "$(dirname "$0")/../../.." && pwd)"
CONTAINER="${PORTFOLIO_TEST_PG_CONTAINER:-portfolio-test-pg-$(printf '%s' "$CHECKOUT" | cksum | cut -d ' ' -f 1)}"

if [ -z "${PORTFOLIO_DOCKER_CONTEXT:-}" ]; then
  echo "Set PORTFOLIO_DOCKER_CONTEXT to the Docker context that may run the test database." >&2
  exit 1
fi

docker_cmd() {
  docker --context "$PORTFOLIO_DOCKER_CONTEXT" "$@"
}

url() {
  port="$(docker_cmd port "$CONTAINER" 5432/tcp | head -n 1 | sed 's/.*://')"
  password="$(docker_cmd inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" | sed -n 's/^POSTGRES_PASSWORD=//p')"
  echo "postgres://postgres:${password}@127.0.0.1:${port}/postgres"
}

case "${1:-}" in
  start)
    password="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    docker_cmd run -d --rm --name "$CONTAINER" \
      -e POSTGRES_PASSWORD="$password" \
      -p 127.0.0.1::5432 "$IMAGE" >/dev/null
    attempts=0
    until docker_cmd exec "$CONTAINER" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do
      attempts=$((attempts + 1))
      if [ "$attempts" -gt 60 ]; then
        echo "PostgreSQL did not become ready." >&2
        exit 1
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

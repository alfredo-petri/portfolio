#!/bin/sh
# Runs before every start and reload of portfolio.service, which then attaches the volume named by
# PORTFOLIO_POSTGRES_VOLUME. Refuses, without changing anything, a name that is not one of a Portfolio
# database, a volume that does not exist, one that another container uses and one without a PostgreSQL
# 18 database that the server can read. PostgreSQL would create an empty database in the last case.
set -eu
export LC_ALL=C
volume=${PORTFOLIO_POSTGRES_VOLUME:-portfolio_postgres-data}

refuse() {
  echo "postgres volume: $1" >&2
  exit 1
}
dk() { docker --context "${PORTFOLIO_DOCKER_CONTEXT:-default}" "$@"; }

# validate.mts accepts the same names: the default and the ones of a restoration. The other volumes of
# the project start with portfolio_.
case $volume in
  portfolio_postgres-data) ;;
  portfolio-*[!a-z0-9-]* | portfolio-) volume= ;;
  portfolio-*) [ "${#volume}" -le 64 ] || volume= ;;
  *) volume= ;;
esac
[ -n "$volume" ] || refuse \
  "PORTFOLIO_POSTGRES_VOLUME must be portfolio_postgres-data or portfolio-<a-z, 0-9 and ->"

volumes=$(dk volume ls --quiet) || refuse "Docker did not list the volumes"
printf '%s\n' "$volumes" | grep -qxF -e "$volume" || refuse \
  "$volume does not exist, and an empty database is never created in its place"

# Two servers on the same files corrupt them, and each one only sees its own processes.
users=$(dk ps --all --filter "volume=$volume" --format \
  '{{.Label "com.docker.compose.project"}}/{{.Label "com.docker.compose.service"}}/{{.Label "com.docker.compose.oneoff"}} {{.Names}}') ||
  refuse "Docker did not list the containers"
others=$(printf '%s\n' "$users" | grep -v -e '^portfolio/postgres/False ' -e '^$' | cut -d ' ' -f 2-) || true
[ -z "$others" ] || refuse "$volume is also used by a container to remove first: $others"

image=$(dk compose --project-name portfolio --project-directory /opt/portfolio \
  --env-file /etc/portfolio/portfolio.env \
  -f /opt/portfolio/infra/compose/compose.production.yml config --images postgres) ||
  refuse "the Compose file did not render"
dk run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --user postgres --entrypoint grep \
  --mount "type=volume,src=$volume,dst=/var/lib/postgresql,readonly,volume-nocopy" \
  "$image" -qx 18 /var/lib/postgresql/18/docker/PG_VERSION || refuse \
  "$volume has no PostgreSQL 18 database that the server can read"

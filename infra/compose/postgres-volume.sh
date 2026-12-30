#!/bin/sh
# Checks the database volume of portfolio.service and, after its start, that only the product container
# mounts it. Refuses without changing the database: a name that is not one of a Portfolio database, a
# volume that does not exist, one that another container uses and one without a PostgreSQL 18 database
# that the server can read. PostgreSQL would create an empty database in the last case.
set -eu
export LC_ALL=C
volume=${PORTFOLIO_POSTGRES_VOLUME:-portfolio_postgres-data}
mode=${1:-}
if [ "$#" -gt 0 ]; then shift; fi

refuse() {
  echo "postgres volume: $1" >&2
  exit 1
}
dk() { docker --context "${PORTFOLIO_DOCKER_CONTEXT:-default}" "$@"; }

LIST='{{.ID}}|{{.Names}}|{{.Label "com.docker.compose.project"}}/{{.Label "com.docker.compose.service"}}/{{.Label "com.docker.compose.oneoff"}}'
list_volume() {
  dk ps --all --filter "volume=$volume" --format "$LIST"
}
running_volume() {
  dk ps --filter "volume=$volume" --format "$LIST"
}

check_name() {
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
}

precheck() {
  check_name
  volumes=$(dk volume ls --quiet) || refuse "Docker did not list the volumes"
  printf '%s\n' "$volumes" | grep -qxF -e "$volume" || refuse \
    "$volume does not exist, and an empty database is never created in its place"

  # Two servers on the same files corrupt them, and each one only sees its own processes.
  users=$(list_volume) || refuse "Docker did not list the containers"
  others=$(printf '%s\n' "$users" | grep -v -e '|portfolio/postgres/False$' -e '^$' || true)
  names=$(printf '%s\n' "$others" | cut -d '|' -f2 | tr '\n' ' ')
  [ -z "$others" ] || refuse "$volume is also used by a container to remove first: $names"

  image=$(dk compose --project-name portfolio --project-directory /opt/portfolio \
    --env-file /etc/portfolio/portfolio.env \
    -f /opt/portfolio/infra/compose/compose.production.yml config --images postgres) ||
    refuse "the Compose file did not render"
  dk run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --user postgres --entrypoint grep \
    --mount "type=volume,src=$volume,dst=/var/lib/postgresql,readonly,volume-nocopy" \
    "$image" -qx 18 /var/lib/postgresql/18/docker/PG_VERSION || refuse \
    "$volume has no PostgreSQL 18 database that the server can read"
}

postcheck() {
  # A container that appeared between the check and the start may mount the same files. Compose owns
  # only portfolio/postgres; stop any other container on the volume and fail the unit.
  containers=$(list_volume) || refuse "Docker did not list the containers"
  expected=$(printf '%s\n' "$containers" | grep '|portfolio/postgres/False$' || true)
  count=$(printf '%s\n' "$expected" | grep -c . || true)
  [ "$count" -eq 1 ] || refuse "expected one portfolio/postgres container on $volume, found $count"
  expected_id=$(printf '%s\n' "$expected" | cut -d '|' -f1)
  others=$(printf '%s\n' "$containers" | grep -v -e '|portfolio/postgres/False$' -e '^$' || true)
  [ -z "$others" ] && return 0
  names=$(printf '%s\n' "$others" | cut -d '|' -f2 | tr '\n' ' ')
  failed=0
  for id in $(printf '%s\n' "$others" | cut -d '|' -f1); do
    dk stop "$id" >/dev/null 2>&1 || failed=1
  done
  still=$(running_volume | grep -v -e '|portfolio/postgres/False$' -e '^$' || true)
  if [ "$failed" -ne 0 ] || [ -n "$still" ]; then
    dk stop "$expected_id" >/dev/null 2>&1 || true
    refuse "could not stop the unexpected container(s) on $volume; the expected container was stopped too"
  fi
  refuse "unexpected container(s) mount $volume and were stopped: $names"
}

case $mode in
  "") precheck ;;
  after) postcheck ;;
  reload)
    precheck
    "$@"
    postcheck
    ;;
  *) refuse "unknown mode $mode" ;;
esac

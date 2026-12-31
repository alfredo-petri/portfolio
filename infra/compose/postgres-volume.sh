#!/bin/sh
# Checks the database volume before portfolio.service starts and, after it, that only the product
# container mounts it. release-images.sh gives it the volume and the image of the project that it starts:
#   postgres-volume.sh before <docker> <context> <volume> <image>
#   postgres-volume.sh after <docker> <context> <volume>
# Refuses without changing the database: a name that is not one of a Portfolio database, a
# volume that does not exist, one that another container uses and one without a PostgreSQL 18 database
# that the server can read. PostgreSQL would create an empty database in the last case.
# Only Docker decides, as in release-images.sh: a tool that failed would look like an empty list.
set -euf
export LC_ALL=C
newline='
'
mode=${1:-}
docker=${2:-}
context=${3:-}
volume=${4:-}

refuse() {
  echo "postgres volume: $1" >&2
  exit 1
}
dk() { "$docker" --context "$context" "$@"; }

LIST='{{.ID}}|{{.Names}}|{{.Label "com.docker.compose.project"}}/{{.Label "com.docker.compose.service"}}/{{.Label "com.docker.compose.oneoff"}}'
list_volume() {
  dk ps --all --filter "volume=$volume" --format "$LIST"
}
running_volume() {
  dk ps --filter "volume=$volume" --format "$LIST"
}

# Divides the containers of the volume: the one that Compose keeps for the product, and the others.
divide() {
  count=0
  expected_id=
  others=
  names=
  IFS=$newline
  for container in $1; do
    case $container in
      *'|portfolio/postgres/False')
        count=$((count + 1))
        expected_id=${container%%|*}
        ;;
      *)
        others="$others${container%%|*}$newline"
        name=${container#*|}
        names="$names${name%%|*} "
        ;;
    esac
  done
  unset IFS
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
  case $newline$volumes$newline in
    *"$newline$volume$newline"*) ;;
    *) refuse "$volume does not exist, and an empty database is never created in its place" ;;
  esac

  # Two servers on the same files corrupt them, and each one only sees its own processes.
  users=$(list_volume) || refuse "Docker did not list the containers"
  divide "$users"
  [ -z "$others" ] || refuse "$volume is also used by a container to remove first: $names"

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
  divide "$containers"
  [ "$count" -eq 1 ] || refuse "expected one portfolio/postgres container on $volume, found $count"
  [ -n "$others" ] || return 0
  # The second list replaces these.
  expected=$expected_id
  foreign=$names
  failed=0
  for id in $others; do
    dk stop "$id" >/dev/null 2>&1 || failed=1
  done
  still=
  if running=$(running_volume); then
    divide "$running"
    still=$others
  else
    failed=1
  fi
  if [ "$failed" -ne 0 ] || [ -n "$still" ]; then
    dk stop "$expected" >/dev/null 2>&1 || true
    # Only the list after it says whether the database stopped.
    outcome="the stop of the expected container was not confirmed, so PostgreSQL may still be running"
    if running=$(running_volume); then
      divide "$running"
      [ "$count" -ne 0 ] || outcome="the expected container was stopped too"
    fi
    refuse "could not stop the unexpected container(s) on $volume; $outcome"
  fi
  refuse "unexpected container(s) mount $volume and were stopped: $foreign"
}

case $mode/$# in
  before/5)
    image=$5
    precheck
    ;;
  after/4) postcheck ;;
  *) refuse "usage: before <docker> <context> <volume> <image> | after <docker> <context> <volume>" ;;
esac

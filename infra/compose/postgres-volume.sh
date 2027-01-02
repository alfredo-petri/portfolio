#!/bin/sh
# Checks the database volume before portfolio.service starts, and tells which containers mount it. Only reads:
# start-guard.py gives it the volume of the project that it starts, and does by itself what changes something,
# the look inside the volume and the stops after the start, because each request has its own limit there.
#   postgres-volume.sh before <docker> <context> <volume>
#   postgres-volume.sh all|running <docker> <context> <volume>
# The first one refuses a name that is not one of a Portfolio database, a volume that does not exist and one
# that another container uses. The others give a line for each container, all of them or only the running ones:
# its whole identifier and whether it is the `product` or an `other`. They fail without a word when the list
# did not come whole.
# Only Docker decides, as in release-images.sh: a tool that failed would look like an empty list. What it
# says is never shown, nor the name of a container, which is free text: only a checked identifier is.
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

# Docker itself compares the labels, which are free text, and says only one of two words. The identifier is
# the whole one: Docker looks for a name before the start of an identifier, so a short one could be the name
# of a container that is not on the volume.
LIST='{{.ID}} {{if and (eq (.Label "com.docker.compose.project") "portfolio") (eq (.Label "com.docker.compose.service") "postgres") (eq (.Label "com.docker.compose.oneoff") "False")}}product{{else}}other{{end}}'
# Asks for the containers of the volume, all of them or only the running ones, and divides them. Fails when
# the list did not come whole. The dot keeps its last line breaks, so that an empty line is not no line.
take() {
  list=
  case $1 in
    all) list=$(dk ps --all --no-trunc --filter "volume=$volume" --format "$LIST" 2>/dev/null && printf .) ;;
    running) list=$(dk ps --no-trunc --filter "volume=$volume" --format "$LIST" 2>/dev/null && printf .) ;;
  esac || return 1
  divide "${list%.}"
}

# Looks at each container of the volume, and keeps the ones that are not the one that Compose has for the
# product. One line that is not of a container makes the whole list no list, so nothing in it reaches a command
# or a message.
divide() {
  others=
  [ -n "$1" ] || return 0
  case $newline${1%"$newline"}$newline in
    *"$newline$newline"*) return 1 ;;
  esac
  IFS=$newline
  # shellcheck disable=SC2086
  set -- $1
  unset IFS
  for container; do
    id=${container%% *}
    case $id in
      *[!0-9a-f]*) return 1 ;;
    esac
    [ "${#id}" -eq 64 ] || return 1
    case $container in
      "$id product") ;;
      "$id other") others="$others${others:+ }$id" ;;
      *) return 1 ;;
    esac
  done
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
  volumes=$(dk volume ls --quiet 2>/dev/null) || refuse "Docker did not list the volumes"
  case $newline$volumes$newline in
    *"$newline$volume$newline"*) ;;
    *) refuse "$volume does not exist, and an empty database is never created in its place" ;;
  esac

  # Two servers on the same files corrupt them, and each one only sees its own processes.
  take all || refuse "Docker did not list the containers"
  [ -z "$others" ] || refuse "$volume is also used by a container to remove first: $others"
}

tell() {
  take "$mode" || exit 1
  [ "${#list}" -le 1 ] || printf '%s' "${list%.}"
}

case $mode/$# in
  before/4) precheck ;;
  all/4 | running/4) tell ;;
  *) refuse "usage: before|all|running <docker> <context> <volume>" ;;
esac

#!/bin/sh
# Starts the product from a single reading of its configuration, or only checks it. Takes the Compose
# command of portfolio.service and its services:
#   release-images.sh check|up docker --context <name> compose <options> -- <service>...
#
# The whole project is rendered once and stays in the memory of this process. Every check, and the
# start, receive that text on their standard input: changing portfolio.env, the Compose file or the
# file of a service afterwards changes nothing, and no secret is written or put in an argument.
#
# Refuses an image that is absent, cannot be read, does not have the digest of its reference or was
# built with test content (Spec 005, CA-40), before it touches the running stack. It never downloads:
# the operator does it beforehand. The rule is the one of infra/deploy/image-content.mts, and a test
# runs both on the same cases. Only Docker decides: no other program takes part, because one that
# failed inside a pipeline or a condition would look like an approval.
set -euf
export LC_ALL=C
newline='
'

refuse() {
  echo "release images: $1" >&2
  exit 1
}

usage() {
  refuse "usage: check|up docker --context <name> compose <options> -- <service>..."
}

mode=${1:-}
case $mode in
  check | up) shift ;;
  *) usage ;;
esac

# Leaves the Compose command in the arguments and takes the services out of them.
services=
separator=
expected=0
left=$#
while [ "$left" -gt 0 ]; do
  argument=$1
  shift
  left=$((left - 1))
  if [ -n "$separator" ]; then
    services="$services $argument"
    expected=$((expected + 1))
  elif [ "$argument" = -- ]; then
    separator=1
  else
    set -- "$@" "$argument"
  fi
done
if [ -z "$services" ] || [ "${2:-}" != --context ] || [ "${4:-}" != compose ]; then
  usage
fi
docker=$1
context=$3

# Every profile is there, so that no container of the telemetry or of a job becomes an orphan. They
# keep their profiles, and so they are not started.
render=$("$@" --profile '*' config) || refuse "the Compose file did not render"

# From here on, the same project comes from the render. The names stay; the files and the .env of the
# folder, which could change, are left out.
left=$(($# - 4))
shift 4
set -- "$@" "$docker" --context "$context" compose
while [ "$left" -gt 0 ]; do
  [ "$left" -gt 1 ] || usage
  option=$1
  value=$2
  shift 2
  left=$((left - 2))
  case $option in
    --project-name | --project-directory) set -- "$@" "$option" "$value" ;;
    --env-file | -f) ;;
    *) usage ;;
  esac
done
set -- "$@" --env-file /dev/null -f -
feed() {
  printf '%s\n' "$render" | "$@"
}

# The names of the services have no spaces.
# shellcheck disable=SC2086
references=$(feed "$@" config --images $services) || refuse "the Compose file did not render"

# One line for each digest and label, and a last one that proves that nothing was cut. JSON keeps a
# value with a line break in its own line.
FACTS='{{range .RepoDigests}}digest:{{json .}}{{"\n"}}{{end}}{{range $name, $value := .Config.Labels}}label:{{json $name}}:{{json $value}}{{"\n"}}{{end}}end'

check() {
  reference=$1
  IFS=/
  for segment in ${reference%%@*}; do
    if [ "${segment%%:*}" = portfolio-web-test-content ]; then
      refuse "$reference is the image with test content"
    fi
  done
  digest=${reference##*@sha256:}
  case $digest in
    "$reference" | *[!0-9a-f]*) refuse "$reference is not pinned by digest" ;;
  esac
  [ "${#digest}" -eq 64 ] || refuse "$reference is not pinned by digest"

  facts=$("$docker" --context "$context" image inspect --format "$FACTS" "$reference" 2>&1) ||
    case $facts in
      *"No such image"*) refuse "$reference is not on this machine: download it first" ;;
      *) refuse "$reference could not be read" ;;
    esac
  found=
  complete=
  mark=
  IFS=$newline
  for fact in $facts; do
    case $fact in
      digest:\"*@sha256:"$digest"\") found=1 ;;
      label:\"io.portfolio.content\":*) mark=io.portfolio.content ;;
      'label:"org.opencontainers.image.title":"portfolio-web-test-content"')
        mark=${mark:-org.opencontainers.image.title}
        ;;
      end) complete=1 ;;
    esac
  done
  [ -n "$complete" ] || refuse "$reference could not be read"
  [ -n "$found" ] || refuse "$reference does not have the digest of its reference"
  [ -z "$mark" ] || refuse "$reference has test content (label $mark)"
}

# Compose names an image for each service, and some of them share one.
named=0
checked=$newline
IFS=$newline
for reference in $references; do
  named=$((named + 1))
  case $checked in
    *"$newline$reference$newline"*) continue ;;
  esac
  check "$reference"
  checked="$checked$reference$newline"
  IFS=$newline
done
[ "$named" -ge "$expected" ] || refuse "Compose did not name an image for each service"
unset IFS
[ "$mode" = up ] || exit 0

# The volume that the start would mount, read from the render: a top-level key has no indentation, and
# nothing inside a value can look like one.
section=
volume=
IFS=$newline
for line in $render; do
  case $line in
    volumes:) section=volumes ;;
    [!\ ]*) section= ;;
    '  postgres-data:') [ -z "$section" ] || section=postgres ;;
    '  '[!\ ]*) [ "$section" != postgres ] || section=volumes ;;
    '    name: '*) [ "$section" != postgres ] || volume=${line#'    name: '} ;;
  esac
done
unset IFS
[ -n "$volume" ] || refuse "the Compose file names no volume for the database"
image=$(feed "$@" config --images postgres) || refuse "the Compose file did not render"

check_volume=${0%/*}/postgres-volume.sh
/bin/sh "$check_volume" before "$docker" "$context" "$volume" "$image"
# shellcheck disable=SC2086
feed "$@" up -d --pull never --remove-orphans --wait $services
/bin/sh "$check_volume" after "$docker" "$context" "$volume"

#!/bin/sh
# Checks the images that portfolio.service is about to start, before it touches the running stack. It
# takes the Compose command of the unit and its services: release-images.sh docker --context <name>
# compose <options> -- <service>... Refuses an image that is absent, cannot be read, does not have the
# digest of its reference or was built with test content (Spec 005, CA-40). It only reads: the operator
# downloads the images beforehand. The rule is the one of infra/deploy/image-content.mts, and a test
# runs both on the same cases.
set -eu
export LC_ALL=C

refuse() {
  echo "release images: $1" >&2
  exit 1
}

# Leaves the Compose command in the arguments and takes the services out of them.
services=
separator=
left=$#
while [ "$left" -gt 0 ]; do
  argument=$1
  shift
  left=$((left - 1))
  if [ -n "$separator" ]; then
    services="$services $argument"
  elif [ "$argument" = -- ]; then
    separator=1
  else
    set -- "$@" "$argument"
  fi
done
if [ -z "$services" ] || [ "${2:-}" != --context ] || [ "${4:-}" != compose ]; then
  refuse "usage: docker --context <name> compose <options> -- <service>..."
fi
docker=$1
context=$3

# The names of the services have no spaces.
# shellcheck disable=SC2086
references=$("$@" config --images $services) || refuse "the Compose file did not render"
[ -n "$references" ] || refuse "the Compose file names no image"

# One line for each digest and label. JSON keeps a value with a line break in its own line.
FACTS='{{range .RepoDigests}}digest:{{json .}}{{"\n"}}{{end}}{{range $name, $value := .Config.Labels}}label:{{json $name}}:{{json $value}}{{"\n"}}{{end}}'

check() {
  reference=$1
  name=$(printf '%s\n' "${reference%%@*}" | tr / '\n' | sed 's/:.*//')
  if printf '%s\n' "$name" | grep -qxF portfolio-web-test-content; then
    refuse "$reference is the image with test content"
  fi
  printf '%s\n' "$reference" | grep -qE '@sha256:[0-9a-f]{64}$' ||
    refuse "$reference is not pinned by digest"

  facts=$("$docker" --context "$context" image inspect --format "$FACTS" "$reference" 2>&1) ||
    case $facts in
      *"No such image"*) refuse "$reference is not on this machine: download it first" ;;
      *) refuse "$reference could not be read" ;;
    esac
  printf '%s\n' "$facts" | grep -q "^digest:\".*@${reference##*@}\"\$" ||
    refuse "$reference does not have the digest of its reference"
  if printf '%s\n' "$facts" | grep -q '^label:"io\.portfolio\.content":'; then
    refuse "$reference has test content (label io.portfolio.content)"
  fi
  title='label:"org.opencontainers.image.title":"portfolio-web-test-content"'
  if printf '%s\n' "$facts" | grep -qxF "$title"; then
    refuse "$reference has test content (label org.opencontainers.image.title)"
  fi
}

for reference in $(printf '%s\n' "$references" | sort -u); do
  check "$reference"
done

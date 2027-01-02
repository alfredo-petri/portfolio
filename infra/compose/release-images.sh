#!/bin/sh
# Checks, prepares or starts the product from a single reading of its configuration. Takes the
# Compose command of portfolio.service and its services:
#   release-images.sh prepare|check|up docker --context <name> compose <options> -- <service>...
#
# The restoration also asks it for the project that its jobs use, which only its own function does:
#   release-images.sh project docker --host <address> compose <options> -- <service>...
# That project has secrets, so it goes only to the descriptor 9, which has to be an anonymous pipe that
# nothing else uses, and only after every check. Its first line is the volume of the database.
#
# `up` goes to start-guard.py before anything is read: it runs the start until its end, and refuses it while
# an earlier one is not confirmed. It asks this script, by `admit`, for what `check` does and, through that
# same channel, for the project with the volume and the image of the database.
#
# The whole project is rendered once, by frozen-config.py, which reads each file once, and stays in the
# memory of this process. Every check, and the start, receive that text on their standard input: changing portfolio.env, the Compose file or the
# file of a service afterwards changes nothing, and no secret is written or put in an argument.
#
# Refuses an image that is absent, cannot be read, does not have the digest of its reference or was
# built with test content (Spec 005, CA-40), before it touches the running stack. Before any image, it
# refuses a reading of the configuration that failed, warned or is not whole, and a project whose database
# does not mount the volume that is checked (Spec 004, 8.5). What Compose says is never shown, because it
# may repeat a secret. Only the manual prepare downloads, by exact digest, before local admission.
# The admission rule is the one of infra/deploy/image-content.mts, and a test runs both on the same cases.
# What has the project never gets to a trace of this shell, nor to the environment of a program, not even
# when its variable came exported. Nothing may come before this line.
{ set +axv; } 2>/dev/null
set -euf
unset said answer render line literal images image others pulled checked
export LC_ALL=C
newline='
'

# Every service of compose.production.yml. A test compares the two.
PROJECT="postgres api-a api-b worker web-a web-b rum-a rum-b
signoz-schema-migrator signoz-retention signoz-otel-collector signoz-ui signoz-alert-rules
signoz-ui-forwarder signoz-keeper signoz-metadata-db signoz-clickhouse
migration local-retention backup local-backup pre-migration-backup erasure-export config-upload
backup-verify heartbeat"

refuse() {
  echo "release images: $1" >&2
  exit 1
}

usage() {
  refuse "usage: prepare|check|up docker --context <name> compose <options> -- <service>..."
}

mode=${1:-}
case $mode in
  up)
    guard=${0%/*}/start-guard.py
    { [ -x /usr/bin/python3 ] && [ -r "$guard" ]; } ||
      refuse "the guard of the start did not load: confirm its script and Python 3 on this host"
    exec /usr/bin/python3 -I -B "$guard" "$@"
    ;;
  prepare | check | admit) address=--context ;;
  project) address=--host ;;
  *) usage ;;
esac
shift

# Leaves the Compose command in the arguments and takes the services out of them.
services=
remaining=" ${PROJECT%%"$newline"*} "
separator=
left=$#
while [ "$left" -gt 0 ]; do
  argument=$1
  shift
  left=$((left - 1))
  if [ -n "$separator" ]; then
    if [ "$mode" = prepare ]; then
      case $argument in '' | *[!a-z0-9-]*) usage ;; esac
      case $remaining in
        *" $argument "*) remaining=${remaining%%" $argument "*}" "${remaining#*" $argument "} ;;
        *) usage ;;
      esac
    fi
    services="$services $argument"
  elif [ "$argument" = -- ]; then
    separator=1
  else
    set -- "$@" "$argument"
  fi
done
if [ -z "$services" ] || [ "${2:-}" != "$address" ] || [ "${4:-}" != compose ]; then
  usage
fi
[ "$mode" != prepare ] || [ "$remaining" = " " ] || usage
docker=$1
context=$3

# Asks Compose for the project, or for something of it, and leaves the whole answer in $answer. Only one
# that ended well without a word beside it counts, not even a blank one: Compose may go on without a
# variable or with a part of a value. Each stream has its own capture, so nothing in one can pass for the
# other. The dot at the end of both keeps their last line breaks.
ask() {
  answer=$(
    {
      said=$(
        "$@" 2>&1 >&3 3>&- && status=0 || status=$?
        printf .
        exit "$status"
      ) && status=0 || status=$?
      said=${said%.}
      if [ "$status" -ne 0 ] || [ -n "$said" ]; then refuse_answer; fi
      printf .
    } 3>&1
  ) || exit 1
  answer=${answer%.}
}
refuse_answer() {
  # Only the helper has words of its own to show. Compose does not get here by that name.
  case ${helper:+$said} in
    "frozen-config: "*"$newline"?*) ;;
    "frozen-config: "*) said=${said#frozen-config: } && refuse "${said%"$newline"}" ;;
  esac
  problem="the Compose file did not render"
  [ "$status" -ne 0 ] || problem="Compose warned about the configuration, and nothing goes on with a warning"
  case $said in
    *"variable is not set"*)
      refuse "$problem: a variable is missing, or a value has a \$ outside single quotes"
      ;;
    *"required variable "*) refuse "$problem: a variable is missing in portfolio.env or signoz.env" ;;
    *"failed to read "*) refuse "$problem: a line of an environment file is not valid" ;;
  esac
  refuse "$problem: its message is not shown, because it may repeat a secret"
}

# Every profile is there, so that no container of the telemetry or of a job becomes an orphan. They
# keep their profiles, and so they are not started.
helper=${0%/*}/frozen-config.py
if [ "$mode" = project ] || [ "$mode" = admit ]; then
  # Before any file is read. The descriptors 3, 4 and 5 are the input and the outputs as they came, and
  # what the interpreter says when it does not start, which has a path, goes nowhere.
  { /usr/bin/python3 -I -B "$helper" channel 3<&0 4>&1 >/dev/null 2>&1; } 5>&2 2>/dev/null && status=0 || status=$?
  [ "$status" -ne 3 ] || refuse "the project is only given to the restoration, by a channel of its own"
  [ "$status" -eq 0 ] || refuse "the capture did not start: confirm its script and Python 3 on this host"
fi
if [ "$mode" = project ]; then
  ask /usr/bin/python3 -I -B "$helper" volume "$@" 9>&-
  literal=${answer%%"$newline"*}
  answer=${answer#*"$newline"}
else
  ask /usr/bin/python3 -I -B "$helper" "$@" 9>&-
fi
render=$answer

# From here on, the same project comes from the render. The names stay; the files and the .env of the
# folder, which could change, are left out.
left=$(($# - 4))
shift 4
set -- "$@" "$docker" "$address" "$context" compose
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
  printf '%s' "$render" | "$@"
}

# An incomplete render can still look like a project. Check its outline before the JSON reading,
# but leave the values of image scalars (including YAML quoting) to Compose.
section=
entry=
names=$newline
imaged=$newline
volume=
IFS=$newline
for line in $render; do
  case $line in
    services: | volumes:) section=${line%:} ;;
    [!\ ]*) section= ;;
    '  '[!\ ]*)
      entry=${line#  }
      entry=${entry%:}
      [ "$section" != services ] || names="$names$entry$newline"
      ;;
    '    image: '?*)
      [ "$section" != services ] || imaged="$imaged$entry present$newline"
      ;;
    '    name: '*)
      [ "$section/$entry" != volumes/postgres-data ] || volume=${line#'    name: '}
      ;;
  esac
done
unset IFS

# Leaves the only image of a service in $image, or nothing.
image_of() {
  image=
  case $images in
    *"$newline$1 "*"$newline$1 "*) return ;;
    *"$newline$1 "*)
      image=${images#*"$newline$1 "}
      image=${image%%"$newline"*}
      ;;
  esac
}
# Whether the last answer names the image of each of these services, one in each line and in any order.
# Each service takes one line out, and none may be left: one image less does not make up for another one
# more. A service without an image names none: a blank line would pass for it. The last line may come
# without its line break.
names_images() {
  others=$newline${answer%"$newline"}$newline
  for service; do
    image_of "$service"
    [ -n "$image" ] || return 1
    case $others in
      *"$newline$image$newline"*)
        others=${others%%"$newline$image$newline"*}$newline${others#*"$newline$image$newline"}
        ;;
      *) return 1 ;;
    esac
  done
  [ "$others" = "$newline" ]
}

# An answer that was cut may end well too.
for service in $PROJECT; do
  case $names in
    *"$newline$service$newline"*) ;;
    *) refuse "the Compose file rendered without every service" ;;
  esac
done
for service in $services; do
  case $imaged in
    *"$newline$service "*"$newline$service "*) ;;
    *"$newline$service "*) continue ;;
  esac
  refuse "the Compose file rendered without every service and its image"
done
[ -n "$volume" ] || refuse "the Compose file rendered without the volume of the database"
# A variable of the shell, or signoz.env, changes the project and not what the unit takes from the file.
[ "$mode" != project ] || [ "$volume" = "$literal" ] ||
  refuse "the volume of the project is not the one that portfolio.env names"

# The JSON of the same frozen input proves the mount and binds each service to its actual scalar.
# Keep the independent --images readings below, including the full list for project.
# shellcheck disable=SC2086
ask feed /usr/bin/python3 -I -B "$helper" mount "$mode" $services -- $PROJECT -- "$@" 9>&-
images=$newline${answer#*"$newline"}
answer=${answer%%"$newline"*}
helper=
[ "$answer" = "$volume" ] ||
  refuse "the volume that the database mounts is not the one that the project declares"

if [ "$mode" = project ]; then
  # A text that was cut may have every service and the volume, and only a reader of YAML sees it. So Compose
  # reads this same text again, and names the image of every service: the ones of the jobs alone could
  # bring the ones that they depend on.
  ask feed "$@" --profile '*' config --images 9>&-
  # shellcheck disable=SC2086
  names_images $PROJECT || refuse "Compose did not name an image for each service"
  printf '%s\n%s' "$volume" "$render" >&9 || refuse "the project did not get whole to the restoration"
  exit 0
fi

# Everything is read before the first image is looked at. The names of the services have no spaces.
# shellcheck disable=SC2086
ask feed "$@" config --images $services 9>&-
# shellcheck disable=SC2086
names_images $services || refuse "Compose did not name an image for each service"
ask feed "$@" config --images postgres 9>&-
names_images postgres || refuse "Compose did not name an image for the database"
database=$image

if [ "$mode" = prepare ]; then
  pulled=$newline
  for service in $services; do
    image_of "$service"
    case $pulled in
      *"$newline$image$newline"*) continue ;;
    esac
    "$docker" --context "$context" image pull -- "$image" >/dev/null 2>&1 ||
      refuse "the image of $service could not be downloaded: check the registry and the pinned image"
    pulled="$pulled$image$newline"
  done
fi

# One line for each digest and label, and a last one that proves that nothing was cut. JSON keeps a
# value with a line break in its own line.
FACTS='{{range .RepoDigests}}digest:{{json .}}{{"\n"}}{{end}}{{range $name, $value := .Config.Labels}}label:{{json $name}}:{{json $value}}{{"\n"}}{{end}}end'

# Names the service in a refusal, and not the reference, which is whatever the file has in its place.
check() {
  service=$1
  reference=$2
  IFS=/
  for segment in ${reference%%@*}; do
    if [ "${segment%%:*}" = portfolio-web-test-content ]; then
      refuse "the image of $service is the image with test content"
    fi
  done
  digest=${reference##*@sha256:}
  case $digest in
    "$reference" | *[!0-9a-f]*) refuse "the image of $service is not pinned by digest" ;;
  esac
  [ "${#digest}" -eq 64 ] || refuse "the image of $service is not pinned by digest"

  facts=$("$docker" --context "$context" image inspect --format "$FACTS" "$reference" 2>&1 9>&-) ||
    case $facts in
      *"No such image"*) refuse "the image of $service is not on this machine: download it first" ;;
      *) refuse "the image of $service could not be read" ;;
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
  [ -n "$complete" ] || refuse "the image of $service could not be read"
  [ -n "$found" ] || refuse "the image of $service does not have the digest of its reference"
  [ -z "$mark" ] || refuse "the image of $service has test content (label $mark)"
}

# Some services share one.
checked=$newline
for service in $services; do
  image_of "$service"
  case $checked in
    *"$newline$image$newline"*) continue ;;
  esac
  check "$service" "$image"
  checked="$checked$image$newline"
  unset IFS
done
[ "$mode" = admit ] || exit 0
printf '%s\n%s\n%s' "$volume" "$database" "$render" >&9 || refuse "the project did not get whole to the start"

#!/bin/sh
# Entrypoint of every PostgreSQL container on a Portfolio volume (Spec 004, 8.2, T41/T44). The lock is
# held by the server process until it ends: the kernel releases it after a crash or kill, and the file
# stays with the last holder for the refusal message. Without it, another server could start on the same
# files in a different PID namespace. It runs as root, as the image entrypoint does.
set -eu
lock=/var/lib/postgresql/.portfolio-database.lock
if ! exec 9>>"$lock"; then
  echo "postgres volume: cannot open $lock for the lock" >&2
  exit 1
fi
if ! flock -n 9; then
  holder=$(cat "$lock" 2>/dev/null || true)
  echo "postgres volume: already in use by ${holder:-another container}" >&2
  exit 1
fi
# Truncate the file of the previous holder while its inode is locked, and write the holder through 9.
: > "$lock"
printf 'container %s\n' "$(hostname)" >&9
[ "$#" -gt 0 ] || set -- postgres
exec /usr/local/bin/docker-entrypoint.sh "$@"

#!/usr/bin/env sh
# Fails when the Drizzle schema differs from the committed migrations.
# Generation runs against a temporary copy, never writes to the working tree and has no terminal
# to prompt on, so an ambiguous rename fails instead of waiting for input.
set -eu

cd "$(dirname "$0")/.."
workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

cp -R migrations "$workdir/migrations"
# drizzle-kit resolves `out` relative to the package, so pass a relative path to the copy.
out="$(realpath --relative-to=. "$workdir/migrations")"
drizzle-kit check </dev/null
DRIZZLE_OUT="$out" timeout 120 drizzle-kit generate </dev/null >"$workdir/generate.log" 2>&1 || {
  cat "$workdir/generate.log" >&2
  exit 1
}
if grep -q "Error" "$workdir/generate.log"; then
  cat "$workdir/generate.log" >&2
  exit 1
fi

if ! diff -r migrations "$workdir/migrations" >/dev/null; then
  echo "The Drizzle schema has changes without a committed migration. Run pnpm db:generate." >&2
  diff -r migrations "$workdir/migrations" >&2 || true
  exit 1
fi
echo "Migrations match the schema."

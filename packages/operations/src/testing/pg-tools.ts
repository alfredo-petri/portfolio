import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const DEFAULT_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"

const script = (root: string, name: string, body: string): string => {
  const path = join(root, name)
  writeFileSync(path, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 })
  chmodSync(path, 0o700)
  return path
}

// Integration tests use the real PostgreSQL 18 tools through Docker: the host has no pg_dump.
export const createPgToolWrappers = (): {
  directory: string
  pgDump: string
  pgRestore: string
  cleanup: () => void
} => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-ops-pg-tools-"))
  const image = process.env.PORTFOLIO_BACKUP_POSTGRES_IMAGE ?? DEFAULT_IMAGE
  const pgDump = script(
    directory,
    "pg_dump",
    `: "\${PORTFOLIO_DOCKER_CONTEXT:?PORTFOLIO_DOCKER_CONTEXT is required}"
if [ -n "\${PGSSLMODE:-}" ]; then
  exec docker --context "$PORTFOLIO_DOCKER_CONTEXT" run --rm --network host -e PGPASSWORD -e PGSSLMODE "${image}" pg_dump "$@"
fi
exec docker --context "$PORTFOLIO_DOCKER_CONTEXT" run --rm --network host -e PGPASSWORD "${image}" pg_dump "$@"`
  )
  const pgRestore = script(
    directory,
    "pg_restore",
    `: "\${PORTFOLIO_DOCKER_CONTEXT:?PORTFOLIO_DOCKER_CONTEXT is required}"
if [ "$1" = "--list" ] && [ -f "$2" ]; then
  directory="$(dirname "$2")"
  file="$(basename "$2")"
  exec docker --context "$PORTFOLIO_DOCKER_CONTEXT" run --rm -v "$directory:/work:ro" "${image}" pg_restore --list "/work/$file"
fi
exec docker --context "$PORTFOLIO_DOCKER_CONTEXT" run --rm "${image}" pg_restore "$@"`
  )
  return {
    directory,
    pgDump,
    pgRestore,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  }
}

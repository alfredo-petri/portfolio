// Deploys one release package with production dependencies only, pruning TypeScript and links
// outside the package. Used by the Docker build stages and shared with host tests (Spec 004, T26).
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"

import { deployIntoTemporaryWorkspace, RUNTIME_PACKAGES } from "./packaging-runtime.mts"

const args = process.argv.slice(2)
const valueOf = (name: string): string => {
  const index = args.indexOf(name)
  const value = index >= 0 ? args[index + 1] : undefined
  if (!value) throw new Error(`--${name.slice(2)} is required`)
  return value
}

const packageName = valueOf("--package")
const target = resolve(valueOf("--target"))
const sandbox = resolve(`${target}-staging`)
mkdirSync(sandbox, { recursive: true })
await deployIntoTemporaryWorkspace(
  sandbox,
  [[packageName, target]],
  [...RUNTIME_PACKAGES, "apps/web"]
)
process.stdout.write(`${packageName} deployed to ${target}\n`)

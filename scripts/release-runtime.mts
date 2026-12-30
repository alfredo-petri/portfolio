// Deploys one release package with production dependencies only, pruning TypeScript and links
// outside the package. Used by the Docker build stages and shared with host tests (Spec 004, T26).
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"

import { deployIntoTemporaryWorkspace, RUNTIME_PACKAGES } from "./packaging-runtime.mts"
import { parseOptions } from "./release-descriptor.mts"

const args = parseOptions(process.argv.slice(2), ["package", "target"])
const valueOf = (name: string): string => {
  const value = args.get(name)
  if (!value) throw new Error(`--${name} is required`)
  return value
}

const packageName = valueOf("package")
const target = resolve(valueOf("target"))
const sandbox = resolve(`${target}-staging`)
mkdirSync(sandbox, { recursive: true })
await deployIntoTemporaryWorkspace(
  sandbox,
  [[packageName, target]],
  [...RUNTIME_PACKAGES, "apps/web"]
)
process.stdout.write(`${packageName} deployed to ${target}\n`)

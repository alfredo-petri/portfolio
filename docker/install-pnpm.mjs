// Installs the pinned pnpm release from the npm registry tarball with an integrity check,
// without invoking alternative package managers (Spec 004, 4.1/T03).
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"

const VERSION = "11.8.0"
const TARBALL = "https://registry.npmjs.org/pnpm/-/pnpm-11.8.0.tgz"
const INTEGRITY =
  "sha512-wfXnxMskHI8XS3Q4UdgvQrgCMkr8iw8Ra5atsVqgZmSUjd42lgo7oQebpbSyndAUATW5S1tfUmNZIknWjlVfJg=="
const DESTINATION = "/usr/local/lib/node_modules/pnpm"
const ARCHIVE = "/tmp/pnpm.tgz"

const response = await fetch(TARBALL)
if (!response.ok) throw new Error(`could not download pnpm ${VERSION}: HTTP ${response.status}`)
const bytes = Buffer.from(await response.arrayBuffer())
const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`
if (actual !== INTEGRITY) throw new Error("pnpm tarball integrity mismatch")
writeFileSync(ARCHIVE, bytes)
rmSync(DESTINATION, { recursive: true, force: true })
mkdirSync(DESTINATION, { recursive: true })
execFileSync("tar", ["-xzf", ARCHIVE, "--strip-components=1", "-C", DESTINATION])
chmodSync(`${DESTINATION}/bin/pnpm.mjs`, 0o755)
rmSync("/usr/local/bin/pnpm", { force: true })
symlinkSync(`${DESTINATION}/bin/pnpm.mjs`, "/usr/local/bin/pnpm")
rmSync(ARCHIVE, { force: true })

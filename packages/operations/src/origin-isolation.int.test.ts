import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const IMAGE =
  "postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774"
const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const NODE_BIN = process.execPath
const LIBATOMIC = "/usr/lib/x86_64-linux-gnu/libatomic.so.1"
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const docker = (args: readonly string[], timeout = 120_000) => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (!context) throw new Error("PORTFOLIO_DOCKER_CONTEXT is required for the bind mount test")
  const env = { ...process.env }
  delete env.DOCKER_HOST
  return spawnSync("docker", ["--context", context, ...args], {
    encoding: "utf8",
    env,
    timeout,
  })
}

describe("isolated origin bind mount protection (Spec 004, 8.2, T41)", () => {
  it(
    "refuses a bind mount of the active database at registration and discard without deleting data",
    { timeout: 120_000 },
    () => {
      expect(existsSync(LIBATOMIC)).toBe(true)
      const root = mkdtempSync(join(tmpdir(), "portfolio-origin-bind-"))
      roots.push(root)
      const script = join(root, "check.mts")
      writeFileSync(
        script,
        `import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import {
  discardIsolatedOrigin,
  originStatePath,
  registerIsolatedOrigin,
} from "file:///work/packages/operations/src/origin-isolation.ts"
const phase = process.argv[2]
const active = "/run-test/active-parent/active"
const state = "/run-test/state"
const originRegister = "/run-test/origin-register"
const originParent = "/run-test/origin-parent"
const originDiscard = "/run-test/origin-discard"
const clock = (instant: string) => ({ now: async () => new Date(instant) })
if (phase === "register") {
  mkdirSync(active, { recursive: true })
  mkdirSync(state, { recursive: true })
  writeFileSync(active + "/active-data", "active")
  let refused = 0
  for (const [originId, targetPath] of [
    ["bind-register", originRegister],
    ["bind-parent", originParent],
  ] as const) {
    try {
      await registerIsolatedOrigin({
        directory: state,
        originId,
        targetPath,
        activeTargetPath: active,
        clock: clock("2026-12-24T10:00:00.000Z"),
      })
    } catch (error) {
      if (String(error).includes("active database")) refused += 1
    }
  }
  if (refused !== 2 || existsSync(originStatePath(state))) {
    throw new Error("registration was not refused for active directory or ancestor")
  }
  mkdirSync(originDiscard, { recursive: true })
  writeFileSync(originDiscard + "/origin-data", "origin")
  await registerIsolatedOrigin({
    directory: state,
    originId: "bind-discard",
    targetPath: originDiscard,
    activeTargetPath: active,
    clock: clock("2026-12-24T10:00:00.000Z"),
  })
  console.log("REGISTER_OK")
} else if (phase === "discard") {
  const result = await discardIsolatedOrigin({
    directory: state,
    originId: "bind-discard",
    clock: clock("2027-01-02T10:00:00.000Z"),
    activeTargetPath: active,
    confirmation: {
      kind: "origin-discard",
      originId: "bind-discard",
      owner: "Synthetic Owner",
      confirmedAt: "2027-01-02T09:00:00.000Z",
    },
  })
  if (result.discarded !== false || result.reason !== "target_is_active_database") {
    throw new Error("discard was not refused: " + JSON.stringify(result))
  }
  if (!existsSync(active + "/active-data")) throw new Error("active database data was deleted")
  if (!existsSync(originDiscard + "/active-data")) throw new Error("bind mounted data was deleted")
  console.log("DISCARD_OK")
} else {
  throw new Error("unknown phase")
}
`,
        { mode: 0o600 }
      )
      const base = [
        "run",
        "--rm",
        "--privileged",
        "-v",
        `${ROOT}:/work:ro`,
        "-v",
        `${root}:/run-test:rw`,
        "-v",
        `${NODE_BIN}:/usr/local/bin/node:ro`,
        "-v",
        `${LIBATOMIC}:${LIBATOMIC}:ro`,
      ]
      const register = docker([
        ...base,
        IMAGE,
        "sh",
        "-c",
        "mkdir -p /run-test/state /run-test/active-parent/active /run-test/origin-register /run-test/origin-parent /run-test/origin-discard && mount --bind /run-test/active-parent/active /run-test/origin-register && mount --bind /run-test/active-parent /run-test/origin-parent; node --conditions=development /run-test/check.mts register; status=$?; find /run-test -type d -exec chmod 0777 {} +; exit $status",
      ])
      expect(register.status, `${register.stderr}\n${register.stdout}`).toBe(0)
      expect(register.stdout).toContain("REGISTER_OK")
      const discard = docker([
        ...base,
        IMAGE,
        "sh",
        "-c",
        "mount --bind /run-test/active-parent/active /run-test/origin-discard; node --conditions=development /run-test/check.mts discard; status=$?; find /run-test -type d -exec chmod 0777 {} +; exit $status",
      ])
      expect(discard.status, `${discard.stderr}\n${discard.stdout}`).toBe(0)
      expect(discard.stdout).toContain("DISCARD_OK")
    }
  )
})

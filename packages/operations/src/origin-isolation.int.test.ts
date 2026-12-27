import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { DOCKER_DEADLINE, removeContainers } from "./testing/processes.ts"

const IMAGE =
  "postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774"
const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const LIBATOMIC = "/usr/lib/x86_64-linux-gnu/libatomic.so.1"
const TEST = `portfolio.test=origin-isolation-${randomUUID()}`

type Result = {
  name: string
  phase: "register" | "recover" | "discard" | "race"
  outcome: string
  intact: boolean
  stateWritten?: boolean
  originRestored?: boolean
  leftovers?: string[]
}

// Mounts happen only inside one disposable container without network. Its data lives in an
// anonymous volume that --rm deletes; the repository is mounted read-only.
const runContainer = (): Result[] => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (!context) throw new Error("PORTFOLIO_DOCKER_CONTEXT is required for the bind mount test")
  const env = { ...process.env }
  delete env.DOCKER_HOST
  const result = spawnSync(
    "docker",
    [
      "--context",
      context,
      "run",
      "--rm",
      "--label",
      TEST,
      "--privileged",
      "--network",
      "none",
      "-v",
      "/data",
      "-v",
      `${ROOT}:/work:ro`,
      "-v",
      `${process.execPath}:/usr/local/bin/node:ro`,
      "-v",
      `${LIBATOMIC}:${LIBATOMIC}:ro`,
      IMAGE,
      "node",
      "--conditions=development",
      "/work/packages/operations/src/testing/origin-isolation-container.ts",
    ],
    { encoding: "utf8", env, ...DOCKER_DEADLINE, timeout: 240_000 }
  )
  expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
  return result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Result)
}

const ACTIVE = "origin target is the active database"
const MOUNT = "origin target contains or shares a mount"

// Each alias is refused at registration, recovery and discard, with every byte preserved.
const aliases: ReadonlyArray<readonly [string, string, string]> = [
  ["active-is-bind-of-origin-subdirectory", ACTIVE, "target_is_active_database"],
  ["active-mounted-inside-origin", ACTIVE, "target_is_active_database"],
  ["origin-is-bind-of-active-descendant", ACTIVE, "target_is_active_database"],
  ["origin-is-bind-of-active", ACTIVE, "target_is_active_database"],
  ["origin-is-bind-of-active-ancestor", ACTIVE, "target_is_active_database"],
  ["active-submount-is-bind-of-origin-subdirectory", ACTIVE, "target_is_active_database"],
  ["active-tablespace-link-into-origin", ACTIVE, "target_is_active_database"],
  ["active-tablespace-link-to-bind-of-origin-subdirectory", ACTIVE, "target_is_active_database"],
  ["active-file-hard-linked-into-origin", ACTIVE, "target_is_active_database"],
  ["covered-mount-inside-origin", ACTIVE, "target_is_active_database"],
  [
    "active-is-overlay-with-layer-inside-origin",
    "origin target isolation cannot be verified",
    "target_isolation_unverifiable",
  ],
  ["unrelated-mount-inside-origin", MOUNT, "target_contains_mount"],
  ["unrelated-file-mounted-inside-origin", MOUNT, "target_contains_mount"],
  ["origin-is-a-mount-point", MOUNT, "target_contains_mount"],
  [
    "state-directory-is-bind-of-origin-subdirectory",
    "origin target cannot contain the isolation state",
    "target_invalid",
  ],
]

describe("isolated origin protection with real mounts (Spec 004, 8.2, T41)", () => {
  let results: Result[] = []
  const find = (name: string, phase: Result["phase"]): Result => {
    const result = results.find((entry) => entry.name === name && entry.phase === phase)
    if (!result) throw new Error(`missing result: ${name} ${phase}`)
    return result
  }
  beforeAll(() => {
    expect(existsSync(LIBATOMIC)).toBe(true)
    results = runContainer()
  }, 300_000)
  afterAll(() => removeContainers(TEST))

  it.each(aliases)("refuses %s in every phase", (name, registration, refusal) => {
    expect(find(name, "register")).toMatchObject({
      outcome: registration,
      stateWritten: false,
      intact: true,
    })
    expect(find(name, "recover")).toMatchObject({ outcome: refusal, intact: true })
    expect(find(name, "discard")).toMatchObject({ outcome: refusal, intact: true })
  })

  it.each([
    ["race-active-bound-from-origin-after-rename", "active"],
    ["race-active-mounted-inside-origin-after-rename", "active"],
    ["race-active-linked-to-former-origin-name", "active"],
    ["race-active-mounted-inside-origin-during-removal", "MountCrossingError"],
  ])("stops %s and gives the origin its name back", (name, outcome) => {
    expect(find(name, "race")).toMatchObject({ outcome, originRestored: true, intact: true })
  })

  it("refuses an origin mounted by a process in another mount namespace", () => {
    expect(find("origin-mounted-in-another-namespace", "discard")).toMatchObject({
      outcome: "target_contains_mount",
      intact: true,
    })
  })

  it("does not trust a path that the kernel resolves differently", () => {
    expect(find("active-through-another-process-root", "discard").outcome).toBe("unverifiable")
  })

  it("still discards an isolated origin next to unrelated mounts, unlinking links without following them", () => {
    expect(find("legitimate", "discard")).toMatchObject({
      outcome: "discarded",
      intact: true,
      leftovers: ["active", "active-alias", "state", "unrelated"],
    })
  })

  it.each([
    ["swapped-paths-running", "origin target is in use"],
    ["swapped-paths-without-lock-file", "origin target is in use"],
    ["volume-mounted-elsewhere", "origin target is in use"],
    ["official-layout", "registered"],
  ])("registers only a stopped cluster that is not the active one: %s", (name, outcome) => {
    expect(find(name, "register").outcome).toBe(outcome)
  })

  it.each([
    ["origin-server-running", "target_in_use"],
    ["origin-server-killed", "target_in_use"],
    ["origin-volume-mounted-elsewhere", "target_in_use"],
    ["active-path-of-another-cluster", "active_target_mismatch"],
    ["origin-is-the-connected-cluster", "target_is_active_database"],
    ["active-server-not-visible", "active_server_not_visible"],
    // The parent directory belongs to root: the server user could only empty the origin.
    ["job-as-server-user", "target_not_removable"],
    ["job-as-server-user-with-sticky-directory", "target_not_removable"],
    ["job-as-root-without-capabilities", "target_isolation_unverifiable"],
  ])("leaves every byte of a real PostgreSQL 18 origin: %s", (name, outcome) => {
    expect(find(name, "discard")).toMatchObject({ outcome, intact: true })
  })

  it("refuses an origin with an immutable file, where the daemon can create one", () => {
    const immutable = results.find(({ name }) => name === "immutable-file")
    if (immutable)
      expect(immutable).toMatchObject({ outcome: "target_not_removable", intact: true })
  })

  it("removes the official layout with the minimal capabilities of the job", () => {
    expect(find("job-with-minimal-capabilities", "discard")).toMatchObject({
      outcome: "discarded",
      leftovers: [],
    })
  })
})

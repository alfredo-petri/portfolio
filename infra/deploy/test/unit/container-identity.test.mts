import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { isSameContainer, referenceTo } from "../../container-identity.mts"
import { ownedBy, ownsInstance, ownsOccupant } from "../../owned.mts"
import type { ServiceState, SlotRecord } from "../../state.mts"

const FULL = "deadbeefcafe".padEnd(64, "0")
const OTHER = "0123456789ab".padEnd(64, "f")
const NAME = "portfolio-p3o-web-b-g4"

const CASES: readonly (readonly [string, string, { id?: string; name: string }, boolean])[] = [
  ["the same name", NAME, { id: OTHER, name: NAME }, true],
  ["a name with something after it", NAME, { id: OTHER, name: `${NAME}-stray` }, false],
  [
    "a name that is the beginning of the recorded one",
    `${NAME}-x`,
    { id: OTHER, name: NAME },
    false,
  ],
  ["the full ID", FULL, { id: FULL, name: "portfolio-web-a-1" }, true],
  ["a short recorded ID", FULL.slice(0, 12), { id: FULL, name: "any" }, true],
  ["a short listed ID", FULL, { id: FULL.slice(0, 12), name: "any" }, true],
  ["another ID", FULL, { id: OTHER, name: "any" }, false],
  ["an ID that is too short to tell", FULL.slice(0, 11), { id: FULL, name: "any" }, false],
  [
    "a container named after the first digits of the ID",
    FULL,
    { id: OTHER, name: FULL.slice(0, 12) },
    false,
  ],
  ["a container named after the full ID", FULL, { id: OTHER, name: FULL }, false],
  ["a name of few hexadecimal digits", "cafe", { id: OTHER, name: "cafe" }, true],
  ["one whose ID starts with those digits", "deadbeef", { id: FULL, name: "any" }, false],
  [
    "a name with the form of an ID",
    FULL.slice(0, 12),
    { id: OTHER, name: FULL.slice(0, 12) },
    false,
  ],
  ["digits in upper case", FULL.slice(0, 12).toUpperCase(), { id: FULL, name: "any" }, false],
  ["more digits than an ID has", `${FULL}0`, { id: FULL, name: "any" }, false],
  ["a listed ID that is not one", FULL, { id: "", name: "any" }, false],
  ["an empty record", "", { id: FULL, name: "any" }, false],
  ["an empty record and an empty name", "", { name: "" }, false],
  ["two equal references without an ID", FULL, { name: FULL }, true],
  [
    "two references without an ID, one the beginning of the other",
    FULL,
    { name: FULL.slice(0, 12) },
    false,
  ],
]

describe("one container and what the state recorded", () => {
  for (const [name, recorded, container, same] of CASES) {
    it(`${same ? "matches" : "does not match"} ${name}`, () => {
      assert.equal(isSameContainer(recorded, container), same)
    })
  }

  it("decides alike for what may be signalled and for what occupies a slot", () => {
    const at = "2026-01-01T00:00:00.000Z"
    for (const [name, recorded, container, same] of CASES) {
      const record = (slot: "a" | "b"): SlotRecord => ({
        ...{ service: "web", slot, state: slot === "a" ? "active" : "retired", digest: null },
        ...{ generation: 1, containerId: slot === "a" ? recorded : null, updatedAt: at },
        retireAttempts: 0,
      })
      const state: ServiceState = { service: "web", slots: { a: record("a"), b: record("b") } }
      const { id: dockerId, name: containerId } = container
      const instance = { containerId, slot: "b", ...(dockerId ? { dockerId } : {}) } as const
      if (dockerId !== "") assert.equal(ownsInstance(ownedBy(state), instance), same, name)
      const occupant = { id: dockerId ?? "", name: containerId, managed: true, slot: "b" }
      if (dockerId !== undefined) assert.equal(ownsOccupant(ownedBy(state), occupant), same, name)
    }
  })

  it("refers to a listed container by what finds it again, also when its name looks like an ID", () => {
    for (const name of [NAME, "cafe", FULL.slice(0, 12), OTHER.slice(0, 12), OTHER]) {
      const container = { id: FULL, name }
      const reference = referenceTo(container)
      assert.equal(reference, [NAME, "cafe"].includes(name) ? name : FULL)
      assert.equal(isSameContainer(reference, container), true, name)
    }
  })

  // A prefix is how `web-b-stray` was once taken for `web-b`. None of these compares a container; a new
  // use belongs to the list only if that is also true for it.
  const OTHER_USES = [
    'label.endsWith(".generation")',
    "entry.startsWith(CANDIDATE_PREFIX)",
    'value.startsWith("/")',
    'target.startsWith("/")',
    'program?.startsWith("/")',
    'title.startsWith("nginx: master process")',
    'title.startsWith("nginx: worker process")',
    'arg.startsWith("-c")',
    'arg.startsWith("-p")',
    "entry.endsWith(`:${cgroup}`)",
    "sourcePath.startsWith(`${skip}/`)",
    'relativeCandidate.startsWith("..")',
    'entry.indexOf("=")',
    'SERVICE_VERSION.startsWith("9.")',
    'line.split("|")[2]?.startsWith(service)',
    'relativePath.startsWith("/test")',
    'path.endsWith(".mts")',
    'path.endsWith(".mjs")',
    'path.endsWith(".py")',
    'String(to).endsWith("-state.json")',
  ]
  it("is compared nowhere else by the beginning of its name or ID", () => {
    const root = join(import.meta.dirname, "../..")
    const files = ["", "test/helpers"].flatMap((directory) =>
      readdirSync(join(root, directory))
        .filter((name) => name.endsWith(".mts") && name !== "container-identity.mts")
        .map((name) => join(root, directory, name))
    )
    assert.ok(files.length > 25)
    for (const file of files) {
      const text = OTHER_USES.reduce(
        (rest, use) => rest.replaceAll(use, ""),
        readFileSync(file, "utf8")
      )
      const found = /.*(?:startsWith|endsWith|indexOf|lastIndexOf\(id|\.search)\(.*/.exec(text)
      assert.equal(found?.[0], undefined, file)
    }
  })
})

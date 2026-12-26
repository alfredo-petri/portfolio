import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import {
  CANDIDATE_PREFIX,
  createCandidateDirectory,
  removeCandidateDirectory,
  sweepCandidateDirectories,
} from "../../candidate.mts"

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const stateDirectory = () => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-candidate-"))
  chmodSync(root, 0o700)
  directories.push(root)
  return root
}

describe("the candidate directory of an operation", () => {
  it("is a new private directory under the state directory, and only its own identity is removed", () => {
    const state = stateDirectory()
    const first = createCandidateDirectory(state)
    const second = createCandidateDirectory(state)
    assert.notEqual(first.path, second.path)
    assert.equal(lstatSync(first.path).mode & 0o777, 0o700)
    assert.ok(first.path.startsWith(join(state, CANDIDATE_PREFIX)))
    writeFileSync(join(first.path, "nginx.conf"), "")
    assert.equal(removeCandidateDirectory(first), true)
    assert.equal(existsSync(first.path), false)
    assert.equal(existsSync(second.path), true)

    // Another directory with the same name is not what it created.
    const kept = join(state, `${CANDIDATE_PREFIX}replaced`)
    const owner = createCandidateDirectory(state)
    rmSync(owner.path, { recursive: true })
    mkdirSync(owner.path, { mode: 0o700 })
    writeFileSync(join(owner.path, "theirs"), "keep")
    assert.equal(removeCandidateDirectory(owner), false)
    assert.equal(existsSync(join(owner.path, "theirs")), true)
    rmSync(kept, { recursive: true, force: true })
  })

  it("sweeps what a dead operation left by its own prefix, owner and mode, and nothing else", () => {
    const state = stateDirectory()
    const dead = join(state, `${CANDIDATE_PREFIX}dead`)
    mkdirSync(dead, { mode: 0o700 })
    writeFileSync(join(dead, "nginx.conf"), "")
    const loose = join(state, `${CANDIDATE_PREFIX}loose`)
    mkdirSync(loose)
    chmodSync(loose, 0o755)
    const other = join(state, "other")
    mkdirSync(other, { mode: 0o700 })
    const target = join(state, "target")
    mkdirSync(target, { mode: 0o700 })
    writeFileSync(join(target, "keep"), "")
    const link = join(state, `${CANDIDATE_PREFIX}link`)
    symlinkSync(target, link)
    assert.deepEqual(sweepCandidateDirectories(state), [dead])
    for (const kept of [loose, other, target, link]) assert.ok(existsSync(kept))
    assert.ok(existsSync(join(target, "keep")))
  })
})

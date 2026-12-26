import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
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

    // Another directory with the same name is not what it created. The original stays alive under
    // another name, so the filesystem cannot reuse its inode.
    const owner = createCandidateDirectory(state)
    const moved = join(state, "moved-while-open")
    renameSync(owner.path, moved)
    mkdirSync(owner.path, { mode: 0o700 })
    writeFileSync(join(owner.path, "theirs"), "keep")
    assert.equal(removeCandidateDirectory(owner), false)
    assert.equal(existsSync(join(owner.path, "theirs")), true)
    assert.ok(existsSync(moved))
    rmSync(join(owner.path), { recursive: true, force: true })
    rmSync(moved, { recursive: true, force: true })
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
    assert.deepEqual(sweepCandidateDirectories(state), { removed: [dead], kept: [] })
    for (const kept of [loose, other, target, link]) assert.ok(existsSync(kept))
    assert.ok(existsSync(join(target, "keep")))
  })

  it("is absent only when nothing has its name, and never because nobody could look", () => {
    const state = stateDirectory()
    assert.deepEqual(sweepCandidateDirectories(join(state, "gone")), { removed: [], kept: [] })
    const own = createCandidateDirectory(state)
    try {
      // Listed, but nothing inside can be examined.
      chmodSync(state, 0o400)
      assert.equal(removeCandidateDirectory(own), false)
      assert.deepEqual(sweepCandidateDirectories(state), { removed: [], kept: [own.path] })
      chmodSync(state, 0)
      assert.deepEqual(sweepCandidateDirectories(state), { removed: [], kept: [state] })
      // Examined, but it cannot be removed.
      chmodSync(state, 0o500)
      assert.equal(removeCandidateDirectory(own), false)
      assert.deepEqual(sweepCandidateDirectories(state), { removed: [], kept: [own.path] })
    } finally {
      chmodSync(state, 0o700)
    }
    assert.equal(removeCandidateDirectory(own), true)
    assert.equal(removeCandidateDirectory(own), true, "it is gone")
  })
})

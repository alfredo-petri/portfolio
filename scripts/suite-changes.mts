// Which tests a change may affect. It is an approximation for the local commands; the CI always runs
// everything.
import { spawnSync } from "node:child_process"

import { git, reach, Repository } from "./suite-files.mts"
import { ROOT } from "./suite-projects.mts"

const list = (output: string): string[] => output.split("\0").filter(Boolean)

const ZERO_SHA = /^0+$/

export type PushRef = { local: string; localSha: string; remote: string; remoteSha: string }

export const parsePushRefs = (input: string): PushRef[] =>
  input
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [local = "", localSha = "", remote = "", remoteSha = ""] = line.split(/\s+/)
      return { local, localSha, remote, remoteSha }
    })

// What a push is sending, from the refs Git passes to the hook: only committed changes between the
// remote commit and the local commit (or from the main merge-base for a new branch). Never the
// worktree or HEAD of another branch.
export const changedFilesForPush = (input: string, base = "origin/main", root = ROOT): string[] => {
  const refs = parsePushRefs(input)
  if (refs.length === 0) throw new Error("pre-push received no refs on stdin")
  const changed = new Set<string>()
  for (const { localSha, remoteSha } of refs) {
    if (!localSha || ZERO_SHA.test(localSha)) continue
    const exists = spawnSync("git", ["cat-file", "-e", `${localSha}^{commit}`], { cwd: root })
    if (exists.status !== 0) throw new Error(`pre-push local commit ${localSha} is not available`)
    let from: string
    if (!remoteSha || ZERO_SHA.test(remoteSha)) {
      const baseExists = spawnSync("git", ["rev-parse", "--verify", base], { cwd: root })
      if (baseExists.status !== 0) throw new Error(`pre-push base ${base} is not available`)
      from = git(root, ["merge-base", base, localSha]).trim()
    } else {
      from = remoteSha
    }
    for (const file of list(git(root, ["diff", "--name-only", "-z", from, localSha]))) {
      changed.add(file)
    }
  }
  return [...changed].sort()
}

// Committed since the common ancestor, staged, unstaged and new files; for local test:changed.
export const changedFiles = (base: string, root = ROOT): string[] => {
  const ancestor = git(root, ["merge-base", base, "HEAD"]).trim()
  return [
    ...new Set([
      ...list(git(root, ["diff", "--name-only", "-z", ancestor])),
      ...list(git(root, ["ls-files", "-z", "--others", "--exclude-standard"])),
    ]),
  ].sort()
}

export const affectedTests = (
  changed: readonly string[],
  tests: readonly string[],
  root = ROOT
): string[] => {
  const repository = new Repository(root, changed)
  const users = new Map<string, string[]>()
  for (const file of repository.code()) {
    for (const target of repository.mentionsOf(file)) {
      users.set(target, [...(users.get(target) ?? []), file])
    }
  }
  const reached = reach(changed, (file) => users.get(file) ?? [])
  return tests.filter((file) => reached.has(file))
}

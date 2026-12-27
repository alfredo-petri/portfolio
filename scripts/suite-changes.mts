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
      const fields = line.split(/\s+/)
      if (fields.length !== 4) throw new Error(`malformed pre-push ref line: ${line}`)
      const [local = "", localSha = "", remote = "", remoteSha = ""] = fields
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
const isDocumentation = (file: string): boolean =>
  /(?:^|\/)(?:README|CHANGELOG|AGENTS|constitution)\.md$/.test(file) ||
  /^(?:docs|aicontext|specs|\.changeset)\//.test(file) ||
  /\.(?:md|mdx)$/i.test(file)

export type PushCheckout = { changed: string[]; deletedRefs: number }

// The pre-push hook runs type-check, the repository map and the tests in the worktree. Before any
// of those commands, prove that every non-deletion pushed commit has exactly the checkout tree and
// that the worktree is clean for the files relevant to those tools. Documentation outside the
// pushed change is harmless; staged, unstaged, deleted or untracked relevant files are refused with
// guidance instead of testing a mixture of commit and worktree.
export const verifyPushCheckout = (
  input: string,
  base = "origin/main",
  root = ROOT
): PushCheckout => {
  const refs = parsePushRefs(input)
  if (refs.length === 0) throw new Error("pre-push received no refs on stdin")
  const headTree = git(root, ["rev-parse", "HEAD^{tree}"]).trim()
  let deletedRefs = 0
  for (const ref of refs) {
    if (!ref.local || !ref.remote || ref.local === "(delete)" || ZERO_SHA.test(ref.localSha)) {
      if (!ref.remote) throw new Error(`malformed pre-push ref line: ${JSON.stringify(ref)}`)
      deletedRefs += 1
      continue
    }
    if (!/^[0-9a-f]{40}$/.test(ref.localSha)) {
      throw new Error(`pre-push local SHA ${ref.localSha} is invalid`)
    }
    const exists = spawnSync("git", ["cat-file", "-e", `${ref.localSha}^{commit}`], { cwd: root })
    if (exists.status !== 0) {
      throw new Error(`pre-push local commit ${ref.localSha} is not available`)
    }
    const tree = git(root, ["rev-parse", `${ref.localSha}^{tree}`]).trim()
    if (tree !== headTree) {
      throw new Error(
        `Refusing pre-push: ${ref.local} pushes tree ${tree}, but checkout HEAD has tree ${headTree}. Checkout the pushed commit (or push HEAD) and try again.`
      )
    }
  }
  const changed = changedFilesForPush(input, base, root)
  const dirty = list(
    git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"])
  )
    .map((entry) => entry.slice(3))
    .filter((file) => file.length > 0)
    .filter((file) => !isDocumentation(file) || changed.includes(file))
  if (dirty.length > 0) {
    throw new Error(
      `Refusing pre-push: the worktree modifies relevant files (${dirty.slice(0, 8).join(", ")}${dirty.length > 8 ? ", …" : ""}). Commit, stash or clean them so types, map and affected tests run on the pushed tree.`
    )
  }
  return { changed, deletedRefs }
}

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

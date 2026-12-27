// Which tests a change may affect. It is an approximation for the local commands; the CI always runs
// everything.
import { git, reach, Repository } from "./suite-files.mts"
import { ROOT } from "./suite-projects.mts"

const list = (output: string): string[] => output.split("\0").filter(Boolean)

// Committed since the common ancestor, staged, unstaged and new files.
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
  const repository = new Repository(root)
  const users = new Map<string, string[]>()
  for (const file of repository.code()) {
    for (const target of repository.mentionsOf(file)) {
      users.set(target, [...(users.get(target) ?? []), file])
    }
  }
  const reached = reach(changed, (file) => users.get(file) ?? [])
  return tests.filter((file) => reached.has(file))
}

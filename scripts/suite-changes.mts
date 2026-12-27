// Which tests a change may affect, from what the files of the repository name in their string
// literals: imports, scripts that they start and files that they read. It is an approximation for
// the local commands; the CI always runs everything.
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, normalize, resolve } from "node:path"

import { ROOT } from "./suite-projects.mts"

const SOURCE = /\.(?:[cm]?[jt]sx?|astro)$/
const LITERAL = /["'`]([^"'`\s$]+)["'`]/g

const git = (root: string, args: readonly string[]): string => {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
  if (status !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
  return stdout
}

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

type Manifest = { name?: string; exports?: Record<string, string | Record<string, string>> }

const packageEntries = (files: ReadonlySet<string>, root: string): Map<string, string> => {
  const entries = new Map<string, string>()
  for (const file of files) {
    if (!/^(?:apps|packages)\/[^/]+\/package\.json$/.test(file)) continue
    const { name, exports = {} } = JSON.parse(readFileSync(resolve(root, file), "utf8")) as Manifest
    for (const [path, target] of Object.entries(exports)) {
      const source = typeof target === "string" ? target : target.development
      if (name && source) entries.set(join(name, path), join(dirname(file), source))
    }
  }
  return entries
}

export const affectedTests = (
  changed: readonly string[],
  tests: readonly string[],
  root = ROOT
): string[] => {
  const files = new Set(list(git(root, ["ls-files", "-z", "-c", "-o", "--exclude-standard"])))
  const entries = packageEntries(files, root)
  const resolveLiteral = (file: string, literal: string): string | undefined => {
    const entry = entries.get(literal)
    if (entry) return entry
    const candidates = literal.startsWith("@/")
      ? ["", ".ts", ".tsx", "/index.ts"].map((end) => `apps/web/src/${literal.slice(2)}${end}`)
      : [normalize(join(dirname(file), literal)), normalize(literal)]
    return candidates.find((candidate) => files.has(candidate))
  }
  const users = new Map<string, Set<string>>()
  for (const file of files) {
    if (!SOURCE.test(file)) continue
    let source: string
    try {
      source = readFileSync(resolve(root, file), "utf8")
    } catch {
      // Deleted, but still in the index.
      continue
    }
    for (const [, literal = ""] of source.matchAll(LITERAL)) {
      const target = resolveLiteral(file, literal)
      if (!target || target === file) continue
      const known = users.get(target)
      if (known) known.add(file)
      else users.set(target, new Set([file]))
    }
  }
  const reached = new Set(changed)
  for (const file of reached) for (const user of users.get(file) ?? []) reached.add(user)
  return tests.filter((file) => reached.has(file))
}

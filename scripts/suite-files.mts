// The files of the repository and what each one names: imports, scripts that it starts and files that
// it reads.
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, readFileSync, type Stats } from "node:fs"
import { dirname, isAbsolute, join, normalize, resolve } from "node:path"

export const git = (root: string, args: readonly string[]): string => {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
  if (status !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
  return stdout
}

const SOURCE = /\.(?:[cm]?[jt]sx?|astro)$/
const LITERAL = /["'`]([^"'`\s$]+)["'`]/g
// Imports that load something: the ones of types only disappear.
const IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s*)?["']([^"']+)["']|\b(?:import|require)\(\s*["']([^"']+)["']/g

export const modulesIn = (source: string): string[] =>
  [...source.matchAll(IMPORT)].map(([, first, second]) => first ?? second ?? "")

export type Found = Pick<Stats, "isDirectory" | "isFile" | "isSymbolicLink">
export type PathKind = "file" | "folder" | "missing" | "refused"

// What `file` is inside `root`, without following a link: each folder is looked at before what is in
// it. A link is refused, even one that stays inside, and so are a path that leaves `root` and what is
// neither a file nor a folder.
export const pathKind = (
  root: string,
  file: string,
  stat = (path: string): Found | undefined => lstatSync(path, { throwIfNoEntry: false })
): PathKind => {
  const parts = normalize(file).split("/")
  if (isAbsolute(file) || parts[0] === "..") return "refused"
  let path = root
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    const found = stat(path)
    if (found === undefined) return "missing"
    if (found.isSymbolicLink()) return "refused"
    if (index === parts.length - 1) {
      return found.isFile() ? "file" : found.isDirectory() ? "folder" : "refused"
    }
    if (!found.isDirectory()) return "missing"
  }
  return "missing"
}

// The pre-push turns this off, for the whole process, before it reads any source: a link may lead out
// of the repository. Its file is still listed, and counts as empty. The other commands and the CI
// read through links, as always.
let readsLinks = true
export const leaveLinksUnread = (): void => {
  readsLinks = false
}

type Manifest = { name?: string; exports?: Record<string, string | Record<string, string>> }

export class Repository {
  readonly root: string
  // Tracked and new files, so that one that nobody added to Git yet counts too.
  readonly files: ReadonlySet<string>
  // Paths that may no longer exist in the worktree, such as a dependency removed by this change.
  private readonly known: ReadonlySet<string>
  private entries: ReadonlyMap<string, string> | undefined
  private readonly sources = new Map<string, string>()

  constructor(root: string, extraFiles: Iterable<string> = []) {
    this.root = root
    const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    const exists = (file: string): boolean =>
      readsLinks ? existsSync(resolve(root, file)) : pathKind(root, file) !== "missing"
    this.files = new Set(listed.split("\0").filter((file) => file !== "" && exists(file)))
    this.known = new Set([...this.files, ...extraFiles])
  }

  // The file behind each name that a package of the workspace exports. Read only when a name is looked
  // for, so that importing the projects reads no file.
  private entryPoints(): ReadonlyMap<string, string> {
    if (this.entries !== undefined) return this.entries
    const entries = new Map<string, string>()
    for (const file of this.files) {
      if (!/^(?:apps|packages)\/[^/]+\/package\.json$/.test(file) || !this.readable(file)) continue
      const { name, exports = {} } = JSON.parse(this.source(file)) as Manifest
      for (const [path, target] of Object.entries(exports)) {
        const source = typeof target === "string" ? target : target.development
        if (name && source) entries.set(join(name, path), join(dirname(file), source))
      }
    }
    this.entries = entries
    return entries
  }

  private readable(file: string): boolean {
    return readsLinks || pathKind(this.root, file) === "file"
  }

  source(file: string): string {
    const known = this.sources.get(file)
    if (known !== undefined) return known
    const source = this.readable(file) ? readFileSync(resolve(this.root, file), "utf8") : ""
    this.sources.set(file, source)
    return source
  }

  code(): string[] {
    return [...this.files].filter((file) => SOURCE.test(file))
  }

  private locate(file: string, name: string): string | undefined {
    const entry = this.entryPoints().get(name)
    if (entry) return entry
    const bases = name.startsWith("@/")
      ? [`apps/web/src/${name.slice(2)}`]
      : [normalize(join(dirname(file), name)), normalize(name)]
    const candidates = bases.flatMap((base) =>
      ["", ".ts", ".tsx", "/index.ts"].map((end) => `${base}${end}`)
    )
    return candidates.find((candidate) => candidate !== file && this.known.has(candidate))
  }

  private named(file: string, pattern: RegExp): string[] {
    if (!SOURCE.test(file)) return []
    return [...this.source(file).matchAll(pattern)].flatMap(
      ([, first, second]) => this.locate(file, first ?? second ?? "") ?? []
    )
  }

  importsOf(file: string): string[] {
    return this.named(file, IMPORT)
  }

  mentionsOf(file: string): string[] {
    return this.named(file, LITERAL)
  }
}

// `start` and everything that `next` leads to.
export const reach = (
  start: Iterable<string>,
  next: (file: string) => Iterable<string>
): Set<string> => {
  const reached = new Set(start)
  for (const file of reached) for (const found of next(file)) reached.add(found)
  return reached
}

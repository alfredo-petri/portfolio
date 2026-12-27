// The files of the repository and what each one names: imports, scripts that it starts and files that
// it reads.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, normalize, resolve } from "node:path"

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

type Manifest = { name?: string; exports?: Record<string, string | Record<string, string>> }

export class Repository {
  readonly root: string
  // Tracked and new files, so that one that nobody added to Git yet counts too.
  readonly files: ReadonlySet<string>
  // Paths that may no longer exist in the worktree, such as a dependency removed by this change.
  private readonly known: ReadonlySet<string>
  private readonly entries = new Map<string, string>()
  private readonly sources = new Map<string, string>()

  constructor(root: string, extraFiles: Iterable<string> = []) {
    this.root = root
    const listed = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    this.files = new Set(
      listed.split("\0").filter((file) => file !== "" && existsSync(resolve(root, file)))
    )
    this.known = new Set([...this.files, ...extraFiles])
    for (const file of this.files) {
      if (!/^(?:apps|packages)\/[^/]+\/package\.json$/.test(file)) continue
      const { name, exports = {} } = JSON.parse(this.source(file)) as Manifest
      for (const [path, target] of Object.entries(exports)) {
        const source = typeof target === "string" ? target : target.development
        if (name && source) this.entries.set(join(name, path), join(dirname(file), source))
      }
    }
  }

  source(file: string): string {
    const known = this.sources.get(file)
    if (known !== undefined) return known
    const source = readFileSync(resolve(this.root, file), "utf8")
    this.sources.set(file, source)
    return source
  }

  code(): string[] {
    return [...this.files].filter((file) => SOURCE.test(file))
  }

  private locate(file: string, name: string): string | undefined {
    const entry = this.entries.get(name)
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

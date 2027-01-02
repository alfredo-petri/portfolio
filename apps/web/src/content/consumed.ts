import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import { closedError } from "./closed-error.ts"

export const sha256 = (bytes: string | Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex")

/**
 * Whether a text is the one of a hash. Half of a pair would be written as the character that stands for a lost
 * one, and have the hash of a file that really has it.
 */
const isOf = (text: unknown, hash: string): boolean =>
  typeof text === "string" && text.isWellFormed() && sha256(text) === hash

/** The files whose texts are not, byte by byte, the ones that were checked. */
export const differentFrom = <Name extends string>(
  checked: Readonly<Record<Name, string>>,
  texts: Readonly<Record<Name, unknown>>
): Name[] => (Object.keys(checked) as Name[]).filter((name) => !isOf(texts[name], checked[name]))

/**
 * The text of a file, or nothing. The error of the system has a path, so it stays here. Bytes that are not a
 * text cannot be read either: they would become a character that another file may really have, and both would
 * have the same hash.
 */
export const openText = (path: string): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
  } catch {
    return undefined
  }
}

/**
 * The text that a module of `?raw` has, or nothing when it has another form. The parser would quote what it
 * refuses, so its error stays here.
 */
export const rawModuleText = (code: string): string | undefined => {
  const [, literal] = /^export default (".*");?\s*$/s.exec(code) ?? []
  if (literal === undefined) return undefined
  try {
    const text: unknown = JSON.parse(literal)
    return typeof text === "string" ? text : undefined
  } catch {
    return undefined
  }
}

interface ScriptModule {
  readonly code: string
  readonly map: null
  readonly moduleType: "js"
}
/** The part of a Vite plugin that the check uses. */
export interface BuildPlugin {
  readonly name: string
  readonly apply: "build"
  readonly enforce: "pre"
  readonly resolveId: (source: string, importer: string | undefined) => string | undefined
  readonly load: (id: string) => ScriptModule | undefined
  readonly transform: (
    this: { readonly environment: { readonly name: string } },
    code: string,
    id: string
  ) => ScriptModule | undefined
  readonly buildApp: { readonly order: "post"; readonly handler: () => void }
}
/** The same check in the usual order, after the plugins that come first and the ones of Vite. */
export interface LaterPlugin {
  readonly name: string
  readonly apply: "build"
  readonly transform: (code: string, id: string) => ScriptModule | undefined
}

export interface ConsumedFiles<Name extends string> {
  /** Of the plugin. */
  readonly name: string
  /** Where the files are, with its last slash. */
  readonly folder: string
  /** The exact fixture directory; imports from it are not the mounted inputs. */
  readonly fixtureFolder: string
  /** The hash of each file that the configuration checked. */
  readonly checked: Readonly<Record<Name, string>>
  readonly names: readonly Name[]
  /** What the files are, as the messages say it. */
  readonly what: string
  /** What is said of one that no page may ask for in that way. */
  readonly strange: string
  /** Only the pages that are generated may have them, and no script that is delivered. */
  readonly onlyForPages?: true
}

/** A problem and its files, never what is in them. */
export const named = (problem: string, wrong: readonly string[]): string =>
  `${problem}: ${wrong.map((name) => `${name}.json`).join(", ")}`

const textModule = (text: string): ScriptModule => ({
  code: `export default ${JSON.stringify(text)}`,
  map: null,
  moduleType: "js",
})

/**
 * Compares the texts that the pages are built from with the files that the configuration checked, which were
 * read apart: one could change, or another one be served, between them.
 *
 * What is wrong is only told once every script is made, and before any page is: an error of a module would be
 * printed with its address, and one of its parser with a part of it. Until then, an empty text stands for it.
 * For the same reason the files are found and read here: one that went away has an address too.
 */
export const consumedFiles = <Name extends string>({
  name: plugin,
  folder,
  fixtureFolder,
  checked,
  names,
  what,
  strange,
  onlyForPages,
}: ConsumedFiles<Name>): { plugin: BuildPlugin; later: LaterPlugin } => {
  const seen = new Set<Name>()
  const refused = new Set<string>()
  const problems = new Set<string>()
  const rawIds = new Map(names.map((name) => [resolve(folder, `${name}.json?raw`), name] as const))
  const protectedFiles = new Set(
    names.flatMap((name) => [
      resolve(folder, `${name}.json`),
      resolve(fixtureFolder, `${name}.json`),
    ])
  )
  const nameOf = (id: string) => rawIds.get(id)
  const open = (name: Name) => openText(join(folder, `${name}.json`))
  const unread = (name: Name) => named(`The ${what} could not be read to build the pages`, [name])
  const problemOf = (code: string, id: string, environment: string): string | undefined => {
    const name = nameOf(id)
    if (!name) return strange
    if (onlyForPages && environment !== "prerender") {
      return named(`${what} are only for the generation of the pages`, [name])
    }
    // Another plugin may have loaded the module, even from bytes that are not a text: the file says it.
    const file = open(name)
    if (file === undefined) return unread(name)
    const text = rawModuleText(code)
    if (text === undefined || sha256(text) !== checked[name] || text !== file) {
      return named(`The pages were built from other ${what}`, [name])
    }
    seen.add(name)
    return undefined
  }
  return {
    plugin: {
      name: plugin,
      apply: "build",
      enforce: "pre",
      resolveId(source, importer) {
        if (!importer || !source.startsWith(".")) return undefined
        const id = resolve(dirname(importer.replace(/\?.*$/s, "")), source)
        return nameOf(id) && id
      },
      load(id) {
        const name = nameOf(id)
        if (!name) return undefined
        const text = open(name)
        if (text === undefined) problems.add(unread(name))
        return textModule(text ?? "")
      },
      transform(code, id) {
        if (!protectedFiles.has(id.split(/[?#]/, 1)[0] ?? "")) return undefined
        const problem = problemOf(code, id, this.environment.name)
        if (problem === undefined) return undefined
        problems.add(problem)
        refused.add(id)
        return textModule("")
      },
      buildApp: {
        order: "post",
        handler() {
          if (problems.size > 0) throw closedError([...problems].join("\n"))
          const left = names.filter((name) => !seen.has(name))
          if (left.length > 0) {
            throw closedError(named("The pages were built without reading", left))
          }
        },
      },
    },
    later: {
      name: `${plugin}-later`,
      apply: "build",
      transform(code, id) {
        const name = nameOf(id)
        // What was refused has no text left to compare.
        if (!name || refused.has(id) || isOf(rawModuleText(code), checked[name])) return undefined
        problems.add(named(`The pages were built from other ${what}`, [name]))
        refused.add(id)
        return textModule("")
      },
    },
  }
}

/** The part of a Vite plugin that the last check uses. */
export interface CheckPlugin {
  readonly name: string
  readonly enforce: "pre"
  readonly resolveId: (source: string, importer: string | undefined) => string | undefined
  readonly load: (
    this: { readonly environment: { readonly name: string; readonly mode: string } },
    id: string
  ) => { readonly code: string; readonly map: null } | undefined
}

export interface CheckedFiles<Name extends string> {
  /** Of the plugin. */
  readonly name: string
  /** The folder of the sources of the web. */
  readonly source: string
  /** The only module that uses the check, below that folder. */
  readonly user: string
  /** The file that the check takes the place of, which refuses everything, and what it exports. */
  readonly place: string
  readonly exported: string
  /** The hash of each file that the configuration checked. */
  readonly checked: Readonly<Record<Name, string>>
  /** In a script that is delivered, which cannot have the hashes: it has no text, or the checks above are enough. */
  readonly elsewhere: "refused" | "unchecked"
}

/**
 * Checks the texts where they are used. A later plugin may write a module again after `consumedFiles` saw it,
 * and keep its values, so the pages compare what they really have. The hashes belong to one configuration, and
 * only go to the script that makes the pages, which is not delivered.
 */
export const checkedFiles = <Name extends string>({
  name: plugin,
  source: root,
  user,
  place,
  exported,
  checked,
  elsewhere,
}: CheckedFiles<Name>): { plugin: CheckPlugin } => {
  const check = `\0${plugin}`
  const unchecked = `export const ${exported} = () => []\n`
  const sourceFor = ({ name, mode }: { name: string; mode: string }): string => {
    // Without a build, a file may change while its page is open, and nothing is delivered.
    if (mode === "dev") return unchecked
    if (mode === "build" && name === "prerender") {
      return [
        `import { differentFrom } from ${JSON.stringify(join(root, "content/consumed.ts"))}`,
        `export const ${exported} = (texts) => differentFrom(${JSON.stringify(checked)}, texts)`,
        "",
      ].join("\n")
    }
    if (mode === "build" && elsewhere === "unchecked") return unchecked
    return `export const ${exported} = () => ${JSON.stringify(Object.keys(checked))}\n`
  }
  return {
    plugin: {
      name: plugin,
      enforce: "pre",
      resolveId(source, importer) {
        const from = importer?.replace(/\?.*$/s, "")
        if (from !== join(root, user) || !source.startsWith(".")) return undefined
        return resolve(dirname(from), source) === join(root, place) ? check : undefined
      },
      load(id) {
        return id === check ? { code: sourceFor(this.environment), map: null } : undefined
      },
    },
  }
}

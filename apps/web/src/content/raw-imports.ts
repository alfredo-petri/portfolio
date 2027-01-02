import { resolve } from "node:path"

import ts from "typescript"

import { closedError } from "./closed-error.ts"
import { named } from "./consumed.ts"
import { CONTENT_FILES } from "./origin.ts"

type BuildContext = { readonly environment: { readonly name: string } }
type ImportContext = BuildContext & {
  readonly resolve: (
    source: string,
    importer: string
  ) => Promise<{ readonly id: string; readonly external?: unknown } | null>
}
type Module = {
  readonly id: string
  readonly code: string | null
  readonly importedIds: readonly string[]
}
type Inputs<Name extends string> = {
  namespace: string
  folder: string
  consumer: string
  names: readonly Name[]
  binding: (name: Name) => string
  refusal: string
  checkEveryEnvironment?: true
}

/** Build-only proof of the default bindings; loading the canonical files elsewhere is not enough. */
export const rawImports = <Name extends string>({
  namespace,
  folder,
  consumer,
  names,
  binding,
  refusal,
  checkEveryEnvironment,
}: Inputs<Name>) => {
  const prefix = `portfolio-${namespace}-import`
  const refused = `virtual:${prefix}-refused`
  const empty = `\0${prefix}-refused`
  const requestOf = (name: Name) => `virtual:${prefix}:${name}`
  const canonical = (name: Name) => resolve(folder, `${name}.json?raw`)
  const wrong = new Set<Name>()
  const pinned = new Map<string, Set<Name>>()
  let sawPrerender = false

  const bindingsOf = (code: string) => {
    const file = ts.createSourceFile(consumer, code, ts.ScriptTarget.Latest)
    const imports = file.statements.filter(ts.isImportDeclaration)
    return names.map((name) => {
      const local = binding(name)
      const statement = imports.find(({ importClause }) => importClause?.name?.text === local)
      const source = statement?.moduleSpecifier
      const literal = source && ts.isStringLiteral(source) ? source : undefined
      const invalid = statement?.attributes !== undefined || statement?.importClause?.isTypeOnly
      return { name, file, literal, invalid }
    })
  }

  return {
    name: `${prefix}s`,
    apply: "build" as const,
    enforce: "post" as const,
    transform: {
      order: "post" as const,
      async handler(this: ImportContext, code: string, id: string) {
        if (id !== consumer) return
        const edits: { start: number; end: number; request: string }[] = []
        for (const { name, file, literal, invalid } of bindingsOf(code)) {
          const target = literal && !invalid ? await this.resolve(literal.text, id) : null
          const allowed = target?.id === canonical(name) && !target.external
          if (!allowed) wrong.add(name)
          if (literal) {
            edits.push({
              start: literal.getStart(file),
              end: literal.end,
              request: allowed ? requestOf(name) : refused,
            })
          }
        }
        // Pin the binding before linking. A refused edge never asks a loader for its bytes.
        let rewritten = code
        for (const { start, end, request } of edits.sort((a, b) => b.start - a.start)) {
          rewritten = rewritten.slice(0, start) + JSON.stringify(request) + rewritten.slice(end)
        }
        return { code: rewritten, map: null }
      },
    },
    resolveId: {
      order: "pre" as const,
      handler(this: BuildContext, source: string, importer: string | undefined) {
        if (importer !== consumer) return
        if (source === refused) return empty
        const name = names.find((one) => requestOf(one) === source)
        if (!name) return
        const environment = this.environment.name
        const resolved = pinned.get(environment) ?? new Set<Name>()
        resolved.add(name)
        pinned.set(environment, resolved)
        return canonical(name)
      },
    },
    load(id: string) {
      if (id !== empty) return undefined
      return { code: 'export default ""', map: null, moduleType: "js" as const }
    },
    moduleParsed(this: BuildContext, { id, code, importedIds }: Module) {
      const environment = this.environment.name
      if (id !== consumer || (environment !== "prerender" && !checkEveryEnvironment)) return
      if (environment === "prerender") sawPrerender = true
      const resolved = pinned.get(environment)
      // Rolldown supplies the final code and resolved imports before tree shaking.
      for (const { name, literal, invalid } of bindingsOf(code ?? "")) {
        if (
          invalid ||
          literal?.text !== requestOf(name) ||
          !resolved?.has(name) ||
          !importedIds.includes(canonical(name))
        ) {
          wrong.add(name)
        }
      }
    },
    buildApp: {
      order: "post" as const,
      handler() {
        const missing = names.filter((name) => !sawPrerender || wrong.has(name))
        if (missing.length > 0) throw closedError(named(refusal, missing))
      },
    },
  }
}

export const contentImports = (folder: string) =>
  rawImports({
    namespace: "content",
    folder,
    consumer: resolve(folder, "../src/content/index.ts"),
    names: CONTENT_FILES,
    binding: (name) => name,
    refusal: "The content was imported from another place or in another way",
    checkEveryEnvironment: true,
  })

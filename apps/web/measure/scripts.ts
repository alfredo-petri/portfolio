import ts from "typescript"

export interface ScriptTag {
  readonly type: string | null
  readonly language: string | null
  readonly nomodule: boolean
}

/** Every JavaScript MIME type of the HTML standard; a parameter after it makes it another type. */
const JAVASCRIPT_TYPES: ReadonlySet<string> = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
])

/**
 * How the browser runs a script element, or `null` for one that it only keeps, such as JSON-LD. The
 * same steps of the standard: an empty type is JavaScript, and a type of spaces is not. Chromium only
 * ignores spaces around a MIME type, not around `module`; a test compares this with what it runs.
 */
export const runsAs = ({ type, language, nomodule }: ScriptTag): "classic" | "module" | null => {
  const name =
    type === "" || (type === null && !language)
      ? "text/javascript"
      : type === null
        ? `text/${language ?? ""}`
        : type.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "")
  if (type?.toLowerCase() === "module") return "module"
  return JAVASCRIPT_TYPES.has(name.toLowerCase()) && !nomodule ? "classic" : null
}

/**
 * Whether the browser keeps a classic script for an event that it never tells, as the standard says of
 * the old `for` and `event`. It may still ask for its file, and says nothing of it.
 */
export const waitsForever = (target: string | null, event: string | null): boolean => {
  if (target === null || event === null) return false
  const name = (value: string) => value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "").toLowerCase()
  return name(target) !== "window" || !["onload", "onload()"].includes(name(event))
}

/**
 * The modules that have to arrive before this one runs. An `import()` may never happen. A bare name
 * is returned as it is: the browser finds nothing by it without an import map, which the site has not.
 */
export const staticImportsOf = (source: string, base: string): string[] =>
  ts
    .createSourceFile("module.js", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
    .statements.flatMap((statement) => {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return []
      const { moduleSpecifier } = statement
      if (!moduleSpecifier || !ts.isStringLiteral(moduleSpecifier)) return []
      const { text } = moduleSpecifier
      const isAddress = /^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(text)
      return [isAddress && URL.canParse(text, base) ? new URL(text, base).href : text]
    })

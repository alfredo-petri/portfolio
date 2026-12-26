// The host files whose variables fill in the Compose file. The units give them to Compose through the
// environment, which systemd reads, and the CLI through --env-file, which Compose reads. The two do not
// read every line alike: `$`, `\`, a comment after a value, `export` and a value over several lines
// give another value or an error. So only what both read alike is accepted, and nothing is guessed.
import { readFileSync } from "node:fs"

// Compose takes a leading `export` for the one of a shell.
const NAME = String.raw`(?!export\b)[A-Za-z_][A-Za-z0-9_]*`
// Without quotes, a # after a space starts a comment only for Compose.
const PLAIN = String.raw`(?![ \t'"])(?:(?![ \t]+#)[^\\$])*?`
// Compose takes \' for a quote that does not end the value.
const SINGLE = String.raw`'(?:[^'\\]|\\[^'\\])*'`
const DOUBLE = String.raw`"[^"\\$]*"`
const ASSIGNMENT = new RegExp(
  `^[ \\t]*(${NAME})[ \\t]*=(?![ \\t]+#)[ \\t]*(${SINGLE}|${DOUBLE}|${PLAIN})[ \\t]*$`
)
const IGNORED = /^[ \t]*(?:#.*)?$/
// systemd ignores the whole file for some of these, and Compose trims the spaces that are not ASCII.
const REFUSED = /[^\P{Cc}\t]|[^\S \t]|\uFFFD|\p{Noncharacter_Code_Point}/u

export type EnvFile = {
  readonly values: Readonly<Record<string, string>>
  // The first line that the units may read in another way. The others are still in `values`.
  readonly refusedLine?: number
}

export const parseEnvFile = (content: Buffer): EnvFile => {
  const values: Record<string, string> = Object.create(null) as Record<string, string>
  let refusedLine: number | undefined
  // Keeps a byte order mark, which only Compose skips, and marks invalid bytes with U+FFFD.
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(content)
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\r$/, "")
    const [, name, value = ""] = ASSIGNMENT.exec(line) ?? []
    if (REFUSED.test(line) || (name === undefined && !IGNORED.test(line))) refusedLine ??= index + 1
    else if (name !== undefined) values[name] = /^['"]/.test(value) ? value.slice(1, -1) : value
  }
  return { values, ...(refusedLine === undefined ? {} : { refusedLine }) }
}

// Undefined when the file does not exist. No message quotes a line, which may hold a secret.
export const readEnvFile = (path: string): EnvFile | undefined => {
  try {
    return parseEnvFile(readFileSync(path))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error"
    if (code === "ENOENT") return undefined
    throw new Error(`cannot read ${path}: ${code}`, { cause: error })
  }
}

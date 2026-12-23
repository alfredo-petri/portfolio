// Checks the Nginx configuration for duplicate server_name on the same listen and duplicate
// default_server on the same listen (spec 004, 3.1/9/T05/T25). Distinct server names on a shared
// listen are valid and preserved.

import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

interface ServerBlock {
  readonly listen: readonly ListenSpec[]
  readonly names: readonly string[]
}

interface ListenSpec {
  readonly key: string
  readonly defaultServer: boolean
}

const stripComments = (text: string): string =>
  text
    .split("\n")
    .map((line) => {
      let quote: string | undefined
      for (let index = 0; index < line.length; index++) {
        const char = line[index] ?? ""
        if (quote) {
          if (char === "\\") index++
          else if (char === quote) quote = undefined
        } else if (char === '"' || char === "'") {
          quote = char
        } else if (char === "#") {
          return line.slice(0, index)
        }
      }
      return line
    })
    .join("\n")

const tokens = (value: string): string[] => {
  const result: string[] = []
  let current = ""
  let quote: string | undefined
  for (let index = 0; index < value.length; index++) {
    const char = value[index] ?? ""
    if (quote) {
      if (char === "\\" && index + 1 < value.length) {
        current += value[++index]
      } else if (char === quote) {
        quote = undefined
      } else {
        current += char
      }
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (/\s/.test(char)) {
      if (current !== "") {
        result.push(current)
        current = ""
      }
    } else {
      current += char
    }
  }
  if (current !== "") result.push(current)
  return result
}

const normalizeListen = (directive: string): ListenSpec | undefined => {
  const parts = tokens(directive)
  const address = parts[0]
  if (!address || address.startsWith("unix:")) return undefined
  const defaultServer = parts.includes("default_server") || parts.includes("default")
  let key: string
  if (/^\d+$/.test(address)) key = `0.0.0.0:${address}`
  else if (address.startsWith("*:") && /^\*:\d+$/.test(address)) key = `0.0.0.0:${address.slice(2)}`
  else if (/^.*:\d+$/.test(address)) key = address
  else key = `${address}:80`
  return { key, defaultServer }
}

const serverBlocks = (text: string): ServerBlock[] => {
  const blocks: ServerBlock[] = []
  const pattern = /\bserver\s*\{/g
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    let index = match.index + match[0].length
    let depth = 1
    let quote: string | undefined
    const start = index
    for (; index < text.length && depth > 0; index++) {
      const char = text[index] ?? ""
      if (quote) {
        if (char === "\\") index++
        else if (char === quote) quote = undefined
      } else if (char === '"' || char === "'") {
        quote = char
      } else if (char === "{") {
        depth++
      } else if (char === "}") {
        depth--
      }
    }
    const body = text.slice(start, index - 1)
    const listen: ListenSpec[] = []
    for (const directive of body.matchAll(/\blisten\s+([^;]+);/g)) {
      const spec = normalizeListen(directive[1] ?? "")
      if (spec) listen.push(spec)
    }
    if (listen.length === 0) listen.push({ key: "0.0.0.0:80", defaultServer: false })
    const names: string[] = []
    for (const directive of body.matchAll(/\bserver_name\s+([^;]+);/g)) {
      names.push(...tokens(directive[1] ?? "").map((name) => name.toLowerCase()))
    }
    blocks.push({ listen, names })
  }
  return blocks
}

export const findDuplicateConflicts = (configText: string): string[] => {
  const conflicts: string[] = []
  const seenNames = new Map<string, number>()
  const defaults = new Map<string, number>()

  for (const block of serverBlocks(stripComments(configText))) {
    for (const listen of block.listen) {
      if (listen.defaultServer) {
        const count = (defaults.get(listen.key) ?? 0) + 1
        defaults.set(listen.key, count)
        if (count === 2) {
          conflicts.push(`duplicate default_server on listen ${listen.key}`)
        }
      }
      for (const name of block.names) {
        if (name === "" || name === "_") continue
        const key = `${listen.key}|${name}`
        const count = (seenNames.get(key) ?? 0) + 1
        seenNames.set(key, count)
        if (count === 2) {
          conflicts.push(`duplicate server_name "${name}" on listen ${listen.key}`)
        }
      }
    }
  }
  return conflicts
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const files = process.argv.slice(2)
  const config =
    files.length === 0
      ? readFileSync(0, "utf8")
      : files.map((file) => readFileSync(file, "utf8")).join("\n")
  const conflicts = findDuplicateConflicts(config)
  if (conflicts.length > 0) {
    for (const conflict of conflicts) console.error(conflict)
    process.exit(1)
  }
  console.log("Nginx configuration has no duplicate server_name/default_server conflicts.")
}

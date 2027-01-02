// Preloaded into the real CLIs by the tests (`node --import`). It writes down every PORTFOLIO_ or
// DATABASE_ variable and every path of the working directory that the process touches, so an input
// that is not in command-inputs.ts cannot appear unnoticed.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { isAbsolute, relative, sep } from "node:path"

const { RECORD_INPUTS_FILE: file, RECORD_INPUTS_ROOT: root } = process.env
const append = fs.appendFileSync
const seen = new Set<string>()
const record = (kind: string, name: string): void => {
  if (file === undefined || seen.has(`${kind}:${name}`)) return
  seen.add(`${kind}:${name}`)
  append(file, `${JSON.stringify({ argv: process.argv.slice(1), kind, name })}\n`, { mode: 0o600 })
}

process.env = new Proxy(process.env, {
  get: (target, name) => {
    if (typeof name === "string" && /^(PORTFOLIO|DATABASE)_/.test(name)) record("env", name)
    return Reflect.get(target, name) as unknown
  },
})

const watch = (kind: "read" | "write", path: unknown): void => {
  if (root === undefined || typeof path !== "string" || !isAbsolute(path)) return
  const inside = relative(root, path)
  if (inside === "" || inside.startsWith("..")) return
  record(kind, inside.split(sep)[0]!)
}
const wrap = (name: keyof typeof fs, kind: "read" | "write", paths = 1): void => {
  const original = fs[name] as (...args: unknown[]) => unknown
  const replaced = (...args: unknown[]): unknown => {
    for (const path of args.slice(0, paths)) watch(kind, path)
    return original(...args)
  }
  Object.assign(replaced, original)
  ;(fs as unknown as Record<string, unknown>)[name] = replaced
}
for (const name of ["readFileSync", "readdirSync", "openSync"] as const) wrap(name, "read")
for (const name of [
  "writeFileSync",
  "appendFileSync",
  "mkdirSync",
  "rmSync",
  "chmodSync",
] as const) {
  wrap(name, "write")
}
wrap("renameSync", "write", 2)
syncBuiltinESMExports()

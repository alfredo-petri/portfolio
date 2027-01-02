import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"

// Makes one use of a synchronous file function fail, for a path that ends as given. `at` counts the
// uses of that path from 1, and "all" fails every one.
export const withFault = async <T>(
  {
    method,
    code,
    path,
    at = "all",
  }: {
    method: "readFileSync" | "readdirSync" | "renameSync"
    code: string
    path: string
    at?: number | "all"
  },
  action: () => Promise<T> | T
): Promise<T> => {
  const functions = fs as unknown as Record<string, (...args: unknown[]) => unknown>
  const original = functions[method]!
  let uses = 0
  functions[method] = (...args) => {
    // What a rename puts in its place is the second argument.
    if (String(args[method === "renameSync" ? 1 : 0]).endsWith(path)) {
      uses += 1
      if (at === "all" || uses === at) {
        throw Object.assign(new Error(`${code}: synthetic error`), { code, syscall: method })
      }
    }
    return original(...args)
  }
  syncBuiltinESMExports()
  try {
    return await action()
  } finally {
    functions[method] = original
    syncBuiltinESMExports()
  }
}

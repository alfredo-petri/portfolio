import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  existsSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

const APP = resolve(import.meta.dirname, "../..")
const ROOT = resolve(APP, "../..")
const CACHE = join(APP, "node_modules/.cache")
mkdirSync(CACHE, { recursive: true })
const OUT = mkdtempSync(join(CACHE, "web-adapter-"))
const COMMIT = "a".repeat(40)
const OTHER_COMMIT = "b".repeat(40)
const VERSION = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }
).version
const ORIGIN = "https://alfredopetri.dev.br"
const BUILD_KEYS = [
  "WEB_ADAPTER",
  "VERCEL_ENV",
  "VERCEL_GIT_COMMIT_SHA",
  "GITHUB_SHA",
  "SERVICE_VERSION",
  "SERVICE_COMMIT_SHA",
  "PUBLIC_ORIGIN",
]

const build = (name: string, extraEnv: Record<string, string>): string => {
  const outDir = join(OUT, name)
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !BUILD_KEYS.includes(key))
  )
  execFileSync("pnpm", ["exec", "astro", "build", "--outDir", outDir], {
    cwd: APP,
    env: { ...base, ASTRO_TELEMETRY_DISABLED: "1", ...extraEnv },
    stdio: "pipe",
  })
  return outDir
}

const walk = (root: string): string[] => {
  const files: string[] = []
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) visit(path)
      else files.push(relative(root, path).split("\\").join("/"))
    }
  }
  visit(root)
  return files.sort()
}

let nodeOut: string
let staticOut: string

beforeAll(() => {
  staticOut = build("static-production", {
    VERCEL_ENV: "production",
    VERCEL_GIT_COMMIT_SHA: COMMIT,
  })
  // The Docker build receives only the explicit metadata contract; Vercel variables must not leak.
  nodeOut = build("node-production", {
    WEB_ADAPTER: "node",
    PUBLIC_ORIGIN: ORIGIN,
    SERVICE_VERSION: VERSION,
    SERVICE_COMMIT_SHA: COMMIT,
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_SHA: OTHER_COMMIT,
    GITHUB_SHA: OTHER_COMMIT,
  })
}, 180_000)

afterAll(() => rmSync(OUT, { recursive: true, force: true }))

describe("web build with WEB_ADAPTER=node", () => {
  it("emits dist/client and dist/server only when the flag is set", () => {
    expect(existsSync(join(nodeOut, "client", "index.html"))).toBe(true)
    expect(existsSync(join(nodeOut, "server", "entry.mjs"))).toBe(true)
    expect(existsSync(join(staticOut, "index.html"))).toBe(true)
    expect(existsSync(join(staticOut, "client"))).toBe(false)
    expect(existsSync(join(staticOut, "server"))).toBe(false)
  })

  it("renders equivalent HTML and hashed assets to the static production build", () => {
    const client = join(nodeOut, "client")
    const staticFiles = walk(staticOut).filter(
      (file) => file.endsWith(".html") || file.startsWith("_astro/") || file === "favicon.ico"
    )

    for (const file of staticFiles) {
      expect(readFileSync(join(client, file))).toEqual(readFileSync(join(staticOut, file)))
    }
  })

  it("uses only the explicit version and commit metadata in Docker builds", () => {
    const pages = ["index.html", "pt-br/index.html", "404.html"]
    for (const page of pages) {
      const html = readFileSync(join(nodeOut, "client", page), "utf8")
      expect(html).toContain(`name="version" content="${VERSION}+${COMMIT}"`)
      expect(html).not.toContain(OTHER_COMMIT)
    }
    for (const page of ["index.html", "pt-br/index.html"]) {
      const html = readFileSync(join(nodeOut, "client", page), "utf8")
      expect(html).not.toContain('name="robots"')
      expect(html).toContain(`<link rel="canonical" href="${ORIGIN}`)
    }
    expect(readFileSync(join(nodeOut, "client", "404.html"), "utf8")).toContain(
      '<meta name="robots" content="noindex">'
    )
  })
})

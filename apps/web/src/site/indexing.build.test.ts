import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { checkoutBuild } from "../test/checkout-build.ts"

const APP = resolve(import.meta.dirname, "../..")
// Inside the app: Astro moves build files with rename(), which fails across filesystems.
const CACHE = join(APP, "node_modules/.cache")
mkdirSync(CACHE, { recursive: true })
const OUT = mkdtempSync(join(CACHE, "web-indexing-"))

/** Real static builds, as Vercel runs them, with and without VERCEL_ENV=production (CA-07). */
const build = (name: string, env: Record<string, string>) => {
  const outDir = join(OUT, name)
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key !== "VERCEL_ENV" && key !== "NODE_ENV" && key !== "WEB_RUM"
    )
  )
  const own = checkoutBuild(outDir)
  execFileSync("pnpm", ["exec", "astro", ...own.args], {
    cwd: APP,
    env: { ...base, ASTRO_TELEMETRY_DISABLED: "1", ...env, ...own.env },
    stdio: "pipe",
  })
  return (file: string) => readFileSync(join(outDir, file), "utf8")
}

let production: (file: string) => string
let preview: (file: string) => string

beforeAll(() => {
  production = build("production", { VERCEL_ENV: "production" })
  preview = build("preview", { VERCEL_ENV: "preview" })
}, 120_000)

afterAll(() => rmSync(OUT, { recursive: true, force: true }))

describe("indexing in real builds (CA-07)", () => {
  it("lets production be crawled and points to the sitemap", () => {
    expect(production("robots.txt")).toBe(
      "User-agent: *\nAllow: /\n\nSitemap: https://alfredopetri.dev.br/sitemap-index.xml\n"
    )
    for (const page of ["index.html", "pt-br/index.html"]) {
      expect(production(page)).not.toContain('name="robots"')
    }
  })

  it("lists both languages with their alternates in the production sitemap", () => {
    const sitemap = production("sitemap-0.xml")
    for (const url of ["https://alfredopetri.dev.br/", "https://alfredopetri.dev.br/pt-br"]) {
      expect(sitemap).toContain(`<loc>${url}</loc>`)
    }
    expect(sitemap).toContain('hreflang="en" href="https://alfredopetri.dev.br/"')
    expect(sitemap).toContain('hreflang="pt-BR" href="https://alfredopetri.dev.br/pt-br"')
    expect(sitemap).not.toContain("404")
  })

  it("blocks crawling and marks every page noindex outside production", () => {
    expect(preview("robots.txt")).toBe("User-agent: *\nDisallow: /\n")
    for (const page of ["index.html", "pt-br/index.html", "404.html"]) {
      expect(preview(page)).toContain('<meta name="robots" content="noindex">')
    }
  })
})

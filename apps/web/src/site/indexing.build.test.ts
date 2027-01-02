import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { astroEnvironment, exitStatusOf } from "../test/app-copy.ts"
import { checkoutBuild } from "../test/checkout-build.ts"

const APP = resolve(import.meta.dirname, "../..")
// Inside the app: Astro moves build files with rename(), which fails across filesystems.
const CACHE = join(APP, "node_modules/.cache")
mkdirSync(CACHE, { recursive: true })
const OUT = mkdtempSync(join(CACHE, "web-indexing-"))

/** Real static builds, as Vercel runs them, with and without VERCEL_ENV=production (CA-07). */
const build = (name: string, env: Record<string, string>) => {
  const outDir = join(OUT, name)
  const own = checkoutBuild(outDir)
  // The command itself, and not pnpm, so that the limit ends the build.
  const result = spawnSync(join(APP, "node_modules/.bin/astro"), own.args, {
    cwd: APP,
    env: astroEnvironment({ ...env, ...own.env }),
    encoding: "utf8",
    timeout: 50_000,
    killSignal: "SIGKILL",
  })
  const status = exitStatusOf(result)
  // The output may quote the site, so a failure does not show it.
  if (status !== 0) throw new Error(`the ${name} build failed (exit ${status})`)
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
      // Only whether the page has it: a failure does not write the page.
      expect(production(page).includes('name="robots"'), page).toBe(false)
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
      expect(preview(page).includes('<meta name="robots" content="noindex">'), page).toBe(true)
    }
  })
})

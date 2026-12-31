import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import node from "@astrojs/node"
import react from "@astrojs/react"
import sitemap from "@astrojs/sitemap"
import tailwindcss from "@tailwindcss/vite"
import { CANONICAL_ORIGIN, isExactOrigin, isLoopbackHttpOrigin } from "@portfolio/runtime-config"
import type { AstroIntegration } from "astro"
import { defineConfig } from "astro/config"
import ts from "typescript"

import { content, files, pages } from "./src/content/index.ts"
import {
  assertContentSource,
  checkoutDigests,
  consumedContent,
  digestsOf,
} from "./src/content/origin.ts"
import { builtPagesProblems, missingContent } from "./src/content/pages.ts"
import { contentSource } from "./src/content/source.ts"
import testContent from "./src/content/test-content-digests.json"
import { type Equivalents, LOCALES } from "./src/i18n/routes.ts"
import { isRumEnabled } from "./src/rum/enabled.ts"
import { TEST_CONTENT_MARK } from "./src/server/content-mark.ts"
import { PAGES_FILE, serializePages } from "./src/server/pages.ts"

const adapter = process.env.WEB_ADAPTER
if (adapter !== undefined && adapter !== "node") {
  throw new Error('Invalid WEB_ADAPTER: only "node" enables the Node adapter')
}
const nodeAdapter = adapter === "node"
const rumEnabled = isRumEnabled(process.env)
const source = contentSource(process.env)
assertContentSource(source, files, {
  test: testContent,
  checkout: checkoutDigests(process.env),
})
const consumed = consumedContent(digestsOf(files))

const injectBrowserRum = (dir: URL): void => {
  if (!rumEnabled) return
  const transpile = (file: string): string => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8")
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        removeComments: true,
      },
    })
    if (compiled.diagnostics && compiled.diagnostics.length > 0) {
      throw new Error("Invalid browser RUM source")
    }
    return compiled.outputText
  }
  const contract = transpile("./src/rum/contract.ts").replace(/^export /gm, "")
  const client = transpile("./src/rum/rum-client.ts").replace(
    /^import\s*\{[\s\S]*?\}\s*from\s*"\.\/contract\.ts";?\s*/m,
    ""
  )
  const code = `${contract}\n${client}`
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 10)
  const fileName = `rum-client.${hash}.js`
  const root = fileURLToPath(dir)
  const clientRoot = existsSync(join(root, "index.html"))
    ? root
    : existsSync(join(root, "client", "index.html"))
      ? join(root, "client")
      : undefined
  if (!clientRoot) return
  const assets = join(clientRoot, "_astro")
  mkdirSync(assets, { recursive: true })
  writeFileSync(join(assets, fileName), code)
  const tag = `<script type="module" src="/_astro/${fileName}"></script>`
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) {
        if (path !== assets) visit(path)
        continue
      }
      if (!name.endsWith(".html")) continue
      const html = readFileSync(path, "utf8")
      const headEnd = html.indexOf("</head>")
      if (headEnd === -1 || html.includes(tag)) continue
      writeFileSync(path, `${html.slice(0, headEnd)}${tag}${html.slice(headEnd)}`)
    }
  }
  visit(clientRoot)
}

const browserRum = (): AstroIntegration => ({
  name: "portfolio-browser-rum",
  hooks: {
    "astro:build:done": ({ dir }) => injectBrowserRum(dir),
  },
})

/** Reports missing content, keeps the build equal to the registry and records it for the server. */
const publishedPages = (): AstroIntegration => {
  let serverDir: URL | undefined
  return {
    name: "portfolio-published-pages",
    hooks: {
      "astro:config:done": ({ config }) => {
        if (nodeAdapter) serverDir = config.build.server
      },
      "astro:build:done": ({ pages: built, logger }) => {
        consumed.assertComplete()
        const problems = builtPagesProblems(
          pages,
          built.map(({ pathname }) => pathname)
        )
        if (problems.length > 0) throw new Error(`Unexpected pages: ${problems.join("; ")}`)
        for (const line of missingContent(content)) logger.info(`no content in ${line}`)
        if (!serverDir) return
        writeFileSync(new URL(PAGES_FILE, serverDir), serializePages(pages))
        if (source === "test") writeFileSync(new URL(TEST_CONTENT_MARK, serverDir), "")
      },
    },
  }
}

const buildOrigin = (): string => {
  if (!nodeAdapter) return CANONICAL_ORIGIN
  const value = process.env.PUBLIC_ORIGIN
  if (
    !value ||
    !isExactOrigin(value) ||
    (value !== CANONICAL_ORIGIN && !isLoopbackHttpOrigin(value))
  ) {
    throw new Error(
      "Invalid PUBLIC_ORIGIN: the Node build requires the canonical HTTPS origin or an explicit loopback HTTP origin"
    )
  }
  return value
}

const site = buildOrigin()

/** The sitemap plugin only pairs equal paths, so the translations come from the registry (RX3). */
const sitemapLinks = (url: string): { url: string; lang: string }[] | undefined => {
  const path = new URL(url).pathname
  const equivalents = Object.values<Equivalents>(pages).find((versions) =>
    Object.values(versions).includes(path)
  )
  const links = LOCALES.flatMap((lang) => {
    const version = equivalents?.[lang]
    return version === undefined ? [] : [{ url: new URL(version, site).href, lang }]
  })
  return links.length > 1 ? links : undefined
}

export default defineConfig({
  site,
  output: "static",
  trailingSlash: "never",
  build: { format: "directory" },
  adapter: nodeAdapter ? node({ mode: "middleware" }) : undefined,
  ...(nodeAdapter ? { session: false } : {}),
  i18n: {
    defaultLocale: "en",
    locales: ["en", { path: "pt-br", codes: ["pt-BR"] }],
    routing: { prefixDefaultLocale: false },
  },
  integrations: [
    react(),
    browserRum(),
    publishedPages(),
    sitemap({
      serialize: (item) => ({ ...item, links: sitemapLinks(item.url) }),
      filter: (page) => !page.endsWith("/404") && !page.endsWith("/404/"),
    }),
  ],
  vite: { plugins: [tailwindcss(), consumed.plugin] },
})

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

import {
  assertContentSource,
  checkedContent,
  checkoutDigests,
  consumedContent,
  digestsOf,
  openContentFiles,
} from "./src/content/origin.ts"
import { builtPagesProblems, missingContent, sitePages } from "./src/content/pages.ts"
import { contentImports } from "./src/content/raw-imports.ts"
import { readContent } from "./src/content/read.ts"
import { contentSource } from "./src/content/source.ts"
import testContent from "./src/content/test-content-digests.json"
import { SITE_ADDRESSES, textLeaves } from "./src/content/text-matches.ts"
import { MESSAGES } from "./src/i18n/messages.ts"
import { type Equivalents, LOCALES, ROUTE_IDS } from "./src/i18n/routes.ts"
import { isRumEnabled } from "./src/rum/enabled.ts"
import { TEST_CONTENT_MARK } from "./src/server/content-mark.ts"
import { PAGES_FILE, serializePages } from "./src/server/pages.ts"
import {
  assertOutputFile,
  buildTraversal,
  viteTraversal,
  withOutputAccess,
} from "./src/site/build-traversal.ts"
import { addHeadScript } from "./src/site/html.ts"
import { guardSeoAssets } from "./src/site/seo-assets.ts"
import { finalSeoCheck } from "./src/site/seo-final.ts"
import { checkFinalSeo } from "./src/site/seo-final-integration.ts"
import { seoImports } from "./src/site/seo-imports.ts"
import {
  acceptedSeo,
  checkedSeo,
  checkoutSeoDigests,
  consumedSeo,
  openSeoFiles,
} from "./src/site/seo-origin.ts"
import { seoProblems } from "./src/site/seo-output.ts"
import { seoError } from "./src/site/seo-texts.ts"
import testSeo from "./src/site/test-seo-digests.json"

const adapter = process.env.WEB_ADAPTER
if (adapter !== undefined && adapter !== "node") {
  throw new Error('Invalid WEB_ADAPTER: only "node" enables the Node adapter')
}
const nodeAdapter = adapter === "node"
const rumEnabled = isRumEnabled(process.env)
const source = contentSource(process.env)
// By their bytes, and not as a module: Vite would replace what is not a text, and nobody would know.
const contentFolder = fileURLToPath(new URL("./content/", import.meta.url))
const files = openContentFiles(contentFolder)
const content = readContent(files, new Date())
const pages = sitePages(content)
assertContentSource(source, files, {
  test: testContent,
  checkout: checkoutDigests(process.env),
})
const contentDigests = digestsOf(files)
const consumed = consumedContent(contentFolder, contentDigests)
const contentPlugins = [
  contentImports(contentFolder),
  consumed.plugin,
  consumed.later,
  checkedContent(contentFolder, contentDigests).plugin,
]
const seoFolder = fileURLToPath(new URL("./seo/", import.meta.url))
const seo = acceptedSeo(source, openSeoFiles(seoFolder), {
  test: testSeo,
  checkout: checkoutSeoDigests(process.env),
})

const seoAssets = guardSeoAssets([seo.digests, testSeo], seo.texts, textLeaves(MESSAGES))
const seoPlugins = [
  seoImports(seoFolder),
  consumedSeo(seoFolder, seo.digests).plugin,
  checkedSeo(seoFolder, seo.digests).plugin,
  seoAssets.plugin,
]
const vitePaths = viteTraversal()
const worker = { plugins: () => [vitePaths.worker(), ...seoAssets.workerPlugins()] }

/** The folder of the public files, which is another one with the adapter. */
const clientRootOf = (root: string): string | undefined =>
  [root, join(root, "client")].find((folder) => existsSync(join(folder, "index.html")))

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
  const clientRoot = clientRootOf(fileURLToPath(dir))
  if (!clientRoot) return
  const assets = join(clientRoot, "_astro")
  mkdirSync(assets, { recursive: true })
  writeFileSync(join(assets, fileName), code)
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) {
        if (path !== assets) visit(path)
        continue
      }
      if (!name.endsWith(".html")) continue
      const page = addHeadScript(readFileSync(path, "utf8"), `/_astro/${fileName}`)
      if (page !== undefined) writeFileSync(path, page)
    }
  }
  visit(clientRoot)
}

const browserRum = (): AstroIntegration => ({
  name: "portfolio-browser-rum",
  hooks: {
    "astro:build:done": ({ dir }) => withOutputAccess(() => injectBrowserRum(dir)),
  },
})

/** Each page has the texts of its own language in its HTML, whatever it imported. */
const assertOwnSeo = (root: string): void => {
  const client = clientRootOf(root) ?? root
  const problems = ROUTE_IDS.flatMap((route) =>
    LOCALES.flatMap((locale) => {
      const path = pages[route][locale]
      if (path === undefined) return []
      const file = join(client, path, "index.html")
      assertOutputFile(file)
      const html = withOutputAccess(() => readFileSync(file, "utf8"))
      return seoProblems(html, seo.texts[locale], route, site).map(
        (problem) => `${path}: ${problem}`
      )
    })
  )
  if (problems.length > 0) {
    throw seoError(`Pages without their own SEO texts:\n  ${problems.join("\n  ")}`)
  }
}

/** Reports missing content, keeps the build equal to the registry and records it for the server. */
const publishedPages = (): AstroIntegration => {
  let serverDir: URL | undefined
  return {
    name: "portfolio-published-pages",
    hooks: {
      "astro:config:done": ({ config }) => {
        if (nodeAdapter) serverDir = config.build.server
      },
      "astro:build:done": ({ dir, pages: built, logger }) => {
        const problems = builtPagesProblems(
          pages,
          built.map(({ pathname }) => pathname)
        )
        if (problems.length > 0) throw new Error(`Unexpected pages: ${problems.join("; ")}`)
        assertOwnSeo(fileURLToPath(dir))
        for (const line of missingContent(content)) logger.info(`no content in ${line}`)
        if (!serverDir) return
        const pagesFile = new URL(PAGES_FILE, serverDir)
        const mark = source === "test" ? new URL(TEST_CONTENT_MARK, serverDir) : undefined
        assertOutputFile(pagesFile, true)
        if (mark) assertOutputFile(mark, true)
        withOutputAccess(() => {
          writeFileSync(pagesFile, serializePages(pages))
          if (mark) writeFileSync(mark, "")
        })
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
    buildTraversal(nodeAdapter, vitePaths.application),
    browserRum(),
    publishedPages(),
    sitemap({
      serialize: (item) => ({ ...item, links: sitemapLinks(item.url) }),
      filter: (page) => !page.endsWith("/404") && !page.endsWith("/404/"),
    }),
    checkFinalSeo(
      pages,
      finalSeoCheck({
        site,
        texts: seo.texts,
        digests: [seo.digests, testSeo],
        common: [...textLeaves(MESSAGES), ...textLeaves(content), ...SITE_ADDRESSES],
        notFoundTitles: LOCALES.map((locale) => MESSAGES[locale].notFound.title),
        theme: { en: MESSAGES.en.theme, "pt-BR": MESSAGES["pt-BR"].theme },
      }),
      nodeAdapter
    ),
  ],
  vite: { plugins: [tailwindcss(), ...contentPlugins, ...seoPlugins], worker },
})

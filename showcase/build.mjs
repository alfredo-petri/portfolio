// Temporary static pages of the Vercel deployment (spec 005, section 3). Runs after the Astro build
// and is removed when the Astro pages replace it.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { renderPage } from "./render.mjs"

const ORIGIN = "https://alfredopetri.dev.br"
const LOCALES = ["en", "pt-BR"]

/** Same paths as `apps/web/src/i18n/routes.ts`, without the blog. */
const ROUTES = {
  home: { en: "/", "pt-BR": "/pt-br" },
  about: { en: "/about", "pt-BR": "/pt-br/sobre" },
  experience: { en: "/experience", "pt-BR": "/pt-br/experiencia" },
  projects: { en: "/projects", "pt-BR": "/pt-br/projetos" },
  contact: { en: "/contact", "pt-BR": "/pt-br/contato" },
}

const SHOWCASE_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(SHOWCASE_DIR)

const absolute = (route) => new URL(route, ORIGIN).href

const sitemap = () => {
  const entries = Object.values(ROUTES).flatMap((routes) => {
    const links = LOCALES.map(
      (locale) =>
        `<xhtml:link rel="alternate" hreflang="${locale}" href="${absolute(routes[locale])}"/>`
    ).join("")
    return LOCALES.map((locale) => `<url><loc>${absolute(routes[locale])}</loc>${links}</url>`)
  })
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ' +
    `xmlns:xhtml="http://www.w3.org/1999/xhtml">${entries.join("")}</urlset>`
  )
}

/** Renders everything before the first write, so a refused page leaves `outDir` as it was. */
export const buildShowcase = (outDir, data, { version, preview }) => {
  const pages = Object.entries(ROUTES).flatMap(([page, routes]) =>
    LOCALES.map((locale) => {
      const route = routes[locale]
      if (data.pages?.[page]?.[locale]?.route !== route) {
        throw new Error(`Showcase page ${page} (${locale}) must have the route ${route}`)
      }
      const html = renderPage(data, page, locale, { version, preview })
      if (typeof html !== "string" || html === "") {
        throw new Error(`Showcase page ${page} (${locale}) has no HTML`)
      }
      return { file: join(outDir, route, "index.html"), html }
    })
  )
  for (const { file, html } of pages) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, html)
  }
  copyFileSync(join(SHOWCASE_DIR, "style.css"), join(outDir, "showcase.css"))
  writeFileSync(join(outDir, "sitemap-0.xml"), sitemap())
}

const main = () => {
  const outDir = join(ROOT, "apps/web/dist")
  if (!existsSync(join(outDir, "sitemap-index.xml"))) {
    throw new Error("The showcase needs the static Astro build in apps/web/dist")
  }
  const readJson = (file) => JSON.parse(readFileSync(file, "utf8"))
  const sha = process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GITHUB_SHA ?? "local"
  buildShowcase(outDir, readJson(join(SHOWCASE_DIR, "content.json")), {
    version: `${readJson(join(ROOT, "package.json")).version}+${sha}`,
    preview: process.env.VERCEL_ENV !== "production",
  })
}

const entry = process.argv[1]
if (entry && existsSync(entry) && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main()
}

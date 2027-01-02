// Temporary static pages of the Vercel deployment (spec 005, section 3). Runs after the Astro build
// and is removed when the Astro pages replace it.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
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

/**
 * Routes whose Astro page is shown in the versions of a pull request, in the place of the one from here. Each page
 * adds its own, one for each language. Production has all of these pages until they are replaced together.
 */
export const ASTRO_ROUTES = []

const SHOWCASE_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(SHOWCASE_DIR)

/** Same range as `apps/web/src/styles/fonts.ts`: covers English and Brazilian Portuguese. */
const LATIN =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"

/** Reads a Geist font from the Fontsource package of the web app, with the license it must carry. */
const readFont = (family, name) => {
  const { resolve } = createRequire(join(ROOT, "apps/web/package.json"))
  const read = (file) => {
    try {
      return readFileSync(resolve(`@fontsource-variable/${name}/${file}`))
    } catch (cause) {
      throw new Error(`Showcase font file ${name}/${file} is not installed`, { cause })
    }
  }
  const bytes = read(`files/${name}-latin-wght-normal.woff2`)
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 10)
  const url = `/fonts/${name}-latin-wght-normal.${hash}.woff2`
  // optional: a font that misses the first paint is not swapped in later, so text never shifts.
  const face =
    `@font-face{font-family:"${family}";font-style:normal;font-weight:100 900;` +
    `font-display:optional;src:url(${url}) format("woff2-variations");unicode-range:${LATIN}}\n`
  return { url, bytes, face, licenseUrl: `/fonts/${name}-LICENSE.txt`, license: read("LICENSE") }
}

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

/**
 * The listed routes that keep their Astro page. Only the `preview` of Vercel has them: any other environment, or none,
 * is as production. A wrong list stops them all, so that it is noticed before the merge.
 */
const keptRoutes = (outDir, routes, environment) => {
  const known = Object.values(ROUTES).flatMap((page) => Object.values(page))
  for (const [index, route] of routes.entries()) {
    if (!known.includes(route)) throw new Error(`The route ${route} is not one of the showcase`)
    if (routes.indexOf(route) !== index) throw new Error(`The route ${route} is listed twice`)
    if (!existsSync(join(outDir, route, "index.html"))) {
      throw new Error(`The route ${route} has no Astro page`)
    }
  }
  return environment === "preview" ? routes : []
}

/** Renders everything before the first write, so a refused page leaves `outDir` as it was. */
export const buildShowcase = (
  outDir,
  data,
  { version, preview, astroRoutes = [], environment = undefined }
) => {
  const kept = keptRoutes(outDir, astroRoutes, environment)
  const sans = readFont("Geist Variable", "geist")
  const fonts = [sans, readFont("Geist Mono Variable", "geist-mono")]
  const css =
    fonts.map(({ face }) => face).join("") + readFileSync(join(SHOWCASE_DIR, "style.css"), "utf8")
  const pages = Object.entries(ROUTES).flatMap(([page, routes]) =>
    LOCALES.map((locale) => {
      const route = routes[locale]
      if (data.pages?.[page]?.[locale]?.route !== route) {
        throw new Error(`Showcase page ${page} (${locale}) must have the route ${route}`)
      }
      const html = renderPage(data, page, locale, { version, preview, font: sans.url })
      if (typeof html !== "string" || html === "") {
        throw new Error(`Showcase page ${page} (${locale}) has no HTML`)
      }
      return { route, file: join(outDir, route, "index.html"), html }
    })
  )
  for (const { route, file, html } of pages) {
    if (kept.includes(route)) continue
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, html)
  }
  mkdirSync(join(outDir, "fonts"), { recursive: true })
  for (const { url, bytes, licenseUrl, license } of fonts) {
    writeFileSync(join(outDir, url), bytes)
    writeFileSync(join(outDir, licenseUrl), license)
  }
  writeFileSync(join(outDir, "showcase.css"), css)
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
    astroRoutes: ASTRO_ROUTES,
    environment: process.env.VERCEL_ENV,
  })
}

const entry = process.argv[1]
if (entry && existsSync(entry) && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main()
}

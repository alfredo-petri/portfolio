import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"

import { emptyContent, profileText } from "./content.ts"

const APP = resolve(import.meta.dirname, "../..")
const ROOT = resolve(APP, "../..")
const LOCAL_FOLDERS = ["node_modules", "dist", ".astro", "test-results", "playwright-report"]

export const writeContent = (app: string, files: Partial<ReturnType<typeof emptyContent>>) => {
  for (const [file, value] of Object.entries({ ...emptyContent(), ...files })) {
    writeFileSync(join(app, "content", `${file}.json`), JSON.stringify(value))
  }
}

/**
 * Links each installed package into a node_modules of the copy. Astro and Vite write their caches
 * there, so a link to the whole folder would give every copy the caches of the checkout.
 */
export const linkPackages = (app: string) => {
  const installed = join(APP, "node_modules")
  const own = join(app, "node_modules")
  mkdirSync(own)
  for (const name of readdirSync(installed)) {
    if (name.startsWith(".") && name !== ".bin") continue
    symlinkSync(join(installed, name), join(own, name))
  }
}

/** A copy of the app with other content, as the checkout itself has none (CA-04). */
export const copyApp = (
  target: string,
  files: Partial<ReturnType<typeof emptyContent>> = {}
): string => {
  const app = join(target, "apps", "web")
  rmSync(target, { recursive: true, force: true })
  mkdirSync(app, { recursive: true })
  cpSync(APP, app, {
    recursive: true,
    filter: (source) => !LOCAL_FOLDERS.includes(relative(APP, source).split("/")[0] ?? ""),
  })
  linkPackages(app)
  cpSync(join(ROOT, "package.json"), join(target, "package.json"))
  writeContent(app, files)
  return app
}

/** Writes `source` with one part replaced, so that a renamed part cannot pass unnoticed. */
export const derive = (source: string, target: string, from: string, to: string) => {
  const text = readFileSync(source, "utf8")
  if (!text.includes(from)) throw new Error(`${source} no longer has ${from}`)
  writeFileSync(target, text.replace(from, to))
}

/** Adds an English About page, which this slice does not have, from the home. */
export const addAboutPage = (app: string) => {
  const registry = join(app, "src/content/pages.ts")
  derive(registry, registry, 'RouteId[] = ["home"]', 'RouteId[] = ["home", "about"]')
  const pages = join(app, "src/pages")
  derive(
    join(pages, "index.astro"),
    join(pages, "about.astro"),
    'routeId="home"',
    'routeId="about"'
  )
}

export const biography = (locales: readonly string[]) => {
  const text = profileText({ biography: ["Example biography."] })
  return {
    profile: {
      en: locales.includes("en") ? text : null,
      "pt-BR": locales.includes("pt-BR") ? text : null,
    },
  }
}

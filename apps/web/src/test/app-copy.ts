import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join, relative, resolve } from "node:path"

import type { SiteSeo } from "../site/seo-texts.ts"
import { emptyContent, profileText } from "./content.ts"
import { inventedSeo, seoFilesOf } from "./seo.ts"

const APP = resolve(import.meta.dirname, "../..")
const ROOT = resolve(APP, "../..")
/** Only at the root of the app: the ones in `src` and `test` have nothing of the site. */
const SITE_FOLDERS = ["content", "seo"]
const GENERATED_FOLDERS = [
  "node_modules",
  "dist",
  ".astro",
  ".cache",
  ".vercel",
  ".yarn",
  "coverage",
  "test-results",
  "playwright-report",
]
/** The other names that .gitignore refuses at any depth. */
const LOCAL_FILE =
  /^\.env|^\.pnp(?:\.|$)|^\.DS_Store$|^(?:npm-debug|yarn-debug|yarn-error|\.pnpm-debug)\.log|\.(?:pem|tsbuildinfo)$/

/**
 * Copies an app without what is private, of the site or generated, which is never opened. Nor does it
 * take a link, which could lead there: the app has none.
 */
export const copySources = (source: string, target: string) => {
  const isTaken = (path: string): boolean => {
    const name = relative(source, path)
    if (name === "") return true
    const parts = name.split(/[\\/]/)
    return (
      !SITE_FOLDERS.includes(parts[0] ?? "") &&
      !parts.some((part) => GENERATED_FOLDERS.includes(part) || LOCAL_FILE.test(part)) &&
      !lstatSync(path).isSymbolicLink()
    )
  }
  cpSync(source, target, { recursive: true, filter: isTaken })
}

const writeContent = (app: string, files: Partial<ReturnType<typeof emptyContent>>) => {
  mkdirSync(join(app, "content"), { recursive: true })
  for (const [file, value] of Object.entries({ ...emptyContent(), ...files })) {
    writeFileSync(join(app, "content", `${file}.json`), JSON.stringify(value))
  }
}

const writeSeo = (app: string, seo: SiteSeo = inventedSeo()) => {
  mkdirSync(join(app, "seo"), { recursive: true })
  for (const [locale, text] of Object.entries(seoFilesOf(seo))) {
    writeFileSync(join(app, "seo", `${locale}.json`), text)
  }
}

/**
 * Links each installed package into a node_modules of the copy. Astro and Vite write their caches
 * there, so a link to the whole folder would give every copy the caches of the checkout.
 */
const linkPackages = (app: string) => {
  const installed = join(APP, "node_modules")
  const own = join(app, "node_modules")
  mkdirSync(own)
  for (const name of readdirSync(installed)) {
    if (name.startsWith(".") && name !== ".bin") continue
    const source = join(installed, name)
    const target = join(own, name)
    if (name.startsWith("@")) {
      mkdirSync(target)
      for (const packageName of readdirSync(source)) {
        symlinkSync(join(source, packageName), join(target, packageName))
      }
    } else {
      symlinkSync(source, target)
    }
  }
}

/** A copy of the app with other content and SEO texts: the ones of the checkout are of the site. */
export const copyApp = (
  target: string,
  files: Partial<ReturnType<typeof emptyContent>> = {},
  seo?: SiteSeo
): string => {
  const app = join(target, "apps", "web")
  rmSync(target, { recursive: true, force: true })
  mkdirSync(app, { recursive: true })
  copySources(APP, app)
  linkPackages(app)
  cpSync(join(ROOT, "package.json"), join(target, "package.json"))
  writeContent(app, files)
  writeSeo(app, seo)
  return app
}

// As in scripts/release-measure.mts, and with the WRITE_AGAIN of content.build.test.ts.
const BUILD_VARIABLE =
  /^(?:WEB_|VERCEL|SERVICE_)|^(?:PUBLIC_ORIGIN|GITHUB_SHA|NODE_ENV|WRITE_AGAIN|TEST_ASTRO_CACHE_DIR)$/
const COLOR_VARIABLE = /^(?:FORCE|NO)_COLOR$/

/** The environment of a command of Astro: what chooses the build is only what the test gives. */
export const astroEnvironment = (
  given: Readonly<Record<string, string | undefined>> = {},
  ambient: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv => {
  const hasColor = Object.keys(given).some((name) => COLOR_VARIABLE.test(name))
  const inherited = Object.entries(ambient).filter(
    ([name]) => !BUILD_VARIABLE.test(name) && !(hasColor && COLOR_VARIABLE.test(name))
  )
  return { ...Object.fromEntries(inherited), ASTRO_TELEMETRY_DISABLED: "1", ...given }
}

type CommandResult = {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly error?: Error
}

/**
 * The status of a command that ended by itself. Any other ending is an error, so that a test which
 * expects a refusal does not take it for one. It never says what the command wrote.
 */
export const exitStatusOf = ({ status, signal, error }: CommandResult): number => {
  const fail = (ending: string) => new Error(`the command gave no answer: ${ending}`)
  if (error) {
    const { code = "no code" } = error as NodeJS.ErrnoException
    throw fail(code === "ETIMEDOUT" ? "it passed its limit" : `it could not run (${code})`)
  }
  if (signal) throw fail(`it was ended by ${signal}`)
  if (status === null) throw fail("it has no status")
  return status
}

/** Writes `source` with one part replaced, so that a renamed part cannot pass unnoticed. */
export const derive = (source: string, target: string, from: string, to: string) => {
  const text = readFileSync(source, "utf8")
  if (!text.includes(from)) throw new Error(`${source} no longer has ${from}`)
  writeFileSync(target, text.replace(from, to))
}

/** Makes the English home show everything that the content files have, which no page does yet. */
export const showContent = (app: string) => {
  const page = join(app, "src/pages/index.astro")
  const [, script = "", body = ""] = readFileSync(page, "utf8").split("---\n")
  const shown = '<pre data-content="all">{JSON.stringify(content)}</pre>'
  writeFileSync(page, `---\nimport { content } from "@/content"\n${script}---\n${body}${shown}\n`)
}

/** Adds an English About page, which this slice does not have, from the home. */
export const addAboutPage = (app: string) => {
  const registry = join(app, "src/content/pages.ts")
  derive(registry, registry, 'RouteId[] = ["home"]', 'RouteId[] = ["home", "about"]')
  const pages = join(app, "src/pages")
  const about = join(pages, "about.astro")
  derive(join(pages, "index.astro"), about, 'routeId="home"', 'routeId="about"')
  // Its own texts: no page has the ones of the home, not even here.
  derive(about, about, "title={title}", 'title="Invented about title"')
  derive(about, about, "description={description}", 'description="Invented about description"')
  derive(about, about, "heading={heading}", 'heading="Invented about heading"')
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

import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  existsSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { t } from "../i18n/messages.ts"
import { LOCALES } from "../i18n/routes.ts"
import { readPages } from "../server/pages.ts"
import { astroEnvironment, copyApp, exitStatusOf } from "../test/app-copy.ts"
import { astroCacheOf, checkoutBuild } from "../test/checkout-build.ts"
import { unpublishedParts } from "../test/published.ts"
import { headingsOf, isNotFoundPage } from "../test/seo.ts"
import { discoveryFile } from "./discovery-files.ts"
import { allElements, parsePage } from "./html.ts"
import { openSeoFiles } from "./seo-origin.ts"
import { seoProblems } from "./seo-output.ts"
import { readSeo } from "./seo-texts.ts"

const APP = resolve(import.meta.dirname, "../..")
const ROOT = resolve(APP, "../..")
const CACHE = join(APP, "node_modules/.cache")
mkdirSync(CACHE, { recursive: true })
const OUT = mkdtempSync(join(CACHE, "web-adapter-"))
const CSS_TMP = mkdtempSync(join(tmpdir(), "web-css-"))
const COMMIT = "a".repeat(40)
const OTHER_COMMIT = "b".repeat(40)
const VERSION = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }
).version
const ORIGIN = "https://alfredopetri.dev.br"
const RELEASED_RUM_NOTE =
  "Add browser RUM behind the explicit `WEB_RUM=true` build flag. With the flag unset (the Vercel default), the static build keeps the same HTML, assets and CSS; Tailwind excludes `src/rum` and `apps/web/CHANGELOG.md` so release notes do not change the CSS. When enabled, the web build emits a hashed script that reads the version and commit from the page metadata and sends Web Vitals (LCP, INP, CLS) and JS errors to the same-origin RUM gateway (`POST /rum/v1/traces`) using the closed OTLP contract, with an ephemeral instance id, " +
  ["fix", "ed"].join("") +
  " route literals, SHA-256 error fingerprints and no `deployment.environment`, cookies, referrer, PII or CORS. The Playwright suite drives the real Node wrapper and RUM gateway in `production`, `preview` and `isolated` modes, runs Firefox and WebKit against a real HTTP server to verify the same-origin `Origin` header without cookie or referer, and measures the Home JavaScript budget with RUM enabled (102,945 B gzip). The browser script uses CORS mode on the same URL to preserve `Origin`, bounds error batches (20 spans, up to 3 sends), clamps timestamps to the D-059 window, checks `PerformanceObserver.supportedEntryTypes` and a prior visible state before sending CLS (background loads never shown send no CLS), uses CLS session windows, skips LCP on hidden loads and discards LCP entries after the first hidden (including records taken while hiding), and reports updated INP/CLS after returning to the tab; the P3s aggregation criterion uses the last `web_vital.value` per `service.instance.id` and metric.\n\nAlso apply the web wrapper review findings: only a missing file (including `ENAMETOOLONG`) answers 404 (other open or read errors answer 500 with `no-store`), raw `#` in the request target answers 400 without `Location`, `/_server-islands/*` answers the bilingual 404 on GET and POST, shutdown tests drain by events and pass the release file in both spawn branches (pending after 250 ms without it), descriptor checks poll until zero with a deadline on both client roots and a file larger than the socket buffer, aborts cover the 404 page, no TCP listener is asserted, a second process on the same socket exits with code 1 naming `WEB_SOCKET_PATH` while the first keeps serving, and test sockets stay in `tmpdir()`."
// Served by the Node wrapper at runtime from the same computed origin; static builds emit them.
const RUNTIME_GENERATED_FILES = ["robots.txt", "sitemap-0.xml", "sitemap-index.xml"] as const

/** The command itself, and not pnpm, so that the limit ends the build. */
const runBuild = (app: string, outDir: string, env: Record<string, string>, timeout: number) => {
  const own = app === APP ? checkoutBuild(outDir) : { args: ["build", "--outDir", outDir], env: {} }
  const result = spawnSync(join(app, "node_modules/.bin/astro"), own.args, {
    cwd: app,
    env: astroEnvironment({ ...env, ...own.env }),
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
  })
  return { status: exitStatusOf(result), stderr: result.stderr }
}

// These two build the checkout. Its output may quote the site, so a failure does not show it.
const build = (name: string, extraEnv: Record<string, string>, timeout = 30_000): string => {
  const outDir = join(OUT, name)
  const { status } = runBuild(APP, outDir, extraEnv, timeout)
  if (status !== 0) throw new Error(`the build ${name} failed (exit ${status})`)
  return outDir
}

const expectBuildRefusal = (name: string, extraEnv: Record<string, string>, problem: RegExp) => {
  const { status, stderr } = runBuild(APP, join(OUT, name), extraEnv, 25_000)
  expect(status).not.toBe(0)
  expect(problem.test(stderr), `says ${problem}`).toBe(true)
}

/** Whether a page has a text. A failure of these only says that, and never writes the page. */
const has = (file: string, text: string): boolean => readFileSync(file, "utf8").includes(text)
const sameBytes = (left: string, right: string): boolean =>
  readFileSync(left).equals(readFileSync(right))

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

const ADAPTERS: [string, Record<string, string>][] = [
  ["without the adapter", {}],
  ["with the adapter", { WEB_ADAPTER: "node", PUBLIC_ORIGIN: ORIGIN }],
]

/** Serves a static build over HTTP, on a loopback port that the system chooses, while `use` runs. */
const withPreview = async <T>(outDir: string, use: (origin: string) => Promise<T>): Promise<T> => {
  // Without --ignore-lock, Astro may leave the server behind as a process of its own.
  const args = ["preview", "--ignore-lock", "--outDir", outDir, "--host", "127.0.0.1"]
  const server = spawn(join(APP, "node_modules/.bin/astro"), [...args, "--port", "0"], {
    cwd: APP,
    env: astroEnvironment({ NO_COLOR: "1" }),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  })
  const closed = once(server, "close")
  try {
    const origin = await new Promise<string>((resolveOrigin, reject) => {
      let output = ""
      const read = (chunk: string) => {
        output += chunk
        const [found] = /http:\/\/127\.0\.0\.1:\d+(?=\/)/.exec(output) ?? []
        if (found) resolveOrigin(found)
      }
      server.stdout.setEncoding("utf8").on("data", read)
      server.stderr.setEncoding("utf8").on("data", read)
      server.once("error", reject)
      server.once("close", () => reject(new Error(`the preview ended early: ${output}`)))
      setTimeout(() => reject(new Error(`the preview gave no address: ${output}`)), 15_000).unref()
    })
    return await use(origin)
  } finally {
    // The whole group: the command of the package is a shell that starts Node.
    if (server.pid !== undefined && server.exitCode === null) process.kill(-server.pid, "SIGKILL")
    await closed
  }
}

const HTTP_PATHS = ["/", "/pt-br", "/blog", "/pt-br/blog"]

/** What a visitor gets, without following a redirect that could hide the first answer. */
const responsesOf = (outDir: string) =>
  withPreview(outDir, async (origin) => {
    const responses: [path: string, status: number, html: string][] = []
    for (const path of HTTP_PATHS) {
      const response = await fetch(new URL(path, origin), {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      })
      responses.push([path, response.status, await response.text()])
    }
    return responses
  })

/** The heading of the home of the checkout, only to compare: no failure may write it. */
const ownSeo = (locale: "en" | "pt-BR") => readSeo(openSeoFiles(join(APP, "seo")))[locale]
const ownHeading = (locale: "en" | "pt-BR"): string => ownSeo(locale).home.heading
const NOT_FOUND_TITLES = LOCALES.map((locale) => t(locale, "notFound.title"))

/**
 * Which page each answer is. The status says what it has to be: a 404 is told by the catalogs and a home by its
 * heading, so the same words in both change nothing.
 */
const answersOf = (responses: Awaited<ReturnType<typeof responsesOf>>, headingOf = ownHeading) =>
  Object.fromEntries(
    responses.map(([path, status, html]) => {
      const lang = /<html lang="([^"]+)"/.exec(html)?.[1]
      const headings = headingsOf(html, headingOf(lang === "pt-BR" ? "pt-BR" : "en"))
      const isHome = headings.length === 1 && headings[0] === "its own"
      const found = isHome ? "home" : "another page"
      const missing = isNotFoundPage(html, NOT_FOUND_TITLES) ? "not found" : "another page"
      return [path, { status, lang, page: status === 404 ? missing : found }]
    })
  )

const NOT_FOUND = { status: 404, lang: "en", page: "not found" }
const STATIC_ANSWERS = {
  "/": { status: 200, lang: "en", page: "home" },
  "/pt-br": { status: 200, lang: "pt-BR", page: "home" },
  "/blog": NOT_FOUND,
  "/pt-br/blog": NOT_FOUND,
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
    VERCEL: "1",
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_SHA: OTHER_COMMIT,
    GITHUB_SHA: OTHER_COMMIT,
  })
}, 180_000)

afterAll(() => {
  rmSync(OUT, { recursive: true, force: true })
  rmSync(CSS_TMP, { recursive: true, force: true })
})

describe("web build with WEB_ADAPTER=node", () => {
  it("emits dist/client and dist/server only when the flag is set", () => {
    expect(existsSync(join(nodeOut, "client", "index.html"))).toBe(true)
    expect(existsSync(join(nodeOut, "server", "entry.mjs"))).toBe(true)
    expect(existsSync(join(staticOut, "index.html"))).toBe(true)
    expect(existsSync(join(staticOut, "client"))).toBe(false)
    expect(existsSync(join(staticOut, "server"))).toBe(false)
  })

  it("keeps the cache of Astro next to each output, where no other build replaces it", () => {
    for (const out of [staticOut, nodeOut]) {
      expect(existsSync(join(astroCacheOf(out), "vite-sync")), out).toBe(true)
    }
  })

  it("matches the complete file list and bytes of the static production build", () => {
    const client = join(nodeOut, "client")
    const staticFiles = walk(staticOut)
    expect(walk(client)).toEqual(staticFiles)
    expect(staticFiles).toEqual(expect.arrayContaining([...RUNTIME_GENERATED_FILES]))
    for (const file of staticFiles) {
      expect(sameBytes(join(client, file), join(staticOut, file)), file).toBe(true)
    }
    // The last check of the build and the one of the image know these files by their bytes.
    const pages = readPages(join(nodeOut, "server"))
    for (const file of RUNTIME_GENERATED_FILES) {
      expect(readFileSync(join(staticOut, file), "utf8"), file).toBe(
        discoveryFile(file, ORIGIN, pages)
      )
    }
  })

  it("publishes only the homes and the not-found page while there is no content (CA-04, CA-05)", () => {
    const files = walk(staticOut)
    const pages = files.filter((file) => file.endsWith(".html"))
    expect(pages).toEqual(["404.html", "index.html", "pt-br/index.html"])
    expect(files).not.toContain("pages.json")
    for (const page of pages) {
      const html = readFileSync(join(staticOut, page), "utf8")
      // By the elements and where they lead: a text of the site may mention any page. A failure here does
      // not write the page.
      const isPublished = (path: string) =>
        ["/", "/pt-br"].includes(path) || files.includes(path.slice(1))
      expect(unpublishedParts(html, ORIGIN, isPublished), page).toEqual([])
      expect(
        unpublishedParts(html, ORIGIN, () => false),
        page
      ).toContain("a href")
      expect(files.some((file) => file.includes("rum-client"))).toBe(false)
    }
    for (const [home, locale] of [
      ["index.html", "en"],
      ["pt-br/index.html", "pt-BR"],
    ] as const) {
      const html = readFileSync(join(staticOut, home), "utf8")
      const seo = ownSeo(locale)
      expect(headingsOf(html, seo.home.heading), home).toEqual(["its own"])
      expect(seoProblems(html, seo, "home", ORIGIN), home).toEqual([])
      const navs = allElements(parsePage(html)).filter(({ tagName }) => tagName === "nav")
      expect(navs.length, home).toBe(1)
    }
    const locations = readFileSync(join(staticOut, "sitemap-0.xml"), "utf8").match(/<loc>[^<]*/g)
    expect(locations).toEqual([`<loc>${ORIGIN}/`, `<loc>${ORIGIN}/pt-br`])
  })

  it("answers over HTTP with both homes and a real 404 where the blog will be", async () => {
    const responses = await responsesOf(staticOut)
    expect(answersOf(responses)).toEqual(STATIC_ANSWERS)
    // A home with the words of the 404 as its heading does not change which page the 404 is.
    const same = answersOf(responses, () => NOT_FOUND_TITLES[0] ?? "")
    expect([same["/blog"], same["/pt-br/blog"]]).toEqual([NOT_FOUND, NOT_FOUND])

    // The controls: the same build with a page that should not be there yet, and with a home as its 404.
    const wrong = join(OUT, "static-wrong-pages")
    cpSync(staticOut, wrong, { recursive: true })
    mkdirSync(join(wrong, "blog"))
    cpSync(join(wrong, "index.html"), join(wrong, "blog/index.html"))
    cpSync(join(wrong, "index.html"), join(wrong, "404.html"))
    expect(answersOf(await responsesOf(wrong))).toEqual({
      ...STATIC_ANSWERS,
      "/blog": STATIC_ANSWERS["/"],
      "/pt-br/blog": { ...NOT_FOUND, page: "another page" },
    })
  }, 60_000)

  it("records the published pages for the server, outside the public files (CA-17)", () => {
    expect(JSON.parse(readFileSync(join(nodeOut, "server", "pages.json"), "utf8"))).toEqual({
      home: { en: "/", "pt-BR": "/pt-br" },
      about: {},
      experience: {},
      projects: {},
      blog: {},
      contact: {},
    })
    expect(walk(join(nodeOut, "client"))).not.toContain("pages.json")
    // The image packages only these folders, so the server cannot depend on content/.
    const manifest = JSON.parse(readFileSync(join(APP, "package.json"), "utf8")) as {
      files: string[]
    }
    expect(manifest.files).toEqual(["dist"])
  })

  it("keeps the default CSS independent of the generated changelog and test files, and detects removal of the RUM exclusion", () => {
    const cssProbe = ["cursor", "progress"].join("-")
    const changelogProbe = ["snap", "proximity"].join("-")
    const releaseWords = `${["blo", "ck"].join("")} ${["fix", "ed"].join("")} ${changelogProbe}`
    const buildCssCopy = (
      name: string,
      mutate: (app: string) => void = () => {}
    ): { name: string; bytes: Buffer } => {
      const app = copyApp(join(CSS_TMP, name))
      writeFileSync(join(app, "src", "rum", "css-probe.ts"), `export const probe = "${cssProbe}"\n`)
      mutate(app)
      const out = join(CSS_TMP, `${name}-out`)
      const env = { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_SHA: COMMIT }
      const { status, stderr } = runBuild(app, out, env, 60_000)
      // All the texts of a copy are invented, so here the output can be shown.
      expect(status, stderr).toBe(0)
      const cssFiles = walk(out).filter((file) => file.endsWith(".css"))
      expect(cssFiles, name).toHaveLength(1)
      const cssFile = cssFiles[0]
      if (!cssFile) throw new Error("missing CSS asset")
      return {
        name: cssFile.slice(cssFile.indexOf("_astro/")),
        bytes: readFileSync(join(out, cssFile)),
      }
    }

    const base = buildCssCopy("base")
    const withoutTests = buildCssCopy("without-tests", (app) => {
      for (const folder of ["e2e", "e2e-content", "measure"]) {
        rmSync(join(app, folder), { recursive: true })
      }
      const removeTestFiles = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name)
          if (entry.isDirectory()) {
            removeTestFiles(path)
          } else if (/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
            rmSync(path)
          }
        }
      }
      removeTestFiles(join(app, "src"))
    })
    const classesOf = (css: string): Set<string> =>
      new Set([...css.matchAll(/\.([^{,]+)\{/g)].map((match) => match[1] ?? ""))
    const baseClasses = classesOf(base.bytes.toString("utf8"))
    const cleanClasses = classesOf(withoutTests.bytes.toString("utf8"))
    const testOnlyClasses = [...baseClasses].filter((name) => !cleanClasses.has(name)).sort()
    expect(testOnlyClasses).toEqual(["sepia", "table", "visible"])

    const generated = buildCssCopy("generated-changelog", (app) => {
      const changelog = readFileSync(join(app, "CHANGELOG.md"), "utf8")
      writeFileSync(
        join(app, "CHANGELOG.md"),
        `${changelog}\n## 0.4.3 — 2026-12-24\n\n### Minor Changes\n\n- ${releaseWords}\n\n${RELEASED_RUM_NOTE}\n`
      )
    })
    expect(generated).toEqual(base)
    expect(base.bytes.toString("utf8")).not.toContain(`.${cssProbe}`)

    const noRumExclusion = buildCssCopy("no-rum-exclusion", (app) => {
      const cssPath = join(app, "src", "styles", "global.css")
      const css = readFileSync(cssPath, "utf8")
      const mutated = css.replace(/^@source not "\.\.\/rum";\n/m, "")
      expect(mutated).not.toBe(css)
      writeFileSync(cssPath, mutated)
    })
    expect(noRumExclusion.bytes.equals(base.bytes)).toBe(false)
    expect(noRumExclusion.bytes.toString("utf8")).toContain(`.${cssProbe}`)
  }, 120_000)

  it("keeps browser RUM off in the default static build and enables it only with WEB_RUM", () => {
    const scriptText = (root: string): string => {
      const html = readFileSync(join(root, "index.html"), "utf8")
      if (html.includes("rum/v1/traces")) return html
      return walk(root)
        .filter((file) => file.endsWith(".js"))
        .map((file) => readFileSync(join(root, file), "utf8"))
        .join("\n")
    }
    for (const root of [staticOut, join(nodeOut, "client")]) {
      for (const page of ["index.html", "pt-br/index.html", "404.html"]) {
        expect(has(join(root, page), "rum/v1/traces"), page).toBe(false)
      }
      expect(scriptText(root).includes("rum/v1/traces")).toBe(false)
      expect(walk(root).some((file) => file.includes("rum-client"))).toBe(false)
    }

    const staticRum = build(
      "static-rum",
      {
        WEB_RUM: "true",
        VERCEL_ENV: "production",
        VERCEL_GIT_COMMIT_SHA: COMMIT,
      },
      60_000
    )
    const nodeRum = build(
      "node-rum",
      {
        WEB_ADAPTER: "node",
        WEB_RUM: "true",
        PUBLIC_ORIGIN: ORIGIN,
        SERVICE_VERSION: VERSION,
        SERVICE_COMMIT_SHA: COMMIT,
      },
      60_000
    )
    const nodeRumClient = join(nodeRum, "client")
    for (const root of [staticRum, nodeRumClient]) {
      for (const page of ["index.html", "pt-br/index.html", "404.html"]) {
        expect(has(join(root, page), "module"), page).toBe(true)
      }
      expect(scriptText(root).includes("rum/v1/traces")).toBe(true)
    }
    expect(walk(staticRum)).toEqual(walk(nodeRumClient))
    for (const file of walk(staticRum)) {
      expect(sameBytes(join(staticRum, file), join(nodeRumClient, file)), file).toBe(true)
    }
    expect(sameBytes(join(staticRum, "index.html"), join(staticOut, "index.html"))).toBe(false)
    expectBuildRefusal(
      "invalid-rum-flag",
      {
        WEB_RUM: "on",
        VERCEL_ENV: "production",
        VERCEL_GIT_COMMIT_SHA: COMMIT,
      },
      /Invalid WEB_RUM/
    )
  }, 120_000)

  it.each([
    [
      "a WEB_ADAPTER other than node",
      {
        WEB_ADAPTER: "standalone",
        PUBLIC_ORIGIN: ORIGIN,
        SERVICE_VERSION: VERSION,
        SERVICE_COMMIT_SHA: COMMIT,
      },
      /Invalid WEB_ADAPTER/,
    ],
    [
      "a missing PUBLIC_ORIGIN in node mode",
      {
        WEB_ADAPTER: "node",
        SERVICE_VERSION: VERSION,
        SERVICE_COMMIT_SHA: COMMIT,
      },
      /Invalid PUBLIC_ORIGIN/,
    ],
    [
      "an invalid PUBLIC_ORIGIN in node mode",
      {
        WEB_ADAPTER: "node",
        PUBLIC_ORIGIN: "not-an-origin",
        SERVICE_VERSION: VERSION,
        SERVICE_COMMIT_SHA: COMMIT,
      },
      /Invalid PUBLIC_ORIGIN/,
    ],
    [
      "a non-canonical PUBLIC_ORIGIN in node mode",
      {
        WEB_ADAPTER: "node",
        PUBLIC_ORIGIN: "https://example.com",
        SERVICE_VERSION: VERSION,
        SERVICE_COMMIT_SHA: COMMIT,
      },
      /Invalid PUBLIC_ORIGIN/,
    ],
    ...["production", "preview"].flatMap((target) =>
      ADAPTERS.map(([name, adapter]): [string, Record<string, string>, RegExp] => [
        `test content on Vercel ${target} ${name}`,
        {
          ...adapter,
          WEB_CONTENT: "test",
          VERCEL: "1",
          VERCEL_ENV: target,
          VERCEL_GIT_COMMIT_SHA: COMMIT,
          SERVICE_VERSION: VERSION,
          SERVICE_COMMIT_SHA: COMMIT,
        },
        /test content is never built on Vercel/,
      ])
    ),
    ["test content in the static mode", { WEB_CONTENT: "test" }, /needs WEB_ADAPTER=node/],
  ])(
    "refuses %s",
    (name, env, expected) => {
      expectBuildRefusal(name.replaceAll(" ", "-"), env, expected)
    },
    30_000
  )

  it("leaves the static mode unchanged even with an invalid PUBLIC_ORIGIN", () => {
    const other = build("static-invalid-origin", {
      VERCEL_ENV: "production",
      VERCEL_GIT_COMMIT_SHA: COMMIT,
      PUBLIC_ORIGIN: "not-an-origin",
    })
    expect(walk(other)).toEqual(walk(staticOut))
    for (const file of walk(staticOut)) {
      expect(sameBytes(join(other, file), join(staticOut, file)), file).toBe(true)
    }
    expect(existsSync(join(other, "client"))).toBe(false)
    expect(existsSync(join(other, "server"))).toBe(false)
  }, 30_000)

  it("uses only the explicit version and commit metadata in Docker builds", () => {
    const pages = ["index.html", "pt-br/index.html", "404.html"]
    for (const page of pages) {
      const file = join(nodeOut, "client", page)
      expect(has(file, `name="version" content="${VERSION}+${COMMIT}"`), page).toBe(true)
      expect(has(file, OTHER_COMMIT), page).toBe(false)
    }
    for (const page of ["index.html", "pt-br/index.html"]) {
      const file = join(nodeOut, "client", page)
      expect(has(file, 'name="robots"'), page).toBe(false)
      expect(has(file, `<link rel="canonical" href="${ORIGIN}`), page).toBe(true)
    }
    const notFound = join(nodeOut, "client", "404.html")
    expect(has(notFound, '<meta name="robots" content="noindex">')).toBe(true)
  })
})

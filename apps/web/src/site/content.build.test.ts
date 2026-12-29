import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import { TEST_CONTENT_MARK } from "../server/content-mark.ts"
import { PAGES_FILE, readPages } from "../server/pages.ts"
import { sitemap } from "../server/sitemap.ts"
import { emptyContent, experienceItem, profileText, projectItem } from "../test/content.ts"
import { INVENTED } from "../test/test-content.ts"

const APP = resolve(import.meta.dirname, "../..")
const ROOT = resolve(APP, "../..")
const TMP = mkdtempSync(join(tmpdir(), "web-content-"))
const ORIGIN = "https://alfredopetri.dev.br"
const LOCAL_FOLDERS = ["node_modules", "dist", ".astro", "test-results", "playwright-report"]
const BUILD_KEYS = [
  "WEB_ADAPTER",
  "WEB_RUM",
  "WEB_CONTENT",
  "VERCEL",
  "VERCEL_ENV",
  "VERCEL_GIT_COMMIT_SHA",
  "NODE_ENV",
]

afterAll(() => rmSync(TMP, { recursive: true, force: true }))

const writeContent = (app: string, files: Partial<ReturnType<typeof emptyContent>>) => {
  for (const [file, value] of Object.entries({ ...emptyContent(), ...files })) {
    writeFileSync(join(app, "content", `${file}.json`), JSON.stringify(value))
  }
}

/** A copy of the app with other content, as the checkout itself has none (CA-04). */
const copyApp = (name: string, files: Partial<ReturnType<typeof emptyContent>> = {}) => {
  const app = join(TMP, name, "apps", "web")
  rmSync(join(TMP, name), { recursive: true, force: true })
  mkdirSync(app, { recursive: true })
  cpSync(APP, app, {
    recursive: true,
    filter: (source) => !LOCAL_FOLDERS.includes(relative(APP, source).split("/")[0] ?? ""),
  })
  symlinkSync(join(APP, "node_modules"), join(app, "node_modules"))
  cpSync(join(ROOT, "package.json"), join(TMP, name, "package.json"))
  writeContent(app, files)
  return app
}

const runBuild = (
  app: string,
  { colors, extra = {} }: { colors?: "FORCE_COLOR" | "NO_COLOR"; extra?: object } = {}
) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !BUILD_KEYS.includes(key) && !(colors && /^(?:FORCE|NO)_COLOR$/.test(key))
    )
  )
  const result = spawnSync(join(app, "node_modules/.bin/astro"), ["build"], {
    cwd: app,
    env: {
      ...env,
      ...(colors ? { [colors]: "1" } : {}),
      ASTRO_TELEMETRY_DISABLED: "1",
      WEB_ADAPTER: "node",
      PUBLIC_ORIGIN: ORIGIN,
      SERVICE_VERSION: "1.2.3",
      SERVICE_COMMIT_SHA: "a".repeat(40),
      ...extra,
    },
    encoding: "utf8",
    timeout: 60_000,
  })
  return {
    app,
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    html: (page: string) => readFileSync(join(app, "dist/client", page), "utf8"),
  }
}

const buildCopy = (
  name: string,
  files: Partial<ReturnType<typeof emptyContent>>,
  edit: (app: string) => void = () => {},
  colors?: "FORCE_COLOR" | "NO_COLOR"
) => {
  const app = copyApp(name, files)
  edit(app)
  return runBuild(app, { colors })
}

/** Writes `source` with one part replaced, so that a renamed part cannot pass unnoticed. */
const derive = (source: string, target: string, from: string, to: string) => {
  const text = readFileSync(source, "utf8")
  expect(text).toContain(from)
  writeFileSync(target, text.replace(from, to))
}

/** Adds an English About page, which this slice does not have, from the home. */
const addAboutPage = (app: string) => {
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

const biography = (locales: readonly string[]) => {
  const text = profileText({ biography: ["Example biography."] })
  return {
    profile: {
      en: locales.includes("en") ? text : null,
      "pt-BR": locales.includes("pt-BR") ? text : null,
    },
  }
}

const hreflangs = (html: string) =>
  [...html.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)"/g)].map(
    ([, lang, href]) => [lang, href]
  )

// Joined here because Tailwind also reads this file.
const UTILITY_CLASS = ["snap", "mandatory"].join("-")

const inBoth = <T>(text: T) => ({ en: text, "pt-BR": text })

const ESCAPE = "\u001b"
// Astro colors its own messages in some terminals and in the CI, but never with this sequence. It
// also removes complete sequences from an error, so the text ends its line with a lone escape, which
// Astro prints. The schema test compares the message before Astro changes it.
const HOSTILE_COLOR = "[38;5;213m"
const HOSTILE_TEXT = `SENTINEL${ESCAPE}${HOSTILE_COLOR}${ESCAPE}\nforged`

describe("builds with invented content", () => {
  it("does not link, list or print content whose page does not exist yet", () => {
    const { app, status, output, html } = buildCopy("no-page-yet", {
      ...biography(["en"]),
      experience: [
        experienceItem({ id: "private-employer", text: inBoth(experienceItem().text.en) }),
        experienceItem({ id: "private-client", technologies: [UTILITY_CLASS] }),
      ],
      projects: [
        projectItem({ id: "private-product", text: inBoth(projectItem().text.en) }),
        projectItem({
          id: "private-tool",
          text: { en: { ...projectItem().text.en, slug: "other" }, "pt-BR": null },
        }),
      ],
    })
    expect(status, output).toBe(0)
    expect(output).toContain("no content in en: contact")
    expect(output).toContain(
      "no content in pt-BR: home introduction, about, contact, " +
        "experience item 2 of 2, projects item 2 of 2\n"
    )
    // The IDs may hold names, and the log of a build is public.
    expect(output).not.toMatch(/private-|Example/)
    for (const page of ["index.html", "pt-br/index.html"]) {
      expect(html(page).match(/<nav/g), page).toHaveLength(1)
    }
    const written = readdirSync(join(app, "dist"), { recursive: true, encoding: "utf8" })
    expect(written).toContain("client/index.html")
    for (const file of written.filter((name) => /\.(?:html|m?js|json|xml|css|txt)$/.test(name))) {
      expect(readFileSync(join(app, "dist", file), "utf8"), file).not.toMatch(/Example/)
    }
    const assets = join(app, "dist/client/_astro")
    const styles = readdirSync(assets).filter((name) => name.endsWith(".css"))
    expect(styles).toHaveLength(1)
    for (const name of styles) {
      expect(readFileSync(join(assets, name), "utf8")).not.toContain(UTILITY_CLASS)
    }
    expect(readPages(join(app, "dist/server"))).toEqual({
      home: { en: "/", "pt-BR": "/pt-br" },
      about: {},
      experience: {},
      projects: {},
      blog: {},
      contact: {},
    })
  }, 90_000)

  it("keeps menu, SEO, sitemap and server list equal for a page of a single language", () => {
    const { app, status, output, html } = buildCopy("one-language", biography(["en"]), addAboutPage)
    expect(status, output).toBe(0)

    expect(html("index.html")).toContain('href="/about"')
    expect(html("pt-br/index.html")).not.toContain("/sobre")
    expect(hreflangs(html("about/index.html"))).toEqual([
      ["en", `${ORIGIN}/about`],
      ["x-default", `${ORIGIN}/about`],
    ])
    expect(html("about/index.html")).toMatch(/<a href="\/pt-br" hreflang="pt-BR"/)
    expect(existsSync(join(app, "dist/client/pt-br/sobre"))).toBe(false)

    // The image has no content folder: the server must not need it.
    rmSync(join(app, "content"), { recursive: true })
    const served = sitemap(new URL(ORIGIN), readPages(join(app, "dist/server")))
    for (const xml of [html("sitemap-0.xml"), served]) {
      expect(xml).toContain(`<url><loc>${ORIGIN}/about</loc></url>`)
      expect(xml).toContain(`hreflang="pt-BR" href="${ORIGIN}/pt-br"`)
      expect(xml).not.toContain("sobre")
    }
  }, 90_000)

  it("fails when a published page has no file, instead of linking to a 404", () => {
    const { status, output } = buildCopy("unbuilt-page", biography(["en", "pt-BR"]), addAboutPage)
    expect(status).not.toBe(0)
    expect(output).toContain("/pt-br/sobre is published but was not built")
  }, 90_000)

  it.each<[string, (text: string) => string, string]>([
    [
      "a syntax error",
      (text) => `{\n  "en": ${text},\n  "pt-BR": null\n}\n`,
      "profile.json: is not valid JSON at line 2, column 9",
    ],
    [
      "a key that forges a line and colors the terminal",
      (text) => `{"en": null, "pt-BR": null, ${JSON.stringify(text)}: "SENTINEL"}`,
      "profile.json: has an unknown key (number 3 of 3)",
    ],
  ])(
    "fails without printing any text of a file with %s",
    (_name, fileWith, problem) => {
      for (const colors of ["FORCE_COLOR", "NO_COLOR"] as const) {
        const buildWith = (text: string) => {
          const write = (copy: string) =>
            writeFileSync(join(copy, "content/profile.json"), fileWith(text))
          const { app, status, output } = buildCopy("private-text", {}, write, colors)
          expect(status, colors).not.toBe(0)
          expect(existsSync(join(app, "dist/client/index.html")), colors).toBe(false)
          return output
        }
        const harmless = buildWith("plain")
        expect(harmless.includes(ESCAPE), colors).toBe(colors === "FORCE_COLOR")
        expect(harmless, colors).not.toContain(HOSTILE_COLOR)

        const hostile = buildWith(HOSTILE_TEXT)
        expect(hostile.split("\n"), colors).toContain(`  ${problem}`)
        expect(hostile, colors).not.toMatch(/SENTINEL|forged/)
        expect(hostile, colors).not.toContain(HOSTILE_COLOR)
        // The same defect prints the same bytes, so not even a lone control character came through.
        expect(hostile, colors).toBe(harmless)
      }
    },
    90_000
  )

  it("fails when a file is missing, which is not the same as content without a language", () => {
    const { app, status, output } = buildCopy("missing-file", {}, (copy) =>
      rmSync(join(copy, "content/site.json"))
    )
    expect(status).not.toBe(0)
    expect(output).toContain("content/site.json")
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)

  it("fails with the path of an invalid field and without its value", () => {
    const { app, status, output } = buildCopy("invalid", {
      projects: [projectItem({ links: { live: "javascript:refused" } })],
    })
    expect(status).not.toBe(0)
    expect(output).toContain("projects.json: 0.links.live")
    expect(output).not.toContain("javascript:refused")
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)
})

/** What the isolated build of the image does with a mount: the folder has only the other files. */
const mountTestContent = (app: string) => {
  rmSync(join(app, "content"), { recursive: true })
  cpSync(join(app, "test/content"), join(app, "content"), { recursive: true })
}

const TEST_BUILD = { extra: { WEB_CONTENT: "test" } }
const CONTENT_SOURCE = '<meta name="content-source" content="test">'

const filesOf = (root: string): Map<string, Buffer> =>
  new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [relative(root, path), readFileSync(path)])
  )

describe("builds with the test content (CA-40)", () => {
  it("only add one mark to each page, and leave nothing for the real build that follows", () => {
    const app = copyApp("test-then-real")
    const real = runBuild(app)
    expect(real.status, real.output).toBe(0)
    expect(real.output).toContain("no content in en: home introduction, about, experience")
    const before = filesOf(join(app, "dist"))

    mountTestContent(app)
    // The image is built without that folder in its context, before and after the mount.
    rmSync(join(app, "test/content"), { recursive: true })
    const test = runBuild(app, TEST_BUILD)
    expect(test.status, test.output).toBe(0)
    // The result of the validation tells the source: nothing is missing in this one.
    expect(test.output).not.toContain("no content in")
    expect(test.output).not.toMatch(INVENTED)
    const marked = filesOf(join(app, "dist"))
    expect(marked.has(`server/${TEST_CONTENT_MARK}`)).toBe(true)
    expect([...marked.keys()].filter((file) => file !== `server/${TEST_CONTENT_MARK}`)).toEqual([
      ...before.keys(),
    ])
    const pages = [...marked.keys()].filter((file) => file.endsWith(".html"))
    expect(pages).toEqual(["client/404.html", "client/index.html", "client/pt-br/index.html"])
    for (const [file, bytes] of before) {
      if (!file.startsWith("client/") && file !== `server/${PAGES_FILE}`) continue
      const now = marked.get(file)?.toString("latin1") ?? ""
      const parts = now.split(CONTENT_SOURCE)
      expect(parts, file).toHaveLength(pages.includes(file) ? 2 : 1)
      expect(parts.join(""), file).toBe(bytes.toString("latin1"))
      // The theme script stays the first one, before the mark.
      if (pages.includes(file)) expect(parts[0], file).toMatch(/<script>[^<]*\("theme"\)<\/script>/)
    }

    writeContent(app, {})
    const again = runBuild(app)
    expect(again.status, again.output).toBe(0)
    const after = filesOf(join(app, "dist"))
    expect([...after.keys()]).toEqual([...before.keys()])
    for (const [file, bytes] of after) {
      if (file.startsWith("client/")) expect(bytes.equals(before.get(file) ?? bytes)).toBe(true)
      const text = bytes.toString("utf8")
      expect(text, file).not.toMatch(INVENTED)
      expect(text, file).not.toContain(CONTENT_SOURCE)
      if (file.endsWith(".css")) expect(text, file).not.toContain(UTILITY_CLASS)
    }
  }, 180_000)

  it("read one source only: a defect in the other one changes nothing", () => {
    const broken = "{"
    const real = copyApp("broken-test-files")
    writeFileSync(join(real, "test/content/projects.json"), broken)
    const built = runBuild(real)
    expect(built.status, built.output).toBe(0)

    const test = copyApp("broken-real-files")
    writeFileSync(join(test, "content/projects.json"), broken)
    mountTestContent(test)
    const isolated = runBuild(test, TEST_BUILD)
    expect(isolated.status, isolated.output).toBe(0)
  }, 180_000)

  it.each<[string, (app: string) => void, object, string]>([
    [
      "an invalid test file",
      (app) => {
        const file = join(app, "test/content/projects.json")
        derive(file, file, '"type": "web"', '"type": "SENTINEL"')
        mountTestContent(app)
      },
      TEST_BUILD,
      "projects.json: 0.type",
    ],
    [
      "a missing test file",
      (app) => {
        rmSync(join(app, "test/content/site.json"))
        mountTestContent(app)
      },
      TEST_BUILD,
      "content/site.json",
    ],
    [
      "the request without the test files, instead of falling back to the real ones",
      () => {},
      TEST_BUILD,
      "WEB_CONTENT=test needs the files of apps/web/test/content",
    ],
    ["the test files without the request", mountTestContent, {}, "without WEB_CONTENT=test"],
  ])(
    "stop with %s",
    (name, change, options, problem) => {
      const app = copyApp(name.replaceAll(/\W+/g, "-"))
      change(app)
      const { status, output } = runBuild(app, options)
      expect(status).not.toBe(0)
      expect(output).toContain(problem)
      expect(output).not.toMatch(/SENTINEL/)
      expect(output).not.toMatch(INVENTED)
      expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
    },
    90_000
  )
})

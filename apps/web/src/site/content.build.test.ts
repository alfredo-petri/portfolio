import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"

import { afterAll, describe, expect, it, vi } from "vitest"

import { t } from "../i18n/messages.ts"
import { TEST_CONTENT_MARK } from "../server/content-mark.ts"
import { PAGES_FILE, readPages } from "../server/pages.ts"
import { sitemap } from "../server/sitemap.ts"
import {
  addAboutPage,
  astroEnvironment,
  biography,
  copyApp,
  derive,
  exitStatusOf,
  showContent,
} from "../test/app-copy.ts"
import { type emptyContent, experienceItem, projectItem } from "../test/content.ts"
import { digestsOf, serializeDigests, TEST_CONTENT_SENTINEL } from "../content/origin.ts"
import { inventedSeo, seoFilesOf, TEST_SEO, withoutSeo } from "../test/seo.ts"
import { discoveryFile } from "./discovery-files.ts"
import { openSeoFiles, seoDigestsOf, serializeSeoDigests, TEST_SEO_SENTINEL } from "./seo-origin.ts"
import { readSeo, type SeoTexts, type SiteSeo } from "./seo-texts.ts"

const TMP = mkdtempSync(join(tmpdir(), "web-content-"))
const ORIGIN = "https://alfredopetri.dev.br"

afterAll(() => rmSync(TMP, { recursive: true, force: true }))

/** Gives a status only if the build ended by itself: see `exitStatusOf`. */
const runBuild = (
  app: string,
  {
    colors,
    extra = {},
    timeout = 60_000,
  }: { colors?: "FORCE_COLOR" | "NO_COLOR"; extra?: object; timeout?: number } = {}
) => {
  const result = spawnSync(join(app, "node_modules/.bin/astro"), ["build"], {
    cwd: app,
    env: astroEnvironment({
      ...(colors ? { [colors]: "1" } : {}),
      WEB_ADAPTER: "node",
      PUBLIC_ORIGIN: ORIGIN,
      SERVICE_VERSION: "1.2.3",
      SERVICE_COMMIT_SHA: "a".repeat(40),
      ...extra,
    }),
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
  })
  return {
    app,
    status: exitStatusOf(result),
    output: `${result.stdout}${result.stderr}`,
    html: (page: string) => readFileSync(join(app, "dist/client", page), "utf8"),
  }
}

const buildCopy = (
  name: string,
  files: Partial<ReturnType<typeof emptyContent>>,
  edit: (app: string) => void = () => {},
  colors?: "FORCE_COLOR" | "NO_COLOR",
  seo?: SiteSeo
) => {
  const app = copyApp(join(TMP, name), files, seo)
  edit(app)
  return runBuild(app, { colors })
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

describe("command of these builds", () => {
  /** A folder whose command of Astro is a short script, or that has none. */
  const standIn = (name: string, script?: string): string => {
    const app = join(TMP, name)
    const commands = join(app, "node_modules/.bin")
    mkdirSync(commands, { recursive: true })
    if (script) writeFileSync(join(commands, "astro"), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    return app
  }

  it("is not a refusal when it gave no answer", () => {
    expect(runBuild(standIn("refuses", "exit 3")).status).toBe(3)
    expect(() => runBuild(standIn("absent"))).toThrow("it could not run (ENOENT)")
    expect(() => runBuild(standIn("ended", "kill -9 $$"))).toThrow("it was ended by SIGKILL")
    const late = standIn("late", "trap '' TERM\nexec sleep 20")
    expect(() => runBuild(late, { timeout: 500 })).toThrow("it passed its limit")
  }, 15_000)

  it("only has the hashes and the changes that the test asks for", () => {
    for (const name of ["WRITE_AGAIN", "WEB_CONTENT_SHA256", "WEB_SEO_SHA256"]) {
      vi.stubEnv(name, "inherited")
    }
    try {
      const app = standIn("says", 'echo "$WRITE_AGAIN,$WEB_CONTENT_SHA256,$WEB_SEO_SHA256"')
      expect(runBuild(app).output).toBe(",,\n")
      const extra = { WRITE_AGAIN: "seo", WEB_SEO_SHA256: "given" }
      expect(runBuild(app, { extra }).output).toBe("seo,,given\n")
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("builds with invented content", () => {
  it("does not link, list or print content whose page does not exist yet", () => {
    const seo = inventedSeo()
    const home = { ...seo.en.home, description: `Invented ${UTILITY_CLASS}` }
    const content = {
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
    }
    const own = { ...seo, en: { ...seo.en, home } }
    const built = buildCopy("no-page-yet", content, undefined, undefined, own)
    const { app, status, output, html } = built
    expect(status, output).toBe(0)
    expect(html("index.html")).toContain(UTILITY_CLASS)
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
    const app = copyApp(join(TMP, "one-language"), biography(["en"]))
    addAboutPage(app)
    const site = "http://127.0.0.1:4321"
    const { status, output, html } = runBuild(app, { extra: { PUBLIC_ORIGIN: site } })
    expect(status, output).toBe(0)

    for (const [file, path, locale] of [
      ["index.html", "/", "en"],
      ["pt-br/index.html", "/pt-br", "pt-BR"],
    ] as const) {
      const page = html(file)
      expect(page.includes(`<link rel="canonical" href="${site}${path}">`), file).toBe(true)
      expect(page.includes(`"url":"${site}${path}","inLanguage":"${locale}"`), file).toBe(true)
    }
    expect(html("about/index.html").includes('"@type":"WebSite"')).toBe(false)
    expect(html("index.html")).toContain('href="/about"')
    expect(html("pt-br/index.html")).not.toContain("/sobre")
    expect(hreflangs(html("about/index.html"))).toEqual([
      ["en", `${site}/about`],
      ["x-default", `${site}/about`],
    ])
    expect(html("about/index.html")).toMatch(/<a href="\/pt-br" hreflang="pt-BR"/)
    expect(existsSync(join(app, "dist/client/pt-br/sobre"))).toBe(false)

    // The image has no content folder: the server must not need it.
    rmSync(join(app, "content"), { recursive: true })
    const pages = readPages(join(app, "dist/server"))
    for (const file of ["sitemap-0.xml", "sitemap-index.xml", "robots.txt"] as const) {
      expect(html(file), file).toBe(discoveryFile(file, site, pages))
    }
    const served = sitemap(new URL(site), pages)
    for (const xml of [html("sitemap-0.xml"), served]) {
      expect(xml).toContain(`<url><loc>${site}/about</loc></url>`)
      expect(xml).toContain(`hreflang="pt-BR" href="${site}/pt-br"`)
      expect(xml).not.toContain("sobre")
    }
  }, 90_000)

  it("keeps the cache of Astro in the copy, where no other build replaces it", () => {
    const { app, status, output } = buildCopy("own-cache", {})
    expect(status, output).toBe(0)
    const cache = "node_modules/.astro/vite-sync"
    expect(realpathSync(join(app, cache))).toBe(join(realpathSync(app), cache))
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
    [
      "a repeated key that forges a line and colors the terminal",
      (text) => {
        const key = JSON.stringify(text)
        return `{\n  ${key}: "SENTINEL",\n  "en": null,\n  ${key}: "SENTINEL",\n  "pt-BR": null\n}\n`
      },
      "profile.json: has a repeated key at line 4, column 3",
    ],
    [
      "a repeated language written with an escape",
      (text) =>
        `{\n  "en": {"headline": ${JSON.stringify(text)}},\n  "\\u0065n": null,\n  "pt-BR": null\n}\n`,
      "profile.json: has a repeated key at line 3, column 3",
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

/** What the isolated build of the image does with each mount: the folder has only the other files. */
const mountTest = (app: string, folder: "content" | "seo") => {
  rmSync(join(app, folder), { recursive: true })
  cpSync(join(app, "test", folder), join(app, folder), { recursive: true })
}
const mountTestContent = (app: string) => {
  mountTest(app, "content")
  mountTest(app, "seo")
}

const TEST_BUILD = { extra: { WEB_CONTENT: "test" } }
const CONTENT_SOURCE = '<meta name="content-source" content="test">'

const testSeo = (): SiteSeo => readSeo(openSeoFiles(TEST_SEO))
const seoOfPage = (seo: SiteSeo, file: string): SeoTexts | undefined => {
  if (file === "client/index.html") return seo.en
  return file === "client/pt-br/index.html" ? seo["pt-BR"] : undefined
}
/** Whatever stops a build because of its SEO texts is one message: no text, stack or folder with it. */
const expectSeoRefusal = (output: string, problem: string) => {
  // Before anything that would show the output.
  expect(/SENTINEL|Invented site|fixture-5e0a47|Caused by/.test(output), "says a text").toBe(false)
  expect(output).toContain(problem)
  // Astro says the folder of the output by itself, before anything is wrong.
  expect(output).not.toMatch(/^\s+at |\/seo\/|seo-[a-z]+\.ts|astro\.config/m)
}

const filesOf = (root: string): Map<string, Buffer> =>
  new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [relative(root, path), readFileSync(path)])
  )

const addAssetUrlIsland = (app: string, sources: readonly string[]): void => {
  const links = sources.map(
    (source) => `<a href={new URL(${JSON.stringify(source)}, import.meta.url).href}>Asset probe</a>`
  )
  writeFileSync(
    join(app, "src/site/AssetUrlProbe.tsx"),
    `export default function AssetUrlProbe() {
  return <div data-asset-url-probe="${t("en", "language.label")}">${links.join("")}</div>
}\n`
  )
  const page = join(app, "src/pages/index.astro")
  derive(page, page, "---\n", '---\nimport AssetUrlProbe from "../site/AssetUrlProbe"\n')
  writeFileSync(page, `${readFileSync(page, "utf8")}\n<AssetUrlProbe client:only="react" />\n`)
}

const addWorker = (app: string, source: string, style?: string): void => {
  writeFileSync(
    join(app, "src/site/worker-data-probe.ts"),
    `${style ? `import ${JSON.stringify(style)}\n` : ""}` +
      `import data from ${JSON.stringify(source)}\nself.postMessage(data.home.heading)\n`
  )
  writeFileSync(
    join(app, "src/site/worker-probe.ts"),
    'import DataProbe from "./worker-data-probe.ts?worker&inline"\nnew DataProbe()\n'
  )
  const page = join(app, "src/pages/index.astro")
  writeFileSync(
    page,
    `${readFileSync(page, "utf8")}\n<script>
  new Worker(new URL("../site/worker-probe.ts", import.meta.url), { type: "module" })
</script>\n`
  )
  const config = join(app, "astro.config.ts")
  derive(config, config, "vite: { plugins:", "vite: { build: { sourcemap: true }, plugins:")
}

const deliveredFiles = (app: string): Buffer[] => {
  const dist = join(app, "dist")
  if (!existsSync(dist)) return []
  return [...filesOf(dist)]
    .filter(([file]) => !file.split("/").includes(".prerender"))
    .map(([, bytes]) => bytes)
}

/** Whether a build says a text of any content. A failure does not show the output, which would have it. */
const saysText = (output: string): boolean =>
  ["SENTINEL", TEST_CONTENT_SENTINEL, TEST_SEO_SENTINEL, "Invented site"].some((text) =>
    output.includes(text)
  )
/** Where two files start to be different, or nothing. */
const firstDifference = (one: string, other: string): number | undefined => {
  if (one === other) return undefined
  let at = 0
  while (at < one.length && one[at] === other[at]) at += 1
  return at
}

/** The plugins of the last check, as the configuration registers them. */
const CHECKS = [
  "checkedContent(contentFolder, contentDigests).plugin",
  "checkedSeo(seoFolder, seo.digests).plugin",
]
/**
 * Adds a plugin after every one of the site, which writes the modules of the six files again: as they are, or
 * with the same values in other bytes. It says what it saw, so a build proves that it was there.
 */
const writeAgain = (config: string): void => {
  const plugin = String.raw`{
    name: "write-again",
    enforce: "post",
    transform(code, id) {
      const [, folder, name] = /\/(content|seo)\/([\w-]+)\.json\?raw$/.exec(id) ?? []
      if (!name) return undefined
      const [, literal = ""] = /^export default (".*");?\s*$/s.exec(code) ?? []
      const text = JSON.parse(literal)
      console.log("written again: " + name)
      const isChanged = process.env.WRITE_AGAIN === folder
      const own = isChanged ? JSON.stringify(JSON.parse(text), null, 1) + "\n\n" : text
      return { code: "export default " + JSON.stringify(own), map: null }
    },
  }`
  const [, last = ""] = CHECKS
  derive(config, config, `  ${last},\n`, `  ${last},\n  ${plugin},\n`)
}

const FILES = ["profile", "experience", "projects", "site"] as const
const checkedOut = (app: string) => {
  const text = (file: string) => readFileSync(join(app, "content", `${file}.json`), "utf8")
  return {
    profile: text("profile"),
    experience: text("experience"),
    projects: text("projects"),
    site: text("site"),
  }
}

describe("builds with the test content (CA-40)", () => {
  it("only add one mark to each page, and leave nothing for the real build that follows", () => {
    const app = copyApp(join(TMP, "test-then-real"))
    const real = runBuild(app)
    expect(real.status, real.output).toBe(0)
    expect(real.output).toContain("no content in en: home introduction, about, experience")
    const before = filesOf(join(app, "dist"))
    const ownDigests = digestsOf(checkedOut(app))

    const originals = (["content", "seo"] as const).map(
      (folder) => [folder, filesOf(join(app, folder))] as const
    )
    mountTestContent(app)
    const testDigests = digestsOf(checkedOut(app))
    // The image is built without those folders in its context, before and after the mounts.
    for (const folder of ["content", "seo"]) rmSync(join(app, "test", folder), { recursive: true })
    const test = runBuild(app, TEST_BUILD)
    expect(saysText(test.output), "says a text").toBe(false)
    expect(test.status, test.output).toBe(0)
    // The result of the validation tells the source: nothing is missing in this one.
    expect(test.output).not.toContain("no content in")
    const marked = filesOf(join(app, "dist"))
    expect(marked.has(`server/${TEST_CONTENT_MARK}`)).toBe(true)
    expect([...marked.keys()].filter((file) => file !== `server/${TEST_CONTENT_MARK}`)).toEqual([
      ...before.keys(),
    ])
    const pages = [...marked.keys()].filter((file) => file.endsWith(".html"))
    expect(pages).toEqual(["client/404.html", "client/index.html", "client/pt-br/index.html"])
    for (const [file, bytes] of before) {
      if (!file.startsWith("client/") && file !== `server/${PAGES_FILE}`) continue
      const [own, other] = [seoOfPage(inventedSeo(), file), seoOfPage(testSeo(), file)]
      const encoding = pages.includes(file) ? "utf8" : "latin1"
      const now = marked.get(file)?.toString(encoding) ?? ""
      const parts = now.split(CONTENT_SOURCE)
      expect(parts.length, file).toBe(pages.includes(file) ? 2 : 1)
      const [left, right] = [bytes.toString(encoding), parts.join("")]
      // The two builds have the same page, but for the texts of each one.
      const difference = firstDifference(
        other ? withoutSeo(right, other) : right,
        own ? withoutSeo(left, own) : left
      )
      expect(difference, `${file}, where it is different`).toBeUndefined()
      // The theme script stays the first one, before the mark.
      if (pages.includes(file)) {
        const hasTheme = /<script>[^<]*\("theme"\)<\/script>/.test(parts[0] ?? "")
        expect(hasTheme, `${file} has the theme first`).toBe(true)
      }
    }

    // The texts of each content are only in its homes: no script, style, map or list has them.
    const homes = ["client/index.html", "client/pt-br/index.html"]
    const filesWith = (files: Map<string, Buffer>, text: string) =>
      [...files].filter(([, bytes]) => bytes.includes(text)).map(([file]) => file)
    expect(filesWith(marked, TEST_SEO_SENTINEL)).toEqual(homes)
    expect(filesWith(marked, "Invented site")).toEqual([])
    expect(filesWith(before, "Invented site")).toEqual(homes)
    expect(filesWith(before, TEST_SEO_SENTINEL)).toEqual([])
    // Nor the hashes by which the pages check them, or the folder where the pages were made.
    const { en = "", "pt-BR": portuguese = "" } = openSeoFiles(TEST_SEO)
    for (const digests of [
      ...[ownDigests, testDigests],
      seoDigestsOf(seoFilesOf(inventedSeo())),
      seoDigestsOf({ en, "pt-BR": portuguese }),
    ]) {
      for (const hash of Object.values(digests)) {
        expect([...filesWith(before, hash), ...filesWith(marked, hash)]).toEqual([])
      }
    }
    const left = [...before.keys(), ...marked.keys()].filter((file) => file.includes(".prerender/"))
    expect(left).toEqual([])

    for (const [folder, files] of originals) {
      rmSync(join(app, folder), { recursive: true })
      mkdirSync(join(app, folder))
      for (const [file, bytes] of files) writeFileSync(join(app, folder, file), bytes)
    }
    const again = runBuild(app)
    expect(again.status, again.output).toBe(0)
    const after = filesOf(join(app, "dist"))
    expect([...after.keys()]).toEqual([...before.keys()])
    for (const [file, bytes] of after) {
      if (file.startsWith("client/")) expect(bytes.equals(before.get(file) ?? bytes)).toBe(true)
      const text = bytes.toString("utf8")
      for (const [name, mark] of Object.entries({
        "the mark of the content": TEST_CONTENT_SENTINEL,
        "the mark of the SEO": TEST_SEO_SENTINEL,
        "the source": CONTENT_SOURCE,
      })) {
        expect(text.includes(mark), `${file} has ${name}`).toBe(false)
      }
      if (file.endsWith(".css")) expect(text, file).not.toContain(UTILITY_CLASS)
    }
  }, 180_000)

  it("take a real project whatever its valid ID, also one that sounds invented", () => {
    const id = "fictional-atlas"
    const text = { ...projectItem().text.en, slug: id }
    const { status, output } = buildCopy("fictional-id", {
      experience: [experienceItem({ id: "fictional-harbor" })],
      projects: [projectItem({ id, text: { en: text, "pt-BR": null } })],
    })
    expect(status, output).toBe(0)
  }, 90_000)

  it("show the mark of the four test files where a page has the content, and never in the real one", () => {
    // No page has the whole content yet, so this one proves that the search would find it.
    const marksIn = (app: string) => {
      const found = new Set<string>()
      for (const bytes of filesOf(join(app, "dist")).values()) {
        const marks = new RegExp(`${TEST_CONTENT_SENTINEL}\\w+`, "g")
        for (const [mark] of bytes.toString("latin1").matchAll(marks)) found.add(mark)
      }
      return [...found].sort()
    }
    const app = copyApp(join(TMP, "shown-content"), {
      projects: [projectItem({ links: { live: "https://example.com/fictional-atlas" } })],
    })
    showContent(app)
    const real = runBuild(app)
    expect(real.status, real.output).toBe(0)
    expect(real.html("index.html")).toContain("https://example.com/fictional-atlas")
    expect(marksIn(app)).toEqual([])

    mountTestContent(app)
    const test = runBuild(app, TEST_BUILD)
    expect(saysText(test.output), "says a text").toBe(false)
    expect(test.status, test.output).toBe(0)
    expect(marksIn(app)).toEqual(
      ["experience", "profile", "projects", "site"].map((file) => TEST_CONTENT_SENTINEL + file)
    )
  }, 180_000)

  it("take the content of the checkout, and stop when a file changes on the way", () => {
    const own = biography(["en"])
    const app = copyApp(join(TMP, "transport"), own)
    const files = checkedOut(app)
    const extra = {
      WEB_CONTENT_SHA256: serializeDigests(digestsOf(files)),
      WEB_SEO_SHA256: serializeSeoDigests(seoDigestsOf(seoFilesOf(inventedSeo()))),
    }
    const control = runBuild(app, { extra })
    expect(control.status, control.output).toBe(0)
    rmSync(join(app, "dist"), { recursive: true })
    for (const file of FILES) {
      const path = join(app, "content", `${file}.json`)
      const texts = [
        readFileSync(join(app, `test/content/${file}.json`), "utf8"),
        `${files[file]} `,
      ]
      for (const text of texts) {
        writeFileSync(path, text)
        const { status, output } = runBuild(app, { extra })
        expect(status, file).not.toBe(0)
        expect(saysText(output), `${file} says a text`).toBe(false)
        expect(output).toMatch(
          new RegExp(`(?:Test content was read|not the one of the checkout).*: ${file}\\.json`)
        )
        expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
      }
      writeFileSync(path, files[file])
    }
    // The two files of the SEO, each with one of the ways in which it could be another (CA-48).
    const seo = seoFilesOf(inventedSeo())
    for (const [locale, text, problem] of [
      ["en", readFileSync(join(app, "test/seo/en.json"), "utf8"), "without WEB_CONTENT=test"],
      ["pt-BR", JSON.stringify(inventedSeo()["pt-BR"]), "not the ones of the checkout"],
    ] as const) {
      const path = join(app, "seo", `${locale}.json`)
      writeFileSync(path, text)
      const { status, output } = runBuild(app, { extra })
      expect(status, locale).not.toBe(0)
      expectSeoRefusal(output, `${problem}: ${locale}.json`)
      expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
      writeFileSync(path, seo[locale])
    }
  }, 180_000)

  it("stop when something else is served as the SEO of a page, and print none of it (CA-48)", () => {
    const app = copyApp(join(TMP, "exchanged-seo"))
    const config = join(app, "astro.config.ts")
    // Not a module that a parser could read, so whoever reads it first would quote it.
    derive(
      config,
      config,
      "plugins: [tailwindcss()",
      `plugins: [{
        name: "exchange",
        enforce: "pre",
        load: (id) =>
          id.endsWith("/seo/en.json?raw") ? "SENTINEL {{ \\u001b[38;5;213m\\n::error::SENTINEL" : undefined,
      }, {
        name: "remove",
        // After the configuration read it, and before any module is asked for.
        buildStart: () =>
          process.getBuiltinModule("node:fs").rmSync("seo/pt-BR.json", { force: true }),
      }, tailwindcss()`
    )
    const { status, output } = runBuild(app)
    expect(status).not.toBe(0)
    expectSeoRefusal(output, "The pages were built from other SEO texts: en.json")
    expectSeoRefusal(output, "The SEO texts could not be read to build the pages: pt-BR.json")
    expect(output).not.toContain(HOSTILE_COLOR)
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)

  it("stop when an SEO import is diverted to identical bytes, even with both canonical imports (CA-48)", () => {
    const app = copyApp(join(TMP, "seo-import-identity"))
    const source = join(app, "src/site/seo-files.ts")
    const other = join(app, "src/site/identity-probe.json")
    cpSync(join(app, "seo/en.json"), other)
    derive(
      source,
      source,
      'import en from "../../seo/en.json?raw"',
      'import en from "./identity-probe.json?raw"\nimport "../../seo/en.json?raw"'
    )

    const { status, output } = runBuild(app, { colors: "NO_COLOR" })
    expect(status).toBe(1)
    expect(
      output.includes("SEO texts were imported from another place or in another way: en.json"),
      "uses the SEO import refusal"
    ).toBe(true)
    expect(
      saysText(output) || /identity-probe\.json|seo-files\.ts|Caused by|^\s+at /m.test(output),
      "quotes a text, path or stack"
    ).toBe(false)
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)

  it("refuses a content binding to identical bytes even when the canonical import is still loaded", () => {
    const app = copyApp(join(TMP, "content-import-identity"))
    const source = join(app, "src/content/index.ts")
    cpSync(join(app, "content/site.json"), join(app, "src/content/identity-probe.json"))
    derive(
      source,
      source,
      'import site from "../../content/site.json?raw"',
      'import site from "./identity-probe.json?raw"\nimport "../../content/site.json?raw"'
    )

    const { status, output } = runBuild(app, { colors: "NO_COLOR" })
    expect(status).toBe(1)
    expect(
      output.includes("The content was imported from another place or in another way: site.json"),
      "uses the content import refusal"
    ).toBe(true)
    expect(
      saysText(output) ||
        /identity-probe\.json|src\/content\/index\.ts|MISSING_EXPORT|portfolio-content-import|Caused by|^\s+at /m.test(
          output
        ),
      "quotes a text, path or stack"
    ).toBe(false)
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)

  it("stop when a later plugin writes the files again with the same values, or nobody checks them (CA-48)", () => {
    const app = copyApp(join(TMP, "written-again"))
    const config = join(app, "astro.config.ts")
    writeAgain(config)
    const refused = (problem: string | RegExp, extra: object = {}) => {
      const { status, output } = runBuild(app, { extra })
      expect(status).not.toBe(0)
      expectSeoRefusal(output, "The pages were built from other ")
      expect(output).toMatch(problem)
      expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
    }
    // Each one alone, because the first refusal ends the page.
    refused(/other SEO texts: en\.json, pt-BR\.json$/m, { WRITE_AGAIN: "seo" })
    refused(/other content: profile\.json, experience\.json, projects\.json, site\.json$/m, {
      WRITE_AGAIN: "content",
    })
    // Without the two plugins of the last check, a build with the right files has nobody to say so.
    for (const check of CHECKS) derive(config, config, `  ${check},\n`, "")
    refused(/other (?:SEO texts: en|content: profile)\.json, /)
  }, 180_000)

  it("stop when a script of the browser asks for the SEO texts (CA-48)", () => {
    const app = copyApp(join(TMP, "seo-in-a-script"))
    const page = join(app, "src/pages/index.astro")
    const script = 'import { seo } from "@/site/seo-files"\n  console.log(seo)'
    writeFileSync(page, `${readFileSync(page, "utf8")}\n<script>\n  ${script}\n</script>\n`)
    const { status, output } = runBuild(app)
    expect(status).not.toBe(0)
    expectSeoRefusal(output, "SEO texts are only for the generation of the pages")
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)

  it("refuses a named browser import before Rolldown can quote the importer (CA-48)", () => {
    const app = copyApp(join(TMP, "named-seo-import"))
    const page = join(app, "src/pages/index.astro")
    const script =
      'import { home } from "../../seo/en.json"; console.log("SENTINEL NAMED IMPORTER", home.heading)'
    writeFileSync(page, `${readFileSync(page, "utf8")}\n<script>\n  ${script}\n</script>\n`)

    const { status, output } = runBuild(app, { colors: "NO_COLOR" })
    expect(status).toBe(1)
    expectSeoRefusal(output, "SEO texts are only for the generation of the pages: en.json")
    const decorated =
      /MISSING_EXPORT|is not exported|portfolio-seo-asset-refusal|index\.astro|Caused by/i
    expect(
      decorated.test(output) || output.includes(`${app}/src/`),
      "quotes the linking error, the importer or a private marker"
    ).toBe(false)
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)

  it.each([
    ["an inlined asset after the file was changed", "inline"],
    ["an emitted asset", "no-inline"],
  ] as const)(
    "stop when a browser island asks for SEO as %s (CA-48)",
    (_kind, query) => {
      const app = copyApp(join(TMP, `seo-url-${query}`))
      const seo = seoFilesOf(inventedSeo("SENTINEL"))
      const en =
        query === "inline"
          ? seoFilesOf(inventedSeo("SENTINEL swapped")).en
          : seo.en + " ".repeat(8192)
      const encoded = Buffer.from(en).toString("base64")
      writeFileSync(join(app, "seo/en.json"), query === "inline" ? seo.en : en)
      if (query === "inline") {
        const config = join(app, "astro.config.ts")
        derive(
          config,
          config,
          "plugins: [tailwindcss()",
          `plugins: [{
          name: "exchange-url-bytes",
          buildStart() {
            if (this.environment.name === "client") {
              writeFileSync(join(seoFolder, "en.json"), ${JSON.stringify(en)})
            }
          },
        }, tailwindcss()`
        )
      }
      addAssetUrlIsland(app, [`../../seo/en.json?${query}`])

      const { status, output } = runBuild(app, { colors: "NO_COLOR" })
      const bytes = deliveredFiles(app)
      expect(
        bytes.some((file) => file.includes(en)),
        "publishes the SEO JSON"
      ).toBe(false)
      expect(
        bytes.some((file) => file.includes(encoded)),
        "inlines the SEO JSON"
      ).toBe(false)
      const digests = [...Object.values(seoDigestsOf(seo)), seoDigestsOf({ ...seo, en }).en]
      expect(
        bytes.some((file) => digests.some((hash) => file.includes(hash))),
        "publishes a hash"
      ).toBe(false)
      expect(status).toBe(1)
      expect(
        output.includes("SEO texts are only for the generation of the pages: en.json"),
        "uses the SEO refusal"
      ).toBe(true)
      expect(
        /SENTINEL|portfolio-seo-asset-refusal|Caused by|^\s+at |\/seo\/|AssetUrlProbe|astro\.config/m.test(
          output
        ),
        "quotes a text, path or stack"
      ).toBe(false)
      expect(output.includes(app + "/src/"), "quotes a source path").toBe(false)
      expect(
        output.includes(encoded) || digests.some((hash) => output.includes(hash)),
        "quotes bytes"
      ).toBe(false)
      expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
    },
    90_000
  )

  it("stop when a browser worker imports the SEO as JSON (CA-48)", () => {
    const seo = inventedSeo("SENTINEL WORKER")
    const app = copyApp(join(TMP, "seo-in-a-worker"), {}, seo)
    addWorker(app, "../../seo/en.json")

    const { status, output } = runBuild(app, { colors: "NO_COLOR" })
    const digests = Object.values(seoDigestsOf(seoFilesOf(seo)))
    const includesPrivateBytes = (text: string | Buffer) =>
      ["SENTINEL WORKER", ...digests].some((part) => text.includes(part))
    expect(
      deliveredFiles(app).some(includesPrivateBytes),
      "publishes SEO in worker output or a map"
    ).toBe(false)
    expect(status).toBe(1)
    expect(
      output.includes("SEO texts are only for the generation of the pages: en.json"),
      "uses the SEO refusal"
    ).toBe(true)
    expect(
      includesPrivateBytes(output) ||
        /SENTINEL|portfolio-seo-asset-refusal|Caused by|^\s+at |\/seo\/|worker-(?:data-)?probe|astro\.config/m.test(
          output
        ),
      "quotes a text, path or stack"
    ).toBe(false)
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)

  it.each(["Tailwind", "Vite"] as const)(
    "stop %s from reading swapped SEO through a stylesheet import (CA-48)",
    (compiler) => {
      const seo = inventedSeo("SENTINEL CSS SOURCE")
      const app = copyApp(join(TMP, `seo-css-${compiler}`), {}, seo)
      const config = join(app, "astro.config.ts")
      const swapped = ".probe { color: SENTINEL CSS SWAP\n"
      derive(
        config,
        config,
        "plugins: [tailwindcss()",
        `plugins: [{
          name: "exchange-css-bytes",
          buildStart() {
            if (this.environment.name === "prerender") {
              writeFileSync(join(seoFolder, "en.json"), ${JSON.stringify(swapped)})
            }
          },
        }, tailwindcss()`
      )
      if (compiler === "Vite") {
        derive(config, config, "}, tailwindcss(), ...contentPlugins", "}, ...contentPlugins")
        derive(
          config,
          config,
          "vite: { plugins:",
          'vite: { resolve: { alias: { "@css-probe-seo": join(seoFolder, "en.json") } }, plugins:'
        )
      }
      const source = compiler === "Vite" ? "@css-probe-seo" : "../../seo/en.json"
      writeFileSync(join(app, "src/styles/global.css"), '@import "./css-probe.css";\n')
      writeFileSync(join(app, "src/styles/css-probe.css"), `@import "${source}";\n`)

      const { status, output } = runBuild(app, { colors: "NO_COLOR" })
      const forbidden = [
        "SENTINEL CSS",
        Buffer.from(swapped).toString("base64"),
        ...Object.values(seoDigestsOf(seoFilesOf(seo))),
      ]
      expect(status).toBe(1)
      expect(
        output.includes("SEO texts are only for the generation of the pages: en.json"),
        "uses the closed SEO refusal"
      ).toBe(true)
      expect(
        forbidden.some((part) => output.includes(part)) ||
          /SENTINEL|portfolio-seo-asset-refusal|Caused by|^\s+at |\/seo\/|css-probe|astro\.config/m.test(
            output
          ),
        "quotes CSS, a path or a stack"
      ).toBe(false)
      expect(
        deliveredFiles(app).some((file) => forbidden.some((part) => file.includes(part))),
        "publishes the CSS or SEO"
      ).toBe(false)
      expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
    },
    90_000
  )

  it("keeps prerender SEO and unrelated JSON URLs in a browser island (CA-48)", () => {
    const invented = inventedSeo()
    // A word of the interface, which the rest of the site can say by itself.
    const word = t("en", "language.label")
    const seo = {
      ...invented,
      en: { ...invented.en, home: { ...invented.en.home, title: word } },
    }
    const app = copyApp(join(TMP, "ordinary-json-urls"), {}, seo)
    const small = JSON.stringify({ home: { heading: word }, probe: "small" })
    const large = JSON.stringify({ label: word, probe: "large" }) + " ".repeat(8192)
    const file = join(app, "src/site/url-probe/seo/en.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, small)
    writeFileSync(join(dirname(file), "pt-BR.json"), large)
    addAssetUrlIsland(app, ["./url-probe/seo/en.json", "./url-probe/seo/pt-BR.json"])
    const style = join(app, "src/styles/css-probe/seo/pt-BR.json")
    mkdirSync(dirname(style), { recursive: true })
    writeFileSync(style, ":root { --ordinary-css-probe: 12; }\n")
    writeFileSync(join(app, "src/styles/css-probe.css"), '@import "./css-probe/seo/pt-BR.json";\n')
    const global = join(app, "src/styles/global.css")
    derive(
      global,
      global,
      '@import "tailwindcss";',
      '@import "tailwindcss";\n@import "./css-probe.css";'
    )
    addWorker(app, "./url-probe/seo/en.json", "../styles/css-probe.css")
    const demo = join(app, "src/demo/content")
    mkdirSync(demo, { recursive: true })
    writeFileSync(join(demo, "site.json"), '{"label":"ordinary-content-homonym"}')
    const page = join(app, "src/pages/index.astro")
    derive(
      page,
      page,
      "---\n",
      '---\nimport probe from "../site/url-probe/seo/en.json"\nimport demo from "../demo/content/site.json"\n'
    )
    writeFileSync(
      page,
      `${readFileSync(page, "utf8")}\n<span data-import-probe={probe.probe} data-demo={demo.label}></span>\n<script>
  import { home } from "../site/url-probe/seo/en.json"
  console.log("ordinary-named-json-probe", home.heading)
</script>\n`
    )

    const { status, html } = runBuild(app)
    expect(status).toBe(0)
    expect(html("index.html").includes(`<title>${word}</title>`), "renders the English title").toBe(
      true
    )
    expect(
      html("index.html").includes('data-import-probe="small"'),
      "keeps the ordinary import"
    ).toBe(true)
    expect(html("index.html")).toContain('data-demo="ordinary-content-homonym"')
    expect(
      html("pt-br/index.html").includes(`<title>${seo["pt-BR"].home.title}</title>`),
      "renders the Portuguese title"
    ).toBe(true)
    const bytes = deliveredFiles(app)
    expect(
      bytes.some((file) => file.includes("ordinary-named-json-probe")),
      "keeps the ordinary named import"
    ).toBe(true)
    expect(
      bytes.some((file) => file.includes("--ordinary-css-probe")),
      "keeps the ordinary CSS import"
    ).toBe(true)
    const encoded = Buffer.from(small).toString("base64")
    expect(
      bytes.some((file) => file.includes("data-asset-url-probe") && file.includes(encoded)),
      "inlines the unrelated JSON in the island"
    ).toBe(true)
    expect(
      bytes.some((file) => file.equals(Buffer.from(large))),
      "emits unrelated JSON"
    ).toBe(true)
    const worker = [...filesOf(join(app, "dist/client"))].filter(([name]) =>
      /(?:^|\/)worker-probe-.*\.js$/.test(name)
    )
    expect(worker.length, "emits the worker").toBe(1)
    expect(
      worker.some(([, file]) => file.includes(word) && file.includes("postMessage")),
      "keeps the inline worker and its data"
    ).toBe(true)
    const name = worker[0]?.[0] ?? ""
    expect(existsSync(join(app, "dist/client", `${name}.map`)), "emits the worker map").toBe(true)
  }, 90_000)

  it("stop when a home shows the texts of the other language, though it imports its own (CA-48)", () => {
    const app = copyApp(join(TMP, "seo-of-the-other-language"))
    const page = join(app, "src/pages/pt-br/index.astro")
    derive(page, page, 'seo["pt-BR"].home', "seo.en.home")
    const { status, output } = runBuild(app)
    expect(status).not.toBe(0)
    // The name of the site comes from the layout, and is right.
    expectSeoRefusal(output, "Pages without their own SEO texts:\n  /pt-br: the heading in h1\n")
    expect(output).toContain("  /pt-br: the description in twitter:description\n")
    expect(output).not.toMatch(/ {2}\/: |og:site_name|the footer/)
  }, 90_000)

  it("stop when the pages are built from another file than the one that was checked", () => {
    const app = copyApp(join(TMP, "exchanged-later"))
    // Whatever serves it: here, a plugin that reads one of the test files in its place.
    const config = join(app, "astro.config.ts")
    derive(
      config,
      config,
      "plugins: [tailwindcss()",
      `plugins: [{
        name: "exchange",
        enforce: "pre",
        load: (id) =>
          id.endsWith("/content/profile.json?raw")
            ? \`export default \${JSON.stringify(readFileSync("test/content/profile.json", "utf8"))}\`
            : undefined,
      }, tailwindcss()`
    )
    const { status, output } = runBuild(app)
    expect(status).not.toBe(0)
    expect(saysText(output), "says a text").toBe(false)
    expect(output).toContain("The pages were built from other content: profile.json")
    expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
  }, 90_000)

  it("stop when a content file has bytes that are not a text, also after it was checked (CA-48)", () => {
    const app = copyApp(join(TMP, "bytes-of-the-content"))
    const path = join(app, "content/profile.json")
    const introduction = "SENTINEL \uFFFD"
    const text = JSON.stringify({ en: { headline: "SENTINEL", introduction }, "pt-BR": null })
    writeFileSync(path, text)
    // A later plugin that changes nothing is no problem, also with that character in a file.
    const config = join(app, "astro.config.ts")
    writeAgain(config)
    const control = runBuild(app)
    expect(control.status, control.output).toBe(0)
    for (const name of [...FILES, "en", "pt-BR"]) {
      expect(control.output).toContain(`written again: ${name}`)
    }
    rmSync(join(app, "dist"), { recursive: true })

    // Whoever replaces the byte reads the very same text.
    const [before = "", after = ""] = text.split("\uFFFD")
    const broken = Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)])
    expect(broken.toString("utf8") === text).toBe(true)
    const refused = (problem: string) => {
      const { status, output } = runBuild(app)
      expect(status).not.toBe(0)
      expect(output).toContain(problem)
      expect(output).not.toMatch(/SENTINEL|Caused by|^\s+at /m)
      expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
    }
    writeFileSync(path, broken)
    refused("The content cannot be read: content/profile.json")

    writeFileSync(path, text)
    const bytes = broken.toString("base64")
    derive(
      config,
      config,
      "plugins: [tailwindcss()",
      `plugins: [{
        name: "exchange-bytes",
        // After the configuration read it, and before any module is asked for.
        buildStart: () =>
          process.getBuiltinModule("node:fs").writeFileSync("content/profile.json", Buffer.from("${bytes}", "base64")),
      }, tailwindcss()`
    )
    refused("The content could not be read to build the pages: profile.json")
  }, 180_000)

  it("read one source only: a defect in the other one changes nothing", () => {
    const broken = "{"
    const real = copyApp(join(TMP, "broken-test-files"))
    writeFileSync(join(real, "test/content/projects.json"), broken)
    writeFileSync(join(real, "test/seo/en.json"), broken)
    const built = runBuild(real)
    expect(built.status, built.output).toBe(0)

    const test = copyApp(join(TMP, "broken-real-files"))
    writeFileSync(join(test, "content/projects.json"), broken)
    writeFileSync(join(test, "seo/en.json"), broken)
    mountTestContent(test)
    const isolated = runBuild(test, TEST_BUILD)
    expect(saysText(isolated.output), "says a text").toBe(false)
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
    ...["profile", "site"].flatMap((file): [string, (app: string) => void, object, string][] => [
      [
        `only ${file}.json of the site in the isolated build`,
        (app) => {
          const own = readFileSync(join(app, "content", `${file}.json`))
          mountTestContent(app)
          writeFileSync(join(app, "content", `${file}.json`), own)
        },
        TEST_BUILD,
        `in place of content: ${file}.json`,
      ],
      [
        `only ${file}.json of the test files in the real build`,
        (app) => cpSync(join(app, `test/content/${file}.json`), join(app, `content/${file}.json`)),
        {},
        `without WEB_CONTENT=test: ${file}.json`,
      ],
    ]),
    [
      "only the English SEO texts of the site in the isolated build",
      (app) => {
        const own = readFileSync(join(app, "seo/en.json"))
        mountTestContent(app)
        writeFileSync(join(app, "seo/en.json"), own)
      },
      TEST_BUILD,
      "WEB_CONTENT=test needs the files of apps/web/test/seo in place of seo: en.json",
    ],
    [
      "the test content without its SEO texts",
      (app) => {
        mountTest(app, "content")
        rmSync(join(app, "seo"), { recursive: true })
        mkdirSync(join(app, "seo"))
      },
      TEST_BUILD,
      "en.json: cannot be read",
    ],
    [
      "an empty WEB_SEO_SHA256 in the isolated build",
      mountTestContent,
      { extra: { ...TEST_BUILD.extra, WEB_SEO_SHA256: "" } },
      "Invalid WEB_SEO_SHA256",
    ],
  ])(
    "stop with %s",
    (name, change, options, problem) => {
      const app = copyApp(join(TMP, name.replaceAll(/\W+/g, "-")))
      change(app)
      const { status, output } = runBuild(app, options)
      expect(status).not.toBe(0)
      expect(saysText(output), "says a text").toBe(false)
      expect(output).toContain(problem)
      expect(existsSync(join(app, "dist/client/index.html"))).toBe(false)
    },
    90_000
  )
})

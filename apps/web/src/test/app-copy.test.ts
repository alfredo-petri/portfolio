import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import { TEST_CONTENT_SENTINEL } from "../content/origin.ts"
import { readContent } from "../content/read.ts"
import { astroEnvironment, copyApp, copySources, exitStatusOf, showContent } from "./app-copy.ts"
import { emptyContent } from "./content.ts"
import { inventedSeo, seoFilesOf } from "./seo.ts"
import { testContentFiles } from "./test-content.ts"

const WEB = resolve(import.meta.dirname, "../..")
const read = (path: string): string => readFileSync(join(WEB, path), "utf8")

const filesIn = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort()

describe("copy of the app", () => {
  const root = mkdtempSync(join(tmpdir(), "web-app-copy-"))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it("does not even open the files of the site, a .env or what was generated", () => {
    const source = join(root, "source")
    const write = (file: string) => {
      const path = join(source, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, "invented")
      return path
    }
    const taken = [
      "CHANGELOG.md",
      "content.config.ts",
      "e2e/rum.spec.ts",
      "src/content/index.ts",
      "src/env.d.ts",
      "src/environment.ts",
      "src/pem.ts",
      "src/seo/index.ts",
      "src/tsbuildinfo.ts",
      "test/content/site.json",
      "test/seo/en.json",
    ]
    for (const file of taken) write(file)
    for (const file of [
      "content/site.json",
      "content/deep/other.json",
      "seo/en.json",
      ".env",
      ".env.local",
      ".env.production.local",
      ".envrc",
      "src/.env",
      "src/deep/.env.test",
      "test/content/.env.local",
      ".cache/a.txt",
      "src/.cache/a.txt",
      "node_modules/a/index.js",
      "e2e/node_modules/a/index.js",
      "dist/index.html",
      "src/dist/a.js",
      ".astro/types.d.ts",
      ".vercel/project.json",
      "coverage/index.html",
      "test-results/a.txt",
      "playwright-report/index.html",
      ".yarn/cache/a.zip",
      ...["", "src/deep/"].flatMap((folder) =>
        [
          "tsconfig.tsbuildinfo",
          ".pnpm-debug.log",
          ".pnpm-debug.log.1",
          "npm-debug.log",
          "yarn-debug.log",
          "yarn-error.log",
          ".pnp.cjs",
          ".DS_Store",
          "local.pem",
        ].map((name) => folder + name)
      ),
    ]) {
      // Nobody can read it, so a copy that only removed it later would stop here.
      chmodSync(write(file), 0o000)
    }
    const target = join(root, "target")
    copySources(source, target)
    expect(filesIn(target)).toEqual(taken)
  })

  it("takes no link, which could lead to the files of the site", () => {
    const source = join(root, "linked-source")
    for (const folder of ["content", "src"]) mkdirSync(join(source, folder), { recursive: true })
    writeFileSync(join(source, "content/site.json"), "invented")
    writeFileSync(join(source, "src/index.ts"), "invented")
    symlinkSync(join(source, "content/site.json"), join(source, "src/file.json"))
    symlinkSync("../content", join(source, "src/folder"))
    symlinkSync(join(source, "absent"), join(source, "src/nowhere"))
    const target = join(root, "linked-target")
    copySources(source, target)
    expect(readdirSync(target, { recursive: true }).sort()).toEqual(["src", "src/index.ts"])
  })

  it("has invented files in place of the ones of the site, and the test files as they are", () => {
    const app = copyApp(join(root, "copy"))
    const written = (folder: string) =>
      Object.fromEntries(
        filesIn(join(app, folder)).map((file) => [
          file,
          readFileSync(join(app, folder, file), "utf8"),
        ])
      )
    const named = (files: object, textOf: (value: unknown) => unknown) =>
      Object.fromEntries(
        Object.entries(files).map(([name, value]) => [`${name}.json`, textOf(value)])
      )
    expect(written("content")).toEqual(named(emptyContent(), (value) => JSON.stringify(value)))
    expect(written("seo")).toEqual(named(seoFilesOf(inventedSeo()), (value) => value))
    for (const folder of ["test/content", "test/seo"]) {
      expect(filesIn(join(app, folder)), folder).toEqual(filesIn(join(WEB, folder)))
    }
  })

  it("links the packages while keeping the cache directories in the copy", () => {
    const modules = join(copyApp(join(root, "own-packages")), "node_modules")
    expect(lstatSync(modules).isDirectory()).toBe(true)
    expect(lstatSync(join(modules, "@astrojs")).isDirectory()).toBe(true)
    for (const name of ["astro", "@astrojs/node", ".bin"]) {
      expect(lstatSync(join(modules, name)).isSymbolicLink(), name).toBe(true)
    }
    expect(readdirSync(modules).filter((name) => name.startsWith("."))).toEqual([".bin"])
  })
})

describe("command of a build", () => {
  const inherited = {
    PATH: "/bin",
    FORCE_COLOR: "3",
    NODE_ENV: "test",
    WRITE_AGAIN: "seo",
    TEST_ASTRO_CACHE_DIR: "inherited",
    WEB_ADAPTER: "node",
    WEB_RUM: "true",
    WEB_CONTENT: "test",
    WEB_CONTENT_SHA256: "inherited",
    WEB_SEO_SHA256: "inherited",
    WEB_ADDED_LATER: "inherited",
    VERCEL: "1",
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_SHA: "inherited",
    GITHUB_SHA: "inherited",
    SERVICE_VERSION: "inherited",
    SERVICE_COMMIT_SHA: "inherited",
    PUBLIC_ORIGIN: "inherited",
  }
  const kept = { PATH: "/bin", ASTRO_TELEMETRY_DISABLED: "1" }

  it("takes no choice from the machine, and every one that the test gives", () => {
    expect(astroEnvironment({}, inherited)).toEqual({ ...kept, FORCE_COLOR: "3" })
    const given = {
      WRITE_AGAIN: "content",
      TEST_ASTRO_CACHE_DIR: "own-cache",
      WEB_SEO_SHA256: "",
      VERCEL_ENV: "production",
    }
    expect(astroEnvironment(given, inherited)).toEqual({ ...kept, FORCE_COLOR: "3", ...given })
  })

  it("has only the color that the test gives, when it gives one", () => {
    for (const color of [{ NO_COLOR: "1" }, { FORCE_COLOR: "1" }]) {
      const ambient = { ...inherited, NO_COLOR: "inherited" }
      expect(astroEnvironment(color, ambient)).toEqual({ ...kept, ...color })
    }
  })

  it("only has a status when it ended by itself, and never says what it wrote", () => {
    expect(exitStatusOf({ status: 0, signal: null })).toBe(0)
    expect(exitStatusOf({ status: 1, signal: null })).toBe(1)
    const failure = (code?: string) => Object.assign(new Error("SENTINEL"), code ? { code } : {})
    for (const [result, ending] of [
      [{ status: null, signal: "SIGKILL", error: failure("ETIMEDOUT") }, "it passed its limit"],
      // A child of the command may keep the output open after it.
      [{ status: 0, signal: null, error: failure("ETIMEDOUT") }, "it passed its limit"],
      [{ status: null, signal: null, error: failure("ENOENT") }, "it could not run (ENOENT)"],
      [{ status: null, signal: null, error: failure() }, "it could not run (no code)"],
      [{ status: null, signal: "SIGTERM" }, "it was ended by SIGTERM"],
      [{ status: null, signal: null }, "it has no status"],
    ] as const) {
      expect(() => exitStatusOf(result), ending).toThrow(
        new Error(`the command gave no answer: ${ending}`)
      )
    }
  })
})

describe("pages that the build tests write", () => {
  it("only import what the content exports, which no type checks in them", () => {
    const exported = [...read("src/content/index.ts").matchAll(/^export const (\w+)/gm)].map(
      ([, name]) => name
    )
    const imported = ["src/test/app-copy.ts", "src/site/content.build.test.ts"].flatMap((file) =>
      [...read(file).matchAll(/import \{ ([^}]+) \} from "@\/content"/g)].flatMap(
        ([, names = ""]) => names.split(", ")
      )
    )
    expect(imported.length).toBeGreaterThan(0)
    expect(imported.filter((name) => !exported.includes(name))).toEqual([])
  })

  const app = mkdtempSync(join(tmpdir(), "web-shown-content-"))
  afterAll(() => rmSync(app, { recursive: true, force: true }))

  it("show the whole content in the real home, which has a mark for each invented file", () => {
    const page = join(app, "src/pages/index.astro")
    mkdirSync(join(app, "src/pages"), { recursive: true })
    cpSync(join(WEB, "src/pages/index.astro"), page)
    const before = readFileSync(page, "utf8")
    showContent(app)
    const after = readFileSync(page, "utf8")
    const added = after.split("\n").filter((line) => !before.split("\n").includes(line))
    expect(added).toEqual([
      'import { content } from "@/content"',
      '<pre data-content="all">{JSON.stringify(content)}</pre>',
    ])
    expect(after.replace(`${added[0]}\n`, "").replace(`${added[1]}\n`, "")).toBe(before)

    // What that expression says of each content.
    const marksOf = (files: Parameters<typeof readContent>[0]) => {
      const shown = JSON.stringify(readContent(files, new Date()))
      return [...new Set(shown.match(new RegExp(`${TEST_CONTENT_SENTINEL}\\w+`, "g")))].sort()
    }
    expect(marksOf(testContentFiles())).toEqual(
      ["experience", "profile", "projects", "site"].map((file) => TEST_CONTENT_SENTINEL + file)
    )
    const { profile, experience, projects, site } = emptyContent()
    const [one, two, three, four] = [profile, experience, projects, site].map((file) =>
      JSON.stringify(file)
    ) as [string, string, string, string]
    expect(marksOf({ profile: one, experience: two, projects: three, site: four })).toEqual([])
  })
})

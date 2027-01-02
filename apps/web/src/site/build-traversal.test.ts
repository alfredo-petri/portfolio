import { pathToFileURL } from "node:url"

import { beforeEach, describe, expect, it, vi } from "vitest"

import { inventedSeo } from "../test/seo.ts"
import { finalSeoCheck } from "./seo-final.ts"
import { checkFinalSeo } from "./seo-final-integration.ts"
import { TEST_SEO_SENTINEL } from "./seo-origin.ts"
import {
  assertBuildTree,
  assertOutputFile,
  buildTraversal,
  viteTraversal,
  withOutputAccess,
} from "./build-traversal.ts"

const fs = vi.hoisted(() => ({ lstatSync: vi.fn(), readdirSync: vi.fn(), readFileSync: vi.fn() }))
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  ...fs,
}))

const PUBLIC = "Unsafe filesystem entry in the build public directory"
const OUTPUT = "Unsafe filesystem entry in the build output"
const APP = "/copy/apps/web"
const dirs = ["/", "/copy", "/copy/apps", APP, "/alternate"]
type Entry = "dir" | "file" | "link" | "special" | "hardlink"
let entries: Map<string, Entry>

beforeEach(() => {
  entries = new Map<string, Entry>(dirs.map((path) => [path, "dir"]))
  fs.readFileSync.mockReset().mockReturnValue(Buffer.from("invented file"))
  fs.lstatSync.mockReset().mockImplementation((path: string) => {
    const kind = entries.get(path)
    if (!kind) return undefined
    return {
      isDirectory: () => kind === "dir",
      isFile: () => kind === "file" || kind === "hardlink",
      nlink: kind === "hardlink" ? 2 : 1,
    }
  })
  fs.readdirSync.mockReset().mockImplementation((dir: string) => {
    if (entries.get(dir) !== "dir") throw new Error("synthetic attempt to follow a link")
    const prefix = `${dir}/`
    return [...entries.keys()]
      .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
      .map((path) => path.slice(prefix.length))
  })
})

const expectClosed = (action: () => void, message: string) => {
  let failure: unknown
  try {
    action()
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({ message, stack: "" })
  expect(failure).not.toHaveProperty("cause")
}

const runHook = (hook: unknown, options: unknown) => {
  if (typeof hook !== "function") throw new Error("Missing build hook")
  return Reflect.apply(hook, {}, [options])
}

describe("build filesystem boundaries", () => {
  it("checks path components before the public tree, even with a trailing slash", () => {
    const parent = `${APP}/SENTINEL`
    entries.set(parent, "link")
    const root = `${parent}/public/`
    expect(() => assertBuildTree(root, "public", true)).toThrow(PUBLIC)
    expect(fs.lstatSync).not.toHaveBeenCalledWith(`${parent}/public`, expect.anything())
    expect(fs.readdirSync).not.toHaveBeenCalled()
    expectClosed(() => assertBuildTree(root, "public", true), PUBLIC)
  })

  it.each(["link", "hardlink", "special"] as const)("refuses a %s in both trees", (kind) => {
    const root = `${APP}/effective`
    const path = `${root}/SENTINEL`
    entries.set(root, "dir")
    entries.set(path, kind)
    expect(() => assertBuildTree(root, "public")).toThrow(PUBLIC)
    expect(() => assertBuildTree(root, "output")).toThrow(OUTPUT)
    expect(fs.readdirSync).not.toHaveBeenCalledWith(path)
  })

  it("allows absent public and ordinary output without inspecting linked dependencies", () => {
    const out = "/alternate/custom"
    entries.set(`${APP}/node_modules`, "link")
    entries.set("/alternate/unrelated", "link")
    entries.set(out, "dir")
    entries.set(`${out}/index.html`, "file")
    assertBuildTree(`${APP}/public`, "public", true)
    assertBuildTree(new URL(`file://${out}/`), "output")
    expect(fs.readdirSync.mock.calls).toEqual([[out]])
    expect(fs.lstatSync.mock.calls.map(([path]) => path)).not.toContain(`${APP}/node_modules`)
  })

  it("sanitizes a failed filesystem inspection", () => {
    entries.set(`${APP}/public`, "dir")
    fs.readdirSync.mockImplementation(() => {
      throw new Error("SENTINEL absolute path")
    })
    expectClosed(() => assertBuildTree(`${APP}/public`, "public", true), PUBLIC)
  })

  it("allows only a new or existing single-link file at a write leaf", () => {
    entries.set("/alternate/server", "dir")
    const leaf = "/alternate/server/pages.json"
    assertOutputFile(leaf, true)
    entries.set(leaf, "file")
    assertOutputFile(leaf, true)
    for (const kind of ["link", "hardlink", "special", "dir"] as const) {
      entries.set(leaf, kind)
      expect(() => assertOutputFile(leaf, true)).toThrow(OUTPUT)
    }
  })

  it("closes I/O errors from own integrations and preserves independent errors", () => {
    const fsError = Object.assign(new Error("SENTINEL output path"), { syscall: "open" })
    const independent = new Error("Unrelated integration failure")
    const attempt = (error: Error) => () =>
      withOutputAccess(() => {
        throw error
      })
    expectClosed(attempt(fsError), OUTPUT)
    expect(attempt(independent)).toThrow(independent)
  })
})

describe("build hook boundaries", () => {
  it("checks the final client, server and root once, without opening an unsafe extra file", () => {
    const out = "/alternate/custom"
    const client = `${out}/browser`
    const server = "/alternate/runtime"
    const files = [
      `${out}/adapter.json`,
      `${client}/index.html`,
      `${client}/pt-br/index.html`,
      `${client}/404.html`,
      `${client}/sitemap-0.xml`,
      `${client}/copied.css`,
      `${server}/pages.json`,
      `${server}/entry.mjs`,
    ]
    for (const path of [out, client, `${client}/pt-br`, server]) entries.set(path, "dir")
    for (const path of files) entries.set(path, "file")
    const check = vi.fn(() => [])
    const pages = {
      home: { en: "/", "pt-BR": "/pt-br" },
      about: {},
      experience: {},
      projects: {},
      blog: {},
      contact: {},
    }
    const guard = checkFinalSeo(pages, { artifactProblems: check, pathProblems: () => [] }, true)
    runHook(guard.hooks["astro:config:done"], {
      config: {
        outDir: new URL(`file://${out}/`),
        build: { server: new URL(`file://${server}/`) },
      },
    })
    const done = () =>
      runHook(guard.hooks["astro:build:done"], { dir: new URL(`file://${client}/`) })
    done()
    expect(fs.readFileSync.mock.calls.map(([path]) => path).sort()).toEqual(files.toSorted())
    expect(check).toHaveBeenCalledWith(expect.any(Buffer), { kind: "html", notFound: true })
    expect(check).toHaveBeenCalledWith(expect.any(Buffer), {
      kind: "html",
      route: "home",
      locale: "pt-BR",
    })
    const unsafe = `${server}/SENTINEL`
    entries.set(unsafe, "link")
    expectClosed(done, OUTPUT)
    expect(fs.readFileSync).not.toHaveBeenCalledWith(unsafe)
  })

  it.each([false, true])(
    "proves the files of discovery only at the root of the client, and requires none (Node: %s)",
    (nodeAdapter) => {
      const out = "/alternate/custom"
      const client = nodeAdapter ? `${out}/browser` : out
      const server = "/alternate/runtime"
      const names = ["sitemap-0.xml", "sitemap-index.xml", "robots.txt"]
      const copies = [
        `${client}/_astro/robots.txt`,
        `${client}/Robots.txt`,
        `${client}/sitemap-1.xml`,
        ...(nodeAdapter ? [`${server}/sitemap-0.xml`, `${out}/sitemap-index.xml`] : []),
      ]
      for (const path of [out, client, `${client}/_astro`, ...(nodeAdapter ? [server] : [])]) {
        entries.set(path, "dir")
      }
      for (const path of [`${client}/404.html`, ...copies]) entries.set(path, "file")
      fs.readFileSync.mockImplementation((path: string) => Buffer.from(path))
      const check = vi.fn(() => [])
      const pages = { home: {}, about: {}, experience: {}, projects: {}, blog: {}, contact: {} }
      const guard = checkFinalSeo(
        pages,
        { artifactProblems: check, pathProblems: () => [] },
        nodeAdapter
      )
      runHook(guard.hooks["astro:config:done"], {
        config: {
          outDir: pathToFileURL(`${out}/`),
          build: { server: nodeAdapter ? pathToFileURL(`${server}/`) : undefined },
        },
      })
      const done = () =>
        runHook(guard.hooks["astro:build:done"], { dir: pathToFileURL(`${client}/`) })
      // Their absence is not a problem.
      done()
      for (const path of copies)
        expect(check).toHaveBeenCalledWith(Buffer.from(path), { kind: "file" })
      for (const name of names) entries.set(`${client}/${name}`, "file")
      done()
      for (const discovery of names) {
        const bytes = Buffer.from(`${client}/${discovery}`)
        expect(check).toHaveBeenCalledWith(bytes, { kind: "file", discovery, pages })
        expect(check).not.toHaveBeenCalledWith(bytes, { kind: "file" })
      }
    }
  )

  const phrase = "Distinct café heading"
  const common = "Shared interface caption"
  const delivered = (out: string, client: string, server?: string) => {
    const texts = inventedSeo("path probe")
    const guard = checkFinalSeo(
      { home: {}, about: {}, experience: {}, projects: {}, blog: {}, contact: {} },
      finalSeoCheck({
        site: "https://example.invalid",
        texts: {
          en: { ...texts.en, home: { heading: phrase, title: common, description: "json" } },
          "pt-BR": {
            ...texts["pt-BR"],
            home: { ...texts["pt-BR"].home, title: "ThemeToggle" },
          },
        },
        digests: [],
        common: [common],
        notFoundTitles: ["Missing"],
      }),
      server !== undefined
    )
    runHook(guard.hooks["astro:config:done"], {
      config: {
        outDir: pathToFileURL(`${out}/`),
        build: { server: server === undefined ? undefined : pathToFileURL(`${server}/`) },
      },
    })
    fs.readFileSync.mockImplementation((path: string) =>
      Buffer.from(path === `${client}/404.html` ? "<title>Missing</title><h1>Missing</h1>" : "0")
    )
    entries.set(`${client}/404.html`, "file")
    return () => runHook(guard.hooks["astro:build:done"], { dir: pathToFileURL(`${client}/`) })
  }

  it("finds a protected phrase in a copied file name in the resolved static output", () => {
    const parent = `/alternate/${phrase}`
    const out = `${parent}/custom-output`
    const assets = `${out}/_astro`
    for (const dir of [parent, out, assets]) entries.set(dir, "dir")
    const done = delivered(out, out)
    for (const file of [
      `${assets}/ThemeToggle.Kp2g.js`,
      `${assets}/ThemeToggle.js`,
      `${out}/${common}.txt`,
      `${out}/title:"${common}".json`,
      `${out}/Distinct.txt`,
    ]) {
      entries.set(file, "file")
    }
    done()

    entries.set(`${out}/${phrase}.png`, "file")
    expectClosed(done, "SEO in the final build output:\n  file 4: en SEO heading, in the file path")
  })

  it("checks later relative paths in overlapping Node output roots without rereading a file", () => {
    const out = "/alternate/custom-output"
    const client = `${out}/${TEST_SEO_SENTINEL}browser`
    const serverFile = `${out}/${encodeURIComponent(phrase)}.mjs`
    for (const dir of [out, client]) entries.set(dir, "dir")
    const done = delivered(client, client, out)
    const copied = `${client}/copied.png`
    entries.set(copied, "file")
    entries.set(serverFile, "file")

    expectClosed(
      done,
      "SEO in the final build output:\n" +
        "  404: the mark of the test SEO, in the file path\n" +
        "  file 1: the mark of the test SEO, in the file path\n" +
        "  script 1: en SEO heading, in the file path"
    )
    expect(fs.readFileSync.mock.calls.map(([path]) => path).sort()).toEqual(
      [`${client}/404.html`, copied, serverFile].sort()
    )
  })

  it("registers the public check for an Astro build without requiring Vite build mode", () => {
    const setup = buildTraversal(false, viteTraversal().application).hooks["astro:config:setup"]
    const updateConfig = vi.fn()
    runHook(setup, { command: "dev", updateConfig })
    expect(updateConfig).not.toHaveBeenCalled()
    runHook(setup, { command: "build", updateConfig })
    expect(updateConfig).toHaveBeenCalledWith({
      vite: { plugins: [expect.objectContaining({ name: "portfolio-build-traversal" })] },
    })
  })

  it("uses the resolved Vite public directory in content sync and workers", () => {
    const unsafe = "/alternate/effective-public"
    entries.set(`${APP}/public`, "link")
    entries.set(unsafe, "dir")
    const { application, worker: workerPlugin } = viteTraversal()
    const worker = workerPlugin()
    application.configResolved({ command: "serve", publicDir: unsafe })
    worker.configResolved({ command: "build", publicDir: "" })
    entries.set(`${unsafe}/SENTINEL`, "link")
    expect(() => worker.configResolved({ command: "build", publicDir: unsafe })).toThrow(PUBLIC)
    expect(fs.readdirSync.mock.calls).toEqual([[unsafe], [unsafe]])
  })

  it("closes decorated worker refusals at the parent build boundary", async () => {
    const traversal = viteTraversal()
    const outDir = "/alternate/client"
    const environment = { config: { root: APP, build: { outDir, rolldownOptions: {} } } }
    const builder = {
      async build() {
        try {
          traversal.worker().configResolved({ command: "build", publicDir: `${APP}/worker-public` })
        } catch (error) {
          throw new Error("decorated worker diagnostic with a free path", { cause: error })
        }
      },
    }
    Reflect.apply(traversal.application.buildApp.handler, {}, [builder])
    entries.set(`${APP}/worker-public`, "link")
    const result = Reflect.apply(builder.build, builder, [environment])
    await expect(result).rejects.toMatchObject({ message: PUBLIC, stack: "" })
    await expect(result).rejects.not.toHaveProperty("cause")
  })

  it("checks the Vite environment before and after it produces output", async () => {
    const client = "/alternate/client"
    const extra = "/alternate/bundle"
    entries.set(client, "dir")
    entries.set(extra, "dir")
    const environment = {
      config: { root: APP, build: { outDir: client, rolldownOptions: { output: { dir: extra } } } },
    }
    const build = vi.fn(async () => {
      entries.set(`${client}/SENTINEL`, "link")
    })
    const builder = { build }
    Reflect.apply(viteTraversal().application.buildApp.handler, {}, [builder])
    await expect(Reflect.apply(builder.build, builder, [environment])).rejects.toThrow(OUTPUT)
    expect(build).toHaveBeenCalledOnce()
    expect(fs.readdirSync.mock.calls).toEqual([[client], [extra], [client]])
  })

  it("does not enumerate the parent of the private prerender output", async () => {
    const parent = `${APP}/.astro`
    const outDir = `${parent}/.prerender`
    entries.set(parent, "dir")
    entries.set(outDir, "dir")
    entries.set(`${parent}/unrelated`, "link")
    const builder = { build: vi.fn() }
    runHook(viteTraversal().application.buildApp.handler, builder)
    await Reflect.apply(builder.build, builder, [
      { config: { root: APP, build: { outDir, rolldownOptions: {} } } },
    ])
    expect(fs.readdirSync.mock.calls).toEqual([[outDir], [outDir]])
  })

  it.each([false, true])("checks the effective Astro output (Node: %s)", (node) => {
    const traversal = buildTraversal(node, viteTraversal().application)
    const out = "/alternate/custom"
    const client = node ? "/alternate/browser" : out
    const server = "/alternate/runtime"
    runHook(traversal.hooks["astro:config:done"], {
      config: {
        outDir: new URL(`file://${out}/`),
        build: { server: new URL(`file://${server}/`) },
      },
    })
    const start = () => runHook(traversal.hooks["astro:build:start"], {})
    const done = () =>
      runHook(traversal.hooks["astro:build:done"], { dir: new URL(`file://${client}/`) })
    entries.set(out, "link")
    expect(start).toThrow(OUTPUT)
    entries.set(out, "dir")
    start()
    entries.set(client, "dir")
    entries.set(server, node ? "dir" : "link")
    done()
    entries.set(`${node ? server : client}/SENTINEL`, "link")
    expect(done).toThrow(OUTPUT)
  })
})

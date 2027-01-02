// Not an `import type`, on purpose: the harness starts processes, and the division of the tests
// (scripts/suite-projects.mts) only sees that by this line.
import { type ChildProcess } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { buildNodeWeb, COMMIT, ORIGIN, startProcess, VERSION } from "../../e2e/rum-harness.ts"

const APP = resolve(import.meta.dirname, "../..")
const NAMED =
  "^(?:WEB_|VERCEL|SERVICE_|ASTRO_|EXAMPLE_|PUBLIC_ORIGIN|GITHUB_SHA|NODE_ENV|WRITE_AGAIN|TEST_ASTRO_CACHE_DIR)"

let folder: string

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "rum-harness-"))
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(folder, { recursive: true, force: true })
})

const isAlive = (child: ChildProcess): boolean =>
  child.exitCode === null && child.signalCode === null

const expectGone = (pid: number) => {
  expect(pid).toBeGreaterThan(0)
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
}

/** A folder with a stand-in for the command of Astro. It says how it was called, then `ends`. */
const makeApp = (ends = ""): string => {
  const app = join(folder, "app")
  mkdirSync(join(app, "node_modules/.bin"), { recursive: true })
  writeFileSync(
    join(app, "node_modules/.bin/astro"),
    `#!/usr/bin/env node
const { writeFileSync } = require("node:fs")
const named = new RegExp("${NAMED}")
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => named.test(name)))
const call = { pid: process.pid, args: process.argv.slice(2), env }
writeFileSync("called.json", JSON.stringify(call))
${ends}
`,
    { mode: 0o755 }
  )
  return app
}

const callOf = (app: string) =>
  JSON.parse(readFileSync(join(app, "called.json"), "utf8")) as {
    pid: number
    args: string[]
    env: Record<string, string>
  }

const outputsIn = (app: string): string[] =>
  readdirSync(app).filter((name) => name.startsWith("web-rum-e2e-"))

const NODE_BUILD = {
  ASTRO_TELEMETRY_DISABLED: "1",
  WEB_ADAPTER: "node",
  PUBLIC_ORIGIN: ORIGIN,
  SERVICE_VERSION: VERSION,
  SERVICE_COMMIT_SHA: COMMIT,
}

describe("build of the Node web", { timeout: 20_000 }, () => {
  it("has the browser RUM unless a copy asks for none, and then gives no flag", async () => {
    const app = makeApp()
    for (const [options, rum] of [
      [undefined, { WEB_RUM: "true" }],
      [{}, { WEB_RUM: "true" }],
      [{ rum: undefined }, { WEB_RUM: "true" }],
      [{ rum: true }, { WEB_RUM: "true" }],
      [{ rum: false }, {}],
    ] as const) {
      const build = await buildNodeWeb(app, options)
      const { args, env } = callOf(app)
      expect(env).toEqual({ ...NODE_BUILD, ...rum })
      expect(args).toEqual(["build", "--outDir", build.outDir])
      expect(outputsIn(app).map((name) => join(app, name))).toEqual([build.outDir])
      build.cleanup()
      expect(outputsIn(app)).toEqual([])
    }
  })

  it("takes no choice of the build from the machine", async () => {
    for (const name of [
      "WEB_ADAPTER",
      "WEB_RUM",
      "WEB_CONTENT",
      "WEB_CONTENT_SHA256",
      "WEB_SEO_SHA256",
      "WEB_ADDED_LATER",
      "VERCEL",
      "VERCEL_ENV",
      "VERCEL_GIT_COMMIT_SHA",
      "GITHUB_SHA",
      "SERVICE_VERSION",
      "SERVICE_COMMIT_SHA",
      "PUBLIC_ORIGIN",
      "NODE_ENV",
      "WRITE_AGAIN",
      "TEST_ASTRO_CACHE_DIR",
      "EXAMPLE_KEPT",
    ]) {
      vi.stubEnv(name, "inherited")
    }
    const app = makeApp()
    await buildNodeWeb(app, { rum: false })
    expect(callOf(app).env).toEqual({ ...NODE_BUILD, EXAMPLE_KEPT: "inherited" })
  })

  it("never builds the checkout without the RUM, whatever the name given to it", async () => {
    const alias = join(folder, "alias")
    symlinkSync(APP, alias)
    for (const name of [
      undefined,
      APP,
      `${APP}/`,
      `${APP}/src/..`,
      relative(process.cwd(), APP) || ".",
      alias,
    ]) {
      await expect(buildNodeWeb(name, { rum: false }), name).rejects.toThrow(
        "only a copy of the web can be built without the RUM"
      )
    }
  })

  // The system follows a link before `..`, and `resolve` does not: one name, two folders.
  it("checks the same folder that it builds when a link comes before ..", async () => {
    const route = relative(folder, APP)
    const ups = route.split("/").filter((part) => part === "..")
    const start = join(folder, "decoy", ...ups.map(() => "down"))
    const decoy = resolve(start, route)
    mkdirSync(join(start, "sub"), { recursive: true })
    mkdirSync(decoy, { recursive: true })
    symlinkSync(join(start, "sub"), join(folder, "alias"))
    const checkout = `${folder}/alias/../${route}`
    expect(resolve(checkout)).toBe(APP)
    expect(realpathSync.native(checkout)).toBe(realpathSync.native(decoy))
    // The short limit only matters if this ever fails: the build of the checkout would end at once.
    await expect(buildNodeWeb(checkout, { rum: false, timeoutMs: 1 })).rejects.toThrow(
      "only a copy of the web can be built without the RUM"
    )

    const app = makeApp()
    symlinkSync(join(APP, "src"), join(app, "alias"))
    const build = await buildNodeWeb(`${app}/alias/..`, { rum: false })
    expect(callOf(app).args).toEqual(["build", "--outDir", build.outDir])
    expect(outputsIn(app).map((name) => join(app, name))).toEqual([build.outDir])
  })

  it("leaves nothing of a build that fails, and says why", async () => {
    const app = makeApp(`process.stderr.write("refused here"); process.exitCode = 3`)
    await expect(buildNodeWeb(app)).rejects.toThrow("the web build failed (exit 3): refused here")
    expect(outputsIn(app)).toEqual([])
  })

  it("leaves nothing of a build that could not begin", async () => {
    await expect(buildNodeWeb(folder)).rejects.toThrow(/^the web build failed \(.*ENOENT/)
    expect(outputsIn(folder)).toEqual([])
  })

  it("ends a build that passes its limit, even one that refuses to leave", async () => {
    const app = makeApp(`process.on("SIGTERM", () => {}); setInterval(() => {}, 1_000)`)
    await expect(buildNodeWeb(app, { timeoutMs: 3_000 })).rejects.toThrow(
      "the web build did not end in 3000 ms"
    )
    expectGone(callOf(app).pid)
    expect(outputsIn(app)).toEqual([])
  })
})

describe("process behind a socket", { timeout: 20_000 }, () => {
  const launch = (script: string, options: Partial<Parameters<typeof startProcess>[0]> = {}) => {
    const socket = join(folder, "a.sock")
    return startProcess({
      args: ["-e", `require("node:fs").writeFileSync("pid", String(process.pid)); ${script}`],
      cwd: folder,
      env: { PATH: process.env.PATH ?? "", TEST_SOCKET: socket },
      socket,
      ...options,
    })
  }
  const serve = (answer: string) => `
const server = require("node:http").createServer((request, response) => { ${answer} })
server.listen(process.env.TEST_SOCKET)`
  const startedPid = () => Number(readFileSync(join(folder, "pid"), "utf8"))

  it("is given once its socket answers, and can be stopped more than once", async () => {
    const started = await launch(serve("response.end()"))
    expect(isAlive(started.child)).toBe(true)
    await started.stop()
    expect(started.child.signalCode).toBe("SIGTERM")
    await started.stop()
    expectGone(startedPid())
  })

  it("is killed when it does not leave by itself", async () => {
    const script = `process.on("SIGTERM", () => {}); ${serve("response.end()")}`
    const started = await launch(script, { stopTimeoutMs: 1_000 })
    await started.stop()
    expect(started.child.signalCode).toBe("SIGKILL")
  })

  it("is stopped when its socket takes the request and never answers", async () => {
    const silent = serve(`require("node:fs").writeFileSync("asked", "")`)
    await expect(launch(silent, { readyTimeoutMs: 3_000 })).rejects.toThrow(
      "child never became ready"
    )
    expect(existsSync(join(folder, "asked"))).toBe(true)
    expectGone(startedPid())
  })

  it("says why it ended before its socket answered", async () => {
    const refusing = launch(`process.stderr.write("refused here"); process.exitCode = 3`)
    await expect(refusing).rejects.toThrow("child exited early (exit 3): refused here")
  })

  it("says that it could not begin, without waiting for the limit", async () => {
    const began = Date.now()
    await expect(launch("", { command: join(folder, "absent") })).rejects.toThrow(
      /^child exited early \(.*ENOENT/
    )
    expect(Date.now() - began).toBeLessThan(5_000)
  })
})

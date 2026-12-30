// Measures RF1 and RF2 of one surface in the job that has it (Spec 005, section 7, CA-35 and CA-40),
// writes the samples for the last job and fails here too if one of them does not pass:
//   static  the build without an adapter, with the RUM, served by `astro preview`
//   real    the release image behind the test Nginx, in a stack of its own
//   test    the image with test content, the same way and only isolated
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { currentPlan } from "../apps/web/measure/current-plan.ts"
import { problemsOf } from "../apps/web/measure/judge.ts"
import { surfacePlan, type Surface } from "../apps/web/measure/plan.ts"
import { type MeasurementPart, readProducer, serializePart, type Subject } from "./measurement.mts"
import { descriptorDigest, parseOptions, sha256Digest } from "./release-descriptor.mts"
import { runReleaseLifecycle } from "./release-e2e-lifecycle.mts"
import {
  createReleaseStack,
  readImageState,
  type ReleaseStack,
  ROOT,
} from "./release-e2e-stack.mts"
import type { TestImageState } from "./release-test-image.mts"

const APP = join(ROOT, "apps/web")
const ASTRO = join(APP, "node_modules/.bin/astro")
const START_TIMEOUT_MS = 15_000

// The variables that change the build are only the ones given here.
const buildEnvironment = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:WEB_|VERCEL|SERVICE_)|^(?:PUBLIC_ORIGIN|GITHUB_SHA|NODE_ENV)$/.test(name)
    )
  ),
  ASTRO_TELEMETRY_DISABLED: "1",
  ...extra,
})

// The default build of the checkout has no RUM and stays as it is: this one has a folder of its own.
const withStaticBuild = async <T,>(use: (base: string) => Promise<T>): Promise<T> => {
  // Below the app: Astro renames files, which it cannot do from another file system.
  const cache = join(APP, "node_modules/.cache")
  mkdirSync(cache, { recursive: true })
  const outDir = mkdtempSync(join(cache, "measure-static-"))
  try {
    execFileSync(ASTRO, ["build", "--outDir", outDir], {
      cwd: APP,
      env: buildEnvironment({ WEB_RUM: "true" }),
      stdio: "inherit",
    })
    // Without --ignore-lock, Astro may leave the server behind as a process of its own.
    const args = ["preview", "--ignore-lock", "--outDir", outDir, "--host", "127.0.0.1"]
    const server = spawn(ASTRO, [...args, "--port", "0"], {
      cwd: APP,
      env: buildEnvironment({ NO_COLOR: "1" }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
    const closed = once(server, "close")
    try {
      const base = await new Promise<string>((resolveBase, reject) => {
        let output = ""
        const read = (chunk: string) => {
          output += chunk
          const [found] = /http:\/\/127\.0\.0\.1:\d+(?=\/)/.exec(output) ?? []
          if (found) resolveBase(found)
        }
        server.stdout.setEncoding("utf8").on("data", read)
        server.stderr.setEncoding("utf8").on("data", read)
        server.once("error", reject)
        server.once("close", () => reject(new Error(`the preview ended early: ${output}`)))
        setTimeout(
          () => reject(new Error(`the preview gave no address: ${output}`)),
          START_TIMEOUT_MS
        ).unref()
      })
      return await use(base)
    } finally {
      // The whole group: the command of the package is a shell that starts Node.
      if (server.pid !== undefined && server.exitCode === null) process.kill(-server.pid, "SIGKILL")
      await closed
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

const withStack = async <T,>(
  mode: "production" | "isolated",
  use: (base: string) => Promise<T>
): Promise<T> => {
  const result = await runReleaseLifecycle<ReleaseStack, T>({
    createStack: (onCreate) => createReleaseStack(onCreate, mode),
    run: (stack) => use(`https://127.0.0.1:${stack.httpsPort}`),
  })
  if (result === undefined) throw new Error("the measurement was interrupted")
  return result
}

const subjectOf = (surface: Surface): Subject => {
  if (surface === "static") return { kind: "static" }
  const state = readImageState()
  const descriptorSha256 = descriptorDigest(state.descriptor)
  if (surface === "real") {
    const webDigest = state.digests?.web
    if (!webDigest) throw new Error("the state has no digest of the web image")
    return { kind: "real", descriptorSha256, webDigest }
  }
  const { images, transfer } = state as TestImageState
  if (!images.web || !transfer) throw new Error("the state is not of the image with test content")
  return {
    kind: "test",
    descriptorSha256,
    imageId: images.web,
    transferSha256: transfer.sha256,
    realSha256: transfer.realSha256,
  }
}

export const measureSurface = async (
  surface: Surface,
  serve: <T>(use: (base: string) => Promise<T>) => Promise<T> = surface === "static"
    ? withStaticBuild
    : (use) => withStack(surface === "real" ? "production" : "isolated", use)
): Promise<{ part: MeasurementPart; problems: string[] }> => {
  const subject = subjectOf(surface)
  const producer = readProducer()
  const plan = surfacePlan(currentPlan(), surface)
  // Playwright and Lighthouse, only once the command is known to be right.
  const { collectSamples } = await import("../apps/web/measure/collect.ts")
  return serve(async (base) => {
    const { rf1, rf2, environment } = await collectSamples(plan, ({ path }) => base + path)
    const bases = { static: "", real: "", test: "", [surface]: base }
    return {
      part: {
        version: 1,
        subject,
        producer,
        base,
        environment: { ...environment },
        rf1: [...rf1],
        rf2: [...rf2],
      },
      problems: problemsOf({ plan, bases, rf1, rf2 }),
    }
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [surface, ...rest] = process.argv.slice(2)
  if (surface !== "static" && surface !== "real" && surface !== "test") {
    throw new Error(`unknown option ${surface ?? ""}: use static, real or test and --out <file>`)
  }
  const out = parseOptions(rest, ["out"]).get("out")
  if (out === undefined) throw new Error("--out is required")
  const { part, problems } = await measureSurface(surface)
  const text = serializePart(part)
  mkdirSync(dirname(resolve(out)), { recursive: true })
  writeFileSync(resolve(out), text)
  // Also of a refused one: the last job shows it.
  const outputs = `measurement-sha256=${sha256Digest(text)}\nattempt=${part.producer.attempt}\n`
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, outputs)
  for (const problem of problems) {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${problem}` : problem)
  }
  console.log(
    `${part.rf1.length} samples of RF1 and ${part.rf2.length} of RF2, ${problems.length} problems`
  )
  process.exitCode = problems.length === 0 ? 0 : 1
}

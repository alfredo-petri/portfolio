// Measures RF1 and RF2 of one surface in the job that has it (Spec 005, section 7, CA-35 and CA-40),
// writes the samples for the last job and fails here too if one of them does not pass:
//   static  the build without an adapter, with the RUM, served by `astro preview`
//   real    the release image behind the test Nginx, in a stack of its own
//   test    the image with test content, the same way and only isolated
import { execFileSync, spawn } from "node:child_process"
import { type EventEmitter, once } from "node:events"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { Readable } from "node:stream"
import { pathToFileURL } from "node:url"

import { currentPlan } from "../apps/web/measure/current-plan.ts"
import { failureOf, MeasurementError, runCommand } from "../apps/web/measure/failures.ts"
import { problemsOf } from "../apps/web/measure/judge.ts"
import { surfacePlan, type Surface } from "../apps/web/measure/plan.ts"
import {
  type MeasurementPart,
  readProducer,
  serializePart,
  staticBuild,
  type Subject,
} from "./measurement.mts"
import { descriptorDigest, parseOptions, sha256Digest } from "./release-descriptor.mts"
import { runReleaseLifecycle, type StoppableStack } from "./release-e2e-lifecycle.mts"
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
const buildEnvironment = (
  extra: Record<string, string> = {},
  ambient: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(ambient).filter(
      ([name]) => !/^(?:WEB_|VERCEL|SERVICE_)|^(?:PUBLIC_ORIGIN|GITHUB_SHA|NODE_ENV)$/.test(name)
    )
  ),
  ASTRO_TELEMETRY_DISABLED: "1",
  ...extra,
})

// The RUM only starts in a page that says a whole commit, so the build gets the one of the checkout.
export const staticEnvironment = (
  commit: string,
  ambient: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv => buildEnvironment({ WEB_RUM: "true", GITHUB_SHA: commit }, ambient)

type Preview = EventEmitter & { readonly stdout: Readable; readonly stderr: Readable }

// Where the preview listens. Whatever else it writes is not said, because it may have anything.
export const previewAddress = async (
  server: Preview,
  timeout = START_TIMEOUT_MS
): Promise<string> => {
  let limit: NodeJS.Timeout | undefined
  try {
    return await new Promise<string>((resolveBase, reject) => {
      let output = ""
      const read = (chunk: string) => {
        output += chunk
        const [found] = /http:\/\/127\.0\.0\.1:\d+(?=\/)/.exec(output) ?? []
        if (found) resolveBase(found)
      }
      server.stdout.setEncoding("utf8").on("data", read)
      server.stderr.setEncoding("utf8").on("data", read)
      server.once("error", reject)
      server.once("close", () => reject(new MeasurementError("the preview ended early")))
      limit = setTimeout(() => reject(new MeasurementError("the preview gave no address")), timeout)
    })
  } finally {
    clearTimeout(limit)
  }
}

type Measured = StoppableStack & { readonly base: string }

// The default build of the checkout has no RUM and stays as it is: this one has a folder of its own.
const createStaticServer = async (
  onCreate: (server: Measured) => void,
  commit: string
): Promise<Measured> => {
  // Below the app: Astro renames files, which it cannot do from another file system.
  const cache = join(APP, "node_modules/.cache")
  mkdirSync(cache, { recursive: true })
  const outDir = mkdtempSync(join(cache, "measure-static-"))
  let end = async (): Promise<void> => {}
  const stop = async () => {
    await end()
    rmSync(outDir, { recursive: true, force: true })
  }
  onCreate({ base: "", stop })
  execFileSync(ASTRO, ["build", "--outDir", outDir], {
    cwd: APP,
    env: staticEnvironment(commit),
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
  end = async () => {
    // The whole group: the command of the package is a shell that starts Node.
    if (server.pid !== undefined && server.exitCode === null) process.kill(-server.pid, "SIGKILL")
    await closed
  }
  const base = await previewAddress(server)
  return { base, stop }
}

type Serve = <T>(use: (base: string, signal: AbortSignal) => Promise<T>) => Promise<T>

// A signal ends the sample that is being read, starts no other and then stops what was started.
export const serving =
  <Stack extends StoppableStack>(
    createStack: (onCreate: (stack: Stack) => void) => Promise<Stack>,
    baseOf: (stack: Stack) => string,
    proc?: Parameters<typeof runReleaseLifecycle>[0]["proc"]
  ): Serve =>
  async <T,>(use: (base: string, signal: AbortSignal) => Promise<T>): Promise<T> => {
    const result = await runReleaseLifecycle<Stack, { value: T }>({
      // Its error may have what the containers wrote.
      createStack: (onCreate) =>
        createStack(onCreate).catch((error: unknown) => {
          throw new MeasurementError(`the pages were not served: ${failureOf(error)}`)
        }),
      run: async (stack, signal) => ({ value: await use(baseOf(stack), signal) }),
      ...(proc ? { proc } : {}),
    })
    if (result === undefined) throw new MeasurementError("the measurement was interrupted")
    return result.value
  }

const subjectOf = (surface: Surface): Subject => {
  if (surface === "static") return { kind: "static" }
  const state = readImageState()
  const descriptorSha256 = descriptorDigest(state.descriptor)
  const build = `${state.descriptor.version}+${state.descriptor.commit}`
  if (surface === "real") {
    const webDigest = state.digests?.web
    if (!webDigest) throw new MeasurementError("the state has no digest of the web image")
    return { kind: "real", descriptorSha256, build, webDigest }
  }
  const { images, transfer } = state as TestImageState
  if (!images.web || !transfer) {
    throw new MeasurementError("the state is not of the image with test content")
  }
  return {
    kind: "test",
    descriptorSha256,
    build,
    imageId: images.web,
    transferSha256: transfer.sha256,
    realSha256: transfer.realSha256,
  }
}

export const measureSurface = async (
  surface: Surface
): Promise<{ part: MeasurementPart; problems: string[] }> => {
  const subject = subjectOf(surface)
  const producer = readProducer()
  const plan = surfacePlan(currentPlan(), surface)
  // Playwright and Lighthouse, only once the command is known to be right.
  const { collectSamples } = await import("../apps/web/measure/collect.ts")
  const serve =
    surface === "static"
      ? serving<Measured>(
          (onCreate) => createStaticServer(onCreate, producer.commit),
          ({ base }) => base
        )
      : serving<ReleaseStack>(
          (onCreate) =>
            createReleaseStack(onCreate, surface === "real" ? "production" : "isolated"),
          ({ httpsPort }) => `https://127.0.0.1:${httpsPort}`
        )
  return serve(async (base, signal) => {
    const urlOf = ({ path }: { path: string }) => base + path
    const { rf1, rf2, rum, environment } = await collectSamples(plan, urlOf, signal)
    const only = { static: "", real: "", test: "" }
    const build = subject.kind === "static" ? staticBuild(producer.commit) : subject.build
    return {
      part: {
        version: 13,
        subject,
        producer,
        base,
        environment,
        rf1: [...rf1],
        rf2: [...rf2],
        rum: [...rum],
      },
      problems: problemsOf({
        plan,
        bases: { ...only, [surface]: base },
        builds: { ...only, [surface]: build },
        rf1,
        rf2,
        rum,
      }),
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
  await runCommand(`measurement of the ${surface} pages`, async () => {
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
      `${part.rf1.length} samples of RF1 and ${part.rf2.length} of RF2, ${part.rum.length} proofs of the RUM, ${problems.length} problems`
    )
    process.exitCode = problems.length === 0 ? 0 : 1
  })
}

// What the web of a container answers on its socket, and what an image has in its files (Spec 005, CA-48).
// The answer of a page is in the output of the command that asked for it, so no failure repeats that output.
import { rmSync } from "node:fs"
import { join } from "node:path"

import {
  docker,
  dockerJson,
  extractOciArchive,
  fatalProbeError,
  uniqueName,
  unixRequestScript,
  waitFor,
} from "./containers.mts"

export type Answer = { status: number; headers: Record<string, string>; body: Buffer }
type Output = { status: number | null; stdout: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parsed = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout)
  } catch {
    // The parser would quote it.
    return undefined
  }
}

// `what` is written by the test.
export const readAnswer = (what: string, { status, stdout }: Output): Answer => {
  if (status !== 0) throw new Error(`${what}: the web did not answer`)
  const answer = parsed(stdout)
  if (
    !isRecord(answer) ||
    typeof answer.status !== "number" ||
    !isRecord(answer.headers) ||
    typeof answer.bodyBase64 !== "string"
  ) {
    throw new Error(`${what}: the answer has another form`)
  }
  const headers = Object.entries(answer.headers).map(([name, value]) => [name, String(value)])
  return {
    status: answer.status,
    headers: Object.fromEntries(headers) as Record<string, string>,
    body: Buffer.from(answer.bodyBase64, "base64"),
  }
}

// The status of each path, in one command: only the numbers of the paths that do not answer 200 are told.
export const statusProblems = (paths: readonly string[], { status, stdout }: Output): string[] => {
  const found = status === 0 ? parsed(stdout) : undefined
  if (!Array.isArray(found) || found.length !== paths.length) {
    return ["the destinations of the pages did not answer"]
  }
  return found.flatMap((one: unknown, index) => {
    if (one === 200) return []
    const said = Number.isSafeInteger(one) ? `status ${String(one)}` : "no status"
    return [`destination ${index + 1} of ${paths.length}: ${said}`]
  })
}

// The command has a limit too, for an answer that never ends.
const execute = (container: string, script: string): Output => {
  const args = ["exec", container, "node", "--input-type=module", "-e", script]
  try {
    return docker(args, { allowFailure: true, timeout: 15_000 })
  } catch {
    return { status: null, stdout: "" }
  }
}

export const askWeb = (container: string, path: string, method = "GET"): Answer =>
  readAnswer(`${method} ${path}`, execute(container, unixRequestScript(method, path)))

type Get = (
  options: { socketPath: string; path: string; agent: false; signal: AbortSignal },
  answered: (response: { statusCode?: number | undefined; resume: () => unknown }) => void
) => { on: (event: "error", failed: () => void) => unknown }

// It runs in the container, from its own source, so it has nothing from outside. One limit for all the paths:
// an answer that does not come, not even its headers, has no status, and nothing is asked after it.
export const statusesOf = async (
  get: Get,
  paths: readonly string[],
  limit: number
): Promise<(number | null)[]> => {
  const control = new AbortController()
  const { signal } = control
  const timer = setTimeout(() => control.abort(), limit)
  const ask = (path: string) =>
    new Promise<number | null>((done) => {
      if (signal.aborted) return done(null)
      signal.addEventListener("abort", () => done(null), { once: true })
      const options = {
        socketPath: "/run/portfolio/web/a.sock",
        path,
        agent: false as const,
        signal,
      }
      get(options, (response) => {
        response.resume()
        done(response.statusCode ?? null)
      }).on("error", () => done(null))
    })
  const found: (number | null)[] = []
  for (const path of paths) found.push(await ask(path))
  clearTimeout(timer)
  return found
}

type Run = (args: readonly string[], options?: { allowFailure?: boolean }) => Output

// Only words of Docker and a number: what the process wrote may have a page or a text of one.
const STATES = ["created", "running", "paused", "restarting", "removing", "exited", "dead"]
export const stateOf = (container: string, run: Run): { state: string; code: string } => {
  const format = "{{.State.Status}} {{.State.ExitCode}}"
  const { status, stdout } = run(["inspect", "-f", format, container], { allowFailure: true })
  const [state = "", code = "", ...more] = status === 0 ? stdout.trim().split(" ") : []
  return STATES.includes(state) && /^\d{1,3}$/.test(code) && more.length === 0
    ? { state, code }
    : { state: "unknown", code: "unknown" }
}

// Until its health says so, for as long as before. One that ended says how, and not why: its log is in Docker.
export const waitForWeb = async (
  container: string,
  mode: string,
  run: Run = docker
): Promise<void> => {
  await waitFor(
    () => {
      const { state, code } = stateOf(container, run)
      if (state !== "running") {
        throw fatalProbeError(`web ${mode}: ${state} before it was ready, with code ${code}`)
      }
      return askWeb(container, "/health/ready").status === 200 ? true : undefined
    },
    15_000,
    `web ${mode}`
  )
}

// Within the wait of a web that is starting: these are files that a ready one already has.
const DESTINATIONS_LIMIT_MS = 10_000

export const askDestinations = (container: string, paths: readonly string[]): string[] => {
  const script = `
import http from "node:http"
const statusesOf = ${statusesOf.toString()}
const found = await statusesOf(http.get, ${JSON.stringify(paths)}, ${DESTINATIONS_LIMIT_MS})
process.stdout.write(JSON.stringify(found), () => process.exit())
`
  return statusProblems(paths, execute(container, script))
}

// The layers of an image of this Docker, by the digests of their uncompressed bytes.
export const layerDigests = (image: string): string[] =>
  first(dockerJson<{ RootFS: { Layers: string[] } }[]>(["image", "inspect", image])).RootFS.Layers
const first = <T,>([one]: readonly T[]): T => {
  if (one === undefined) throw new Error("Docker does not have the image")
  return one
}

// Everything that the process wrote, only to look for a text in it.
export const logsOf = (container: string): Buffer => {
  const { stdout, stderr } = docker(["logs", container])
  return Buffer.from(`${stdout}\n${stderr}`)
}

// The files that the image has at the end, without starting it.
export const copyBuild = (image: string, directory: string): string => {
  const name = uniqueName("web-files")
  const dist = join(directory, "dist")
  docker(["create", "--name", name, image])
  try {
    docker(["cp", `${name}:/app/dist`, dist])
  } finally {
    docker(["rm", "-f", "-v", name], { allowFailure: true })
  }
  return dist
}

// The image as Docker saves it, extracted, with each of its layers.
export const saveImage = (id: string, directory: string): string => {
  const archive = join(directory, "image.tar")
  const saved = join(directory, "image")
  docker(["image", "save", "--output", archive, id], { timeout: 300_000 })
  extractOciArchive(archive, saved)
  rmSync(archive)
  return saved
}

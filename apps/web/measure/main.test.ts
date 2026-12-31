import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { type COLLECTORS, collectSamples } from "./collect.ts"
import { LIGHTHOUSE_VERSION } from "./judge.ts"
import { METRICS, PERFORMANCE } from "./metrics-fixture.ts"
import { rehearse } from "./rehearsal.ts"

const APP = resolve(import.meta.dirname, "..")
const LOCAL = "http://127.0.0.1:1"

const run = (args: readonly string[]) =>
  spawnSync(process.execPath, ["measure/main.ts", ...args], {
    cwd: APP,
    encoding: "utf8",
    timeout: 60_000,
  })

describe("command of the measurements (CA-35)", () => {
  it("has the exact Lighthouse, only for development", () => {
    const { dependencies, devDependencies } = JSON.parse(
      readFileSync(join(APP, "package.json"), "utf8")
    ) as Record<string, Record<string, string>>
    expect(devDependencies?.lighthouse).toBe(LIGHTHOUSE_VERSION)
    expect(dependencies).not.toHaveProperty("lighthouse")
  })

  it("refuses to start without the three servers of this machine, or with another option", () => {
    const all = [`--static=${LOCAL}`, `--real=${LOCAL}`, `--test=${LOCAL}`, "--out=/nonexistent/x"]
    for (const [args, problem] of [
      [all.slice(1), /--static is required/],
      [all.toSpliced(1, 1), /--real is required/],
      [all.toSpliced(2, 1), /--test is required/],
      [all.slice(0, 3), /--out is required/],
      [[...all, `--real=${LOCAL}`], /--real is repeated/],
      [[...all, "--runs=1"], /Unknown option '--runs'/],
      [["--static=https://alfredopetri.dev.br", ...all.slice(1)], /--static must be http/],
      [["--static=http://127.0.0.1:1/other", ...all.slice(1)], /--static must be http/],
    ] as const) {
      const { status, stdout, stderr } = run(args)
      expect(status, args.join(" ")).not.toBe(0)
      expect(stderr, args.join(" ")).toMatch(problem)
      expect(stdout).toBe("")
    }
  }, 120_000)
})

// The process is a stand-in: no signal is sent to anybody.
describe("interruption of a rehearsal", () => {
  const SIGNALS = [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const
  const BASES = { static: LOCAL, real: LOCAL, test: LOCAL }
  const roots: string[] = []
  const folder = () => {
    const root = mkdtempSync(join(tmpdir(), "portfolio-rehearsal-"))
    roots.push(root)
    return root
  }
  afterEach(() => {
    vi.restoreAllMocks()
    process.exitCode = undefined
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  const start = (
    out: string,
    collectRf1: (events: string[], emitter: EventEmitter, signal?: AbortSignal) => Promise<unknown>
  ) => {
    const said = ["log", "error"].map((name) =>
      vi.spyOn(console, name as "log").mockImplementation(() => {})
    )
    const events: string[] = []
    const emitter = new EventEmitter()
    const exited = new Promise<number>((done) => emitter.once("exited", done))
    const proc = Object.assign(emitter, {
      exit: (code: number) => {
        events.push(`exit ${code}`)
        emitter.emit("exited", code)
        return undefined as never
      },
    })
    const collectors = {
      collectRf1: (...[, , , signal]: Parameters<(typeof COLLECTORS)["collectRf1"]>) =>
        collectRf1(events, emitter, signal),
      launchBrowser: () => {
        events.push("another browser")
        return Promise.reject(new Error("no browser"))
      },
    } as unknown as typeof COLLECTORS
    const ended = rehearse({
      ...{ bases: BASES, out, proc },
      collect: (plan, urlOf, signal) => collectSamples(plan, urlOf, signal, collectors),
    })
    return { events, emitter, exited, ended, said }
  }

  it("ends the sample that is being read, writes nothing and gives the code of the signal", async () => {
    for (const [signal, code] of SIGNALS) {
      const out = join(folder(), "report")
      const { events, emitter, exited, ended, said } = start(out, async (told, proc, given) => {
        told.push("browser open")
        try {
          const aborted = new Promise((_, reject) => {
            given?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
          })
          proc.emit(signal)
          // Once more, and another one, as an impatient person does.
          proc.emit(signal)
          proc.emit("SIGTERM")
          await aborted
        } finally {
          await new Promise((done) => setImmediate(done))
          told.push("browser closed")
        }
      })
      expect(await exited).toBe(code)
      await ended
      // The first signal decides, and only once what was open is closed.
      expect(events, signal).toEqual(["browser open", "browser closed", `exit ${code}`])
      expect(existsSync(out), signal).toBe(false)
      expect(said[0]).not.toHaveBeenCalled()
      // They stay until the end, so that one more does not cut the cleanup.
      expect(emitter.listenerCount(signal)).toBe(1)
      vi.restoreAllMocks()
    }
  })

  it("does not write a report of a collection that ended together with the signal", async () => {
    const out = folder()
    writeFileSync(join(out, "measurement.md"), "the one of before")
    const events: string[] = []
    const proc = Object.assign(new EventEmitter(), {
      exit: (code: number) => events.push(`exit ${code}`) as never,
    })
    const none = { rf1: [], rf2: [], rum: [], environment: {} as never }
    await rehearse({
      ...{ bases: BASES, out, proc },
      collect: () => {
        proc.emit("SIGTERM")
        return Promise.resolve(none)
      },
    })
    await vi.waitFor(() => expect(events).toEqual(["exit 143"]))
    expect(readdirSync(out)).toEqual(["measurement.md"])
    expect(readFileSync(join(out, "measurement.md"), "utf8")).toBe("the one of before")
  })

  it("writes its report when nothing interrupts it, and leaves no listener", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const out = join(folder(), "report")
    const exit = vi.fn()
    const proc = Object.assign(new EventEmitter(), { exit: exit as never })
    await rehearse({
      ...{ bases: BASES, out, proc },
      collect: (_, __, signal) => {
        expect(signal?.aborted).toBe(false)
        return Promise.resolve({ rf1: [], rf2: [], rum: [], environment: {} as never })
      },
    })
    expect(readdirSync(out).toSorted()).toEqual(["measurement.json", "measurement.md"])
    expect(readFileSync(join(out, "measurement.md"), "utf8")).toMatch(/: refused\n/)
    // Without samples, it is refused in the way it was before.
    expect([process.exitCode, error.mock.calls.length > 0]).toEqual([1, true])
    expect(exit).not.toHaveBeenCalled()
    expect(SIGNALS.map(([signal]) => proc.listenerCount(signal))).toEqual([0, 0, 0])
  })

  it("tells the metrics of every sample of RF1 in the log, and not in its report", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    const out = join(folder(), "report")
    const read: string[] = []
    const collectors = {
      collectRf1: (
        ...[id, run, , , tell]: [string, number, string, unknown, ((told: object) => void)?]
      ) => {
        read.push(`metrics of RF1 ${id} run ${run}: `)
        tell?.(METRICS)
        const sample = { run, accessibility: null, cls: 0, page: null }
        return Promise.resolve({ ...sample, performance: PERFORMANCE })
      },
      launchBrowser: () =>
        Promise.resolve({ version: () => "161.0.0.0", close: () => Promise.resolve() }),
      collectRf2: () => Promise.reject(new Error("no page")),
      collectRum: () => Promise.reject(new Error("no page")),
    } as unknown as typeof COLLECTORS
    await rehearse({
      ...{ bases: BASES, out, proc: Object.assign(new EventEmitter(), { exit: vi.fn() as never }) },
      collect: (plan, urlOf, signal) => collectSamples(plan, urlOf, signal, collectors),
    })
    const lines = log.mock.calls
      .map(([text]) => String(text))
      .filter((text) => text.startsWith("metrics of "))
    expect(read).toHaveLength(18)
    expect(lines.map((line) => line.slice(0, line.indexOf(": ") + 2))).toEqual(read)
    for (const line of lines) expect(line).toMatch(/; total 9160 of 10000$/)
    for (const name of ["measurement.json", "measurement.md"]) {
      expect(readFileSync(join(out, name), "utf8"), name).not.toMatch(/FCP|LCP|TBT|2000\.5/)
    }
  })

  it("still fails by itself, without a report", async () => {
    const out = join(folder(), "report")
    const proc = Object.assign(new EventEmitter(), { exit: vi.fn() as never })
    const collect = () => Promise.reject(new Error("no browser"))
    await expect(rehearse({ bases: BASES, out, proc, collect })).rejects.toThrow("no browser")
    expect(existsSync(out)).toBe(false)
    expect(proc.listenerCount("SIGTERM")).toBe(0)
  })

  // In a process of its own, which tells itself of the signal: none is sent.
  it("is the code of the command, and not the one of a failure", () => {
    for (const [signal, code] of SIGNALS) {
      const out = join(folder(), "report")
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { runCommand } from "./measure/failures.ts"
          import { rehearse } from "./measure/rehearsal.ts"
          await runCommand("measurement", () => rehearse({
            bases: ${JSON.stringify(BASES)},
            out: ${JSON.stringify(out)},
            collect: async (_, __, signal) => {
              process.emit("${signal}")
              await new Promise((done) => setImmediate(done))
              console.log("closed", signal.aborted)
              throw new Error("aborted")
            },
          }))
          console.log("not reached")`,
        ],
        { cwd: APP, encoding: "utf8", timeout: 60_000 }
      )
      expect([status, stdout, stderr], signal).toEqual([code, "closed true\n", ""])
      expect(existsSync(out)).toBe(false)
    }
  }, 120_000)
})

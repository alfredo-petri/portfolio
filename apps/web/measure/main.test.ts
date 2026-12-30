import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { describe, expect, it } from "vitest"

import { LIGHTHOUSE_VERSION } from "./judge.ts"

const APP = resolve(import.meta.dirname, "..")
const LOCAL = "http://127.0.0.1:1"

const run = (args: readonly string[]) =>
  spawnSync(process.execPath, ["--conditions=development", "measure/main.ts", ...args], {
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

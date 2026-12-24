// Continuous acquire/release stress for the deployment lock with real processes. Each owner creates
// an exclusive marker while it holds the lock, so a second simultaneous owner is always counted.
// Long run: node infra/deploy/test/helpers/lock-stress.mts <processes> <acquisitions per process>
import { spawn, type ChildProcess } from "node:child_process"
import { closeSync, mkdtempSync, openSync, rmSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { DEPLOYMENT_LOCKED, OrchestratorError, StateStore } from "../../state.mts"

export type LockStressResult = {
  readonly acquisitions: number
  readonly refusals: number
  readonly overlaps: number
}

const contend = async (directory: string, target: number): Promise<LockStressResult> => {
  const store = new StateStore({ directory })
  const marker = join(directory, "owner-marker")
  let acquisitions = 0
  let refusals = 0
  let overlaps = 0
  while (acquisitions < target) {
    let release: () => Promise<void>
    try {
      release = await store.acquireLock("stress")
    } catch (error) {
      if (!(error instanceof OrchestratorError) || error.code !== DEPLOYMENT_LOCKED) throw error
      refusals++
      continue
    }
    acquisitions++
    let owned = false
    try {
      closeSync(openSync(marker, "wx"))
      owned = true
    } catch {
      overlaps++
    }
    if (acquisitions % 3 === 0) await new Promise((resolve) => setImmediate(resolve))
    if (owned) unlinkSync(marker)
    await release()
  }
  return { acquisitions, refusals, overlaps }
}

export const stressLock = async (options: {
  readonly processes: number
  readonly acquisitions: number
}): Promise<LockStressResult> => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-lock-stress-"))
  const children: ChildProcess[] = []
  try {
    const results = await Promise.all(
      Array.from(
        { length: options.processes },
        () =>
          new Promise<LockStressResult>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [import.meta.filename, "--contend", directory, String(options.acquisitions)],
              { stdio: ["ignore", "pipe", "pipe"] }
            )
            children.push(child)
            let stdout = ""
            let stderr = ""
            child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
            child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
            child.once("error", reject)
            child.once("close", (code) => {
              if (code === 0) resolve(JSON.parse(stdout) as LockStressResult)
              else reject(new Error(`lock stress process failed (${code}): ${stderr}`))
            })
          })
      )
    )
    return results.reduce((total, entry) => ({
      acquisitions: total.acquisitions + entry.acquisitions,
      refusals: total.refusals + entry.refusals,
      overlaps: total.overlaps + entry.overlaps,
    }))
  } finally {
    for (const child of children) child.kill("SIGKILL")
    rmSync(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] === import.meta.filename) {
  const [first = "", second = "", third = ""] = process.argv.slice(2)
  const result =
    first === "--contend"
      ? await contend(second, Number(third))
      : await stressLock({ processes: Number(first), acquisitions: Number(second) })
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

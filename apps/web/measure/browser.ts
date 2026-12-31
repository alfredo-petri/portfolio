import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { chromium, type Browser as PlaywrightBrowser } from "@playwright/test"

import { untilAborted } from "./deadline.ts"
import { MeasurementError } from "./failures.ts"

// Nothing but the measured server answers: neither the page nor the browser may reach the network.
const LOOPBACK_ONLY = "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"

const START_TIMEOUT_MS = 30_000
const STOP_TIMEOUT_MS = 10_000

export interface Browser {
  readonly port: number
  readonly close: () => Promise<void>
}

/** The browser of RF2, which gives each page a context of its own. */
export const launchBrowser = (): Promise<PlaywrightBrowser> =>
  chromium.launch({ args: [LOOPBACK_ONLY] })

/**
 * The Chromium of Playwright with a new profile, for Lighthouse to control by its port. An interruption
 * does not wait for it to be ready: it is ended as it is, and its profile goes away.
 */
export const openBrowser = async (
  signal?: AbortSignal,
  executable = chromium.executablePath()
): Promise<Browser> => {
  const profile = mkdtempSync(join(tmpdir(), "portfolio-measure-"))
  const child = spawn(
    executable,
    [
      "--headless",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-extensions",
      "--disable-sync",
      // The test Nginx has a certificate of its own.
      "--ignore-certificate-errors",
      LOOPBACK_ONLY,
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  )
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const close = async () => {
    child.kill("SIGTERM")
    const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS)
    await exited
    clearTimeout(timer)
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  let limit: NodeJS.Timeout | undefined
  try {
    const started = new Promise<number>((resolve, reject) => {
      let output = ""
      const fail = (reason: string) => {
        // What it wrote may have anything. The one usual cause is worth telling.
        const library = /error while loading shared libraries/.test(output)
        reject(
          new MeasurementError(
            `the browser ${reason}${library ? ", because the system has no library that it needs" : ""}`
          )
        )
      }
      limit = setTimeout(() => fail("did not start in time"), START_TIMEOUT_MS)
      child.once("error", reject)
      child.once("close", () => fail("exited before it was ready"))
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        output = (output + chunk).slice(-4000)
        const found = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(output)?.[1]
        if (found) resolve(Number(found))
      })
    })
    return { port: await untilAborted(signal, started), close }
  } catch (error) {
    await close()
    throw error
  } finally {
    clearTimeout(limit)
  }
}

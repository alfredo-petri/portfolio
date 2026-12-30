import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { describe, it } from "node:test"

import { serving, staticEnvironment } from "./release-measure.mts"

const COMMIT = "a".repeat(40)

describe("measurement of a surface (CA-35, CA-40)", () => {
  it("builds the static pages with the commit of the checkout and nothing of the machine", () => {
    const ambient = {
      PATH: "/bin",
      CI: "true",
      NODE_ENV: "development",
      GITHUB_SHA: "b".repeat(40),
      VERCEL_GIT_COMMIT_SHA: "c".repeat(40),
      VERCEL_ENV: "production",
      WEB_ADAPTER: "node",
      SERVICE_COMMIT_SHA: "d".repeat(40),
      PUBLIC_ORIGIN: "https://example.com",
    }
    assert.deepEqual(staticEnvironment(COMMIT, ambient), {
      PATH: "/bin",
      CI: "true",
      ASTRO_TELEMETRY_DISABLED: "1",
      WEB_RUM: "true",
      GITHUB_SHA: COMMIT,
    })
  })

  // The process is a stand-in: no signal is sent to anybody.
  const interrupted = () => {
    const events: string[] = []
    const emitter = new EventEmitter()
    const exited = new Promise<number>((resolve) => emitter.once("exited", resolve))
    const proc = Object.assign(emitter, {
      exit: (code: number) => {
        events.push(`exit ${code}`)
        emitter.emit("exited", code)
        return undefined as never
      },
    })
    const stack = {
      stop: () => {
        events.push("stop")
        return Promise.resolve()
      },
    }
    const serve = serving(
      (onCreate: (value: typeof stack) => void) => {
        onCreate(stack)
        return Promise.resolve(stack)
      },
      () => "http://127.0.0.1:1",
      proc
    )
    return { events, emitter, exited, serve }
  }

  it("hands the interruption to the collection, and stops what it started only after it", async () => {
    for (const [signal, code] of [
      ["SIGTERM", 143],
      ["SIGINT", 130],
    ] as const) {
      const { events, emitter, exited, serve } = interrupted()
      const measuring = serve(async (base, given) => {
        events.push(`collect ${base}`)
        emitter.emit(signal)
        // Once more, as an impatient person does.
        emitter.emit(signal)
        assert.equal(given.aborted, true)
        await new Promise((resolve) => setImmediate(resolve))
        events.push("collection ended")
        throw new Error("the measurement was interrupted")
      })
      await assert.rejects(measuring, /the measurement was interrupted/)
      assert.equal(await exited, code)
      assert.deepEqual(events, [
        "collect http://127.0.0.1:1",
        "collection ended",
        "stop",
        `exit ${code}`,
      ])
    }
  })

  it("gives the result and stops what it started when nothing interrupts it", async () => {
    const { events, emitter, serve } = interrupted()
    assert.equal(await serve(() => Promise.resolve(undefined)), undefined)
    assert.deepEqual(events, ["stop"])
    assert.equal(emitter.listenerCount("SIGTERM"), 0)
    await assert.rejects(
      serve(() => Promise.reject(new Error("no page"))),
      /no page/
    )
  })
})

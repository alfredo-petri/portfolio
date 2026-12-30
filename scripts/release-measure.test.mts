import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { describe, it } from "node:test"

import { previewAddress, serving, staticEnvironment } from "./release-measure.mts"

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

  it("says where the preview is, and nothing else that it writes", async () => {
    const secret = "SENTINEL-7c1e90"
    const start = () => {
      const streams = { stdout: new PassThrough(), stderr: new PassThrough() }
      const server = Object.assign(new EventEmitter(), streams)
      return { server, address: previewAddress(server, 50) }
    }
    const ready = start()
    ready.server.stderr.write(secret)
    ready.server.stdout.write("Local http://127.0.0.1:45123/\n")
    assert.equal(await ready.address, "http://127.0.0.1:45123")

    const ended = start()
    ended.server.stderr.write(secret)
    ended.server.emit("close")
    await assert.rejects(ended.address, { message: "the preview ended early" })

    const silent = start()
    silent.server.stdout.write(secret)
    await assert.rejects(silent.address, { message: "the preview gave no address" })
  })

  it("says that the pages were not served without what the containers wrote", async () => {
    const secret = "SENTINEL-7c1e90"
    const proc = Object.assign(new EventEmitter(), { exit: () => undefined as never })
    const failing = serving(
      () => Promise.reject(new Error(secret)),
      () => "",
      proc
    )
    await assert.rejects(
      failing(() => Promise.resolve(1)),
      { message: "the pages were not served: it failed for another reason" }
    )
  })
})

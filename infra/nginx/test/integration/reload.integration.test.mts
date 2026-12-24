import assert from "node:assert/strict"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  defaultWebHandler,
  request,
  startCluster,
  type UpstreamHandler,
} from "../helpers/nginx.mts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const replaceAtomic = (confDir: string, content: string): void => {
  const target = join(confDir, "active.conf")
  const temporary = join(confDir, `.active.conf.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(temporary, content, { mode: 0o644 })
  renameSync(temporary, target)
}

describe("reload switch between edge and contingency under traffic (P3n T16 proxy)", () => {
  it("switches edge->contingency->edge by atomic include rename, nginx -t and reload without failing requests or losing an in-flight request", async () => {
    let signalSlow: (() => void) | undefined
    let releaseSlow: (() => void) | undefined
    const slowStarted = new Promise<void>((resolve) => {
      signalSlow = resolve
    })
    const slowRelease = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const webHandler: UpstreamHandler = (captured, response) => {
      if (captured.url === "/slow") {
        signalSlow?.()
        void slowRelease.then(() => {
          response.writeHead(200, { "content-type": "text/html" })
          response.end("web /slow")
        })
        return
      }
      defaultWebHandler(captured, response)
    }
    const cluster = await startCluster({
      config: "edge",
      switchableVhost: true,
      withSanitizer: false,
      handlers: { web: webHandler },
    })
    let slowRequest: Promise<{ status: number; body: string }> | undefined
    try {
      const activePath = join(cluster.confDir, "active.conf")
      const edgeContent = readFileSync(join(cluster.confDir, "edge.conf"), "utf8")
      const contingencyContent = readFileSync(
        join(cluster.confDir, "contingency", "contingency.conf"),
        "utf8"
      )
      assert.equal(readFileSync(activePath, "utf8"), edgeContent)

      const initial = await request({
        port: cluster.httpsPort,
        path: "/",
        headers: { Connection: "close" },
      })
      assert.equal(initial.status, 200)
      assert.equal(initial.body, "web /")

      slowRequest = request({
        port: cluster.httpsPort,
        path: "/slow",
        headers: { Connection: "close" },
      })
      await slowStarted

      const traffic = async (
        content: string,
        expectedPrefix: string,
        observedOldPrefix: string
      ) => {
        let stop = false
        const errors: string[] = []
        const seen = { old: 0, next: 0 }
        const workers = Array.from({ length: 4 }, async () => {
          while (!stop) {
            try {
              const response = await request({
                port: cluster.httpsPort,
                path: "/",
                headers: { Connection: "close" },
              })
              if (response.status !== 200) {
                errors.push(`status ${response.status}`)
              } else if (response.body.startsWith(`${observedOldPrefix} /`)) {
                seen.old++
              } else if (response.body.startsWith(`${expectedPrefix} /`)) {
                seen.next++
              } else {
                errors.push(`body ${response.body.slice(0, 40)}`)
              }
            } catch (error) {
              errors.push(error instanceof Error ? error.message : String(error))
            }
            await sleep(10)
          }
        })
        try {
          await sleep(60)
          replaceAtomic(cluster.confDir, content)
          const configTest = cluster.nginxConfigTestResult()
          assert.equal(configTest.status, 0, configTest.output)
          cluster.nginxReload()
          const deadline = Date.now() + 5_000
          for (;;) {
            const probe = await request({
              port: cluster.httpsPort,
              path: "/",
              headers: { Connection: "close" },
            })
            assert.equal(probe.status, 200)
            if (probe.body.startsWith(`${expectedPrefix} /`)) break
            assert.ok(Date.now() < deadline, `reload never served ${expectedPrefix}`)
            await sleep(20)
          }
          while (seen.next === 0 && Date.now() < deadline) await sleep(10)
          assert.ok(seen.next > 0, `traffic never reached ${expectedPrefix}`)
          await sleep(40)
          assert.deepEqual(errors.slice(0, 8), [])
          return seen
        } finally {
          stop = true
          await Promise.all(workers)
        }
      }

      const forward = await traffic(contingencyContent, "external", "web")
      assert.ok(forward.old > 0, "no edge traffic before the reload")
      assert.equal(readFileSync(activePath, "utf8"), contingencyContent)

      releaseSlow?.()
      const inFlight = await slowRequest
      assert.equal(inFlight.status, 200)
      assert.equal(inFlight.body, "web /slow")

      const back = await traffic(edgeContent, "web", "external")
      assert.ok(back.old > 0, "no contingency traffic before the reload")
      assert.equal(readFileSync(activePath, "utf8"), edgeContent)

      const backup = readFileSync(activePath, "utf8")
      const invalid = backup.replace(
        "proxy_pass http://portfolio_web;",
        "proxy_pass http://portfolio_web broken;"
      )
      assert.notEqual(invalid, backup)
      replaceAtomic(cluster.confDir, invalid)
      const rejected = cluster.nginxConfigTestResult()
      assert.notEqual(rejected.status, 0, "invalid candidate passed nginx -t")
      const stillEdge = await request({
        port: cluster.httpsPort,
        path: "/",
        headers: { Connection: "close" },
      })
      assert.equal(stillEdge.status, 200)
      assert.equal(stillEdge.body, "web /")

      replaceAtomic(cluster.confDir, backup)
      assert.equal(readFileSync(activePath, "utf8"), backup)
      const restored = cluster.nginxConfigTestResult()
      assert.equal(restored.status, 0, restored.output)
      const afterRestore = await request({
        port: cluster.httpsPort,
        path: "/",
        headers: { Connection: "close" },
      })
      assert.equal(afterRestore.status, 200)
      assert.equal(afterRestore.body, "web /")
    } finally {
      releaseSlow?.()
      if (slowRequest) await slowRequest.catch(() => undefined)
      await cluster.stop()
    }
  })
})

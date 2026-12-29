import assert from "node:assert/strict"
import { after, before } from "node:test"

import { SERVICE_NAMES, publishReleases, type Installation, type Releases } from "./cli-env.mts"
import { docker } from "./deploy-env.mts"

export const RELOAD = "kill -HUP"
export const SIGNAL = "kill --signal SIGTERM"

// Shared per-file environment and assertions for the physical operator CLI integration files.
export const cliSuite = () => {
  let releases: Releases
  before(async () => {
    releases = await publishReleases(["1.0.0", "1.1.0", "1.2.0", "9.0.0"])
  })
  after(() => releases?.dispose())
  const digest = (version: string) => releases.get(version).digest

  const crash = (id: string) => docker(["kill", "--signal", "SIGKILL", id])

  // What the guide promises after any accident: everything answers and nothing is left behind.
  const assertSettled = async (d: Installation, version: string) => {
    const status = await d.expectCode(0, ["status"])
    assert.deepEqual(status.alerts, [])
    assert.equal(await d.route(), `web-${(await d.active("web")).slot} ${version}`)
    for (const service of SERVICE_NAMES) {
      const { containerId } = await d.active(service)
      const running = d.containers(service)
      assert.equal(running.length, 1, `${service}: ${running.join()}`)
      assert.match(running[0] ?? "", / running$/)
      assert.ok(containerId)
      const id = docker(["inspect", "--format", "{{.Id}}", containerId]).stdout.trim()
      assert.equal(running[0], `${id} running`)
    }
  }
  return {
    get releases() {
      return releases
    },
    digest,
    crash,
    assertSettled,
  }
}

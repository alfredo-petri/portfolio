import assert from "node:assert/strict"
import { join } from "node:path"
import { after, before } from "node:test"
import { pathToFileURL } from "node:url"

import { SERVICE_NAMES, publishReleases, type Installation, type Releases } from "./cli-env.mts"
import { docker } from "./deploy-env.mts"

export const RELOAD = "kill -HUP"
export const SIGNAL = "kill --signal SIGTERM"

// The CLI kills itself after saving that many states.
export const dieAfterStates = (count: number) => ({
  NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, "die-after-state.mts")).href}`,
  DIE_AFTER_STATES: String(count),
})
// The first state that a promotion saves is its intent, and the second one is the switch.
export const switched = dieAfterStates(2)

// Shared per-file environment and assertions for the physical operator CLI integration files.
// `labels` publishes one more version for each entry, whose image has these labels too.
export const cliSuite = (
  labels: Readonly<Record<string, Readonly<Record<string, string>>>> = {}
) => {
  let releases: Releases
  before(async () => {
    releases = await publishReleases(
      ["1.0.0", "1.1.0", "1.2.0", "9.0.0", ...Object.keys(labels)],
      labels
    )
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

// The firewall gate of the production Compose file in real Docker (Spec 004, 3.1, T44): without the
// file that portfolio-firewall.service creates, Docker cannot start a networked Portfolio container,
// not even an existing one with a restart policy, and other containers keep working.
import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { productionCompose } from "../helpers/compose.mts"
import {
  compose,
  docker,
  removeDirectory,
  sandbox,
  uniqueName,
  writeComposeFixture,
} from "../helpers/fixture.mts"

describe("firewall gate of the networked containers (T44)", { timeout: 180_000 }, () => {
  it("stops only the Portfolio containers when the ruleset is not loaded", (t) => {
    const directory = sandbox("firewall-gate")
    const project = uniqueName("gate")
    const gate = join(directory, "loaded")
    const template = productionCompose().services["postgres"]
    assert.ok(template)
    const mount = (template.volumes as { source: string }[]).find(
      ({ source }) => source === "/run/portfolio-firewall/loaded"
    )
    assert.ok(mount, "the production service must mount the gate")
    const command = ["sleep", "infinity"]
    const { image, restart } = template
    const file = writeComposeFixture(directory, {
      name: project,
      services: {
        gated: { image, restart, command, init: true, volumes: [{ ...mount, source: gate }] },
        other: { image, restart, command, init: true },
      },
    })
    t.after(() => {
      compose(file, project, ["down", "--volumes", "--timeout", "1"], { allowFailure: true })
      removeDirectory(directory)
    })
    const refused = compose(file, project, ["up", "--detach", "gated"], { allowFailure: true })
    assert.notEqual(refused.status, 0, "a container cannot be created before the firewall loads")

    writeFileSync(gate, "")
    compose(file, project, ["up", "--detach"])
    const id = (service: string) =>
      compose(file, project, ["ps", "--all", "--quiet", service]).stdout.trim()
    const running = (service: string) =>
      docker(["inspect", "--format", "{{.State.Running}}", id(service)]).stdout.trim()
    assert.deepEqual([running("gated"), running("other")], ["true", "true"])

    // A reboot stops the containers, and the gate is gone when Docker restarts them.
    docker(["stop", "--time", "1", id("gated"), id("other")])
    rmSync(gate)
    const start = docker(["start", id("gated")], { allowFailure: true })
    assert.notEqual(start.status, 0)
    assert.match(start.stderr, /loaded/)
    assert.equal(docker(["start", id("other")]).status, 0)
    assert.deepEqual([running("gated"), running("other")], ["false", "true"])
  })
})

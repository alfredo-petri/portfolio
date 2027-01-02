// That nothing starts Playwright or publishes what it leaves without scripts/suite-playwright-privacy.mts (Spec
// 005, CA-48). It only reads files, so it may run anywhere: suite-projects.mts asks Git when it is loaded.
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { describe, it } from "node:test"

import { DIAGNOSTICS_DIRECTORY } from "./suite-playwright-privacy.mts"

const ROOT = resolve(import.meta.dirname, "..")
const workflow = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")
const jobs = (workflow.split("\njobs:\n")[1] ?? "").split(/^(?= {2}[^ #\n])/m).flatMap((body) => {
  const name = /^ {2}([^ :]+):\n/.exec(body)?.[1]
  return name === undefined ? [] : [{ name, body }]
})

describe("Playwright in the commands and in the CI (CA-48)", () => {
  it("starts Playwright only by what keeps the texts of the pages, and publishes only its diagnosis", () => {
    const manifests = [
      "package.json",
      ...["apps", "packages"].flatMap((group) =>
        readdirSync(join(ROOT, group)).map((name) => `${group}/${name}/package.json`)
      ),
    ].filter((path) => existsSync(join(ROOT, path)))
    const scripts = manifests.flatMap((path) => {
      const { scripts: own = {} } = JSON.parse(readFileSync(join(ROOT, path), "utf8")) as {
        scripts?: Record<string, string>
      }
      return Object.entries(own).map(([name, command]) => ({ path, name, command }))
    })
    const commandOf = (path: string, name: string) =>
      scripts.find((script) => script.path === path && script.name === name)?.command
    // By hand, in the folder of the web, and in the runner of the release.
    assert.equal(
      commandOf("apps/web/package.json", "test:e2e"),
      "node ../../scripts/suite-playwright-direct.mts"
    )
    assert.equal(commandOf("package.json", "test:e2e"), "node scripts/suite-run.mts run e2e")
    const isRaw = (command: string) => /playwright(?:\/cli\S*)?["']? +test\b/.test(command)
    assert.equal(isRaw("pnpm exec playwright test --ui"), true)
    const raw = [...scripts.map(({ command }) => command), ...workflow.split("\n")].filter(isRaw)
    assert.deepEqual(raw, [])

    // Every folder that a job publishes, with the condition and the name of its step.
    const uploads = jobs.flatMap(({ name: job, body }) =>
      body.split(/^(?= {6}- )/m).flatMap((step) => {
        if (!step.includes("uses: actions/upload-artifact@")) return []
        const value = (key: string) => new RegExp(`^ {8,10}${key}: (.+)$`, "m").exec(step)?.[1]
        const [, condition] = /^ {6}- if: (.+)$/m.exec(step) ?? []
        return [{ job, condition, name: value("name"), path: value("path"), step }]
      })
    )
    assert.ok(uploads.length > 2)
    const safe = `${relative(ROOT, DIAGNOSTICS_DIRECTORY)}/*.log`
    assert.equal(safe, "apps/web/test-results/safe-diagnostics/*.log")
    const ofWeb = uploads.filter(({ path = "." }) => /^(?:\.|\*|["'|>$]|apps)/.test(path))
    assert.deepEqual(
      ofWeb.map(({ job, condition, name, path }) => ({ job, condition, name, path })),
      [
        { job: "images", condition: "failure()", name: "playwright-report", path: safe },
        {
          job: "test-image",
          condition: "failure()",
          name: "playwright-report-test-image",
          path: safe,
        },
      ]
    )
    for (const { step } of ofWeb) {
      assert.match(step, /^ {10}retention-days: 7$/m)
      assert.doesNotMatch(step, /include-hidden-files/)
    }
  })
})

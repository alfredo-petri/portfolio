import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { expect, it } from "vitest"

const PACKAGE = fileURLToPath(new URL("..", import.meta.url))

// The cause of a rare timeout is only found if the run that had it says what was happening.
it("tells what PostgreSQL and Docker were doing in every timeout, wherever it happened", () => {
  const run = spawnSync(
    process.execPath,
    ["node_modules/vitest/vitest.mjs", "run", "--config", "src/testing/timeouts/vitest.config.ts"],
    { cwd: PACKAGE, encoding: "utf8", timeout: 100_000 }
  )
  expect(run.status).toBe(1)
  const reports = run.stderr
    .split(/^(?=stages of the failed )/m)
    .filter((part) => /^stages/.test(part))
  const find = (title: string, stage: RegExp): string =>
    reports.find((part) => part.startsWith(title) && stage.test(part)) ?? ""
  const timeouts: ReadonlyArray<readonly [string, string, RegExp]> = [
    ["a stage", "stages of the failed test", /stuck stage: STILL RUNNING after \d+ ms/],
    [
      "a finished stage",
      "stages of the failed test",
      /last stage event \(finished stage ok\) \d+ ms ago/,
    ],
    ["a hook of a group", "stages of the failed hook of in a hook of the group", /ms ago/],
  ]
  for (const [place, title, stage] of timeouts) {
    const report = find(title, stage)
    expect(report, `${place}\n${run.stderr}`).toMatch(/PostgreSQL: |backend \d+/)
    expect(report, place).toMatch(/Docker: |container /)
  }
  // The test without stages and the hook of each test.
  const silent = reports.filter((part) => /no stage ran; started \d+ ms ago/.test(part))
  expect(silent.filter((part) => part.startsWith("stages of the failed test"))).toHaveLength(2)
  // An ordinary failure without stages has nothing to add.
  expect(reports).toHaveLength(5)
}, 120_000)

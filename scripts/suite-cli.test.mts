import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"

import { compileInventory, type JobReport } from "./suite-report.mts"
import { ROOT } from "./suite-projects.mts"

const cleanGitEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
}

const REPO = "alfredo-petri/portfolio"
const REPO_ID = 1157846958

const git = (root: string, ...args: string[]): string => {
  const result = spawnSync("git", args, {
    cwd: root,
    env: cleanGitEnvironment(),
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

const write = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

const commit = (root: string, message: string): string => {
  git(root, "add", "-A")
  git(
    root,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--quiet",
    "-m",
    message
  )
  return git(root, "rev-parse", "HEAD").trim()
}

const copyRepository = (): string => {
  const root = mkdtempSync(join(tmpdir(), "suite-cli-repo-"))
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: ROOT, env: cleanGitEnvironment(), encoding: "utf8" }
  )
  assert.equal(listed.status, 0, listed.stderr)
  for (const file of listed.stdout.split("\0").filter(Boolean)) {
    const source = join(ROOT, file)
    if (!existsSync(source)) continue
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
  }
  git(root, "init", "--quiet", "--initial-branch=main")
  git(root, "config", "user.name", "test")
  git(root, "config", "user.email", "test@example.test")
  return root
}

const reportsScript = [
  "import { writeFileSync, mkdirSync } from 'node:fs'",
  "import { join, resolve } from 'node:path'",
  "import { planJobs, readSources, readDurations, PROJECTS, readExceptions } from './scripts/suite-projects.mts'",
  "import { makeContext, unitContext, PLAYWRIGHT_MODES } from './scripts/suite-report.mts'",
  "const root = process.cwd()",
  "const plan = planJobs(readSources(), readDurations())",
  "const declarations = readExceptions().skips",
  "const units = []",
  "for (const job of plan) for (const unit of job.units) {",
  "  const project = PROJECTS.find((p) => p.name === unit.project)",
  "  if (!project) throw new Error('unknown project ' + unit.project)",
  "  const context = unitContext(project, unit)",
  "  const unique = [...new Set(unit.files)]",
  "  const files = []",
  "  const common = { project: unit.project, part: unit.part, exitCode: 0, durationMs: 1, context }",
  "  if (unit.filters) common.filters = unit.filters",
  "  const slice = project.division.kind === 'slices'",
  "  const distributedTitle = slice ? 'synthetic distributed' : 'synthetic ' + unit.part",
  "  const exclusiveOutcomes = (file, outcomeContext) => slice ? (project.exclusive ?? []).filter((rule) => !rule.file || rule.file === file).map((rule) => ({ file, groups: [...rule.groups], title: rule.title, context: outcomeContext, status: rule.parts.includes(unit.part) ? 'passed' : 'skipped' })) : []",
  "  if (project.runner === 'vitest') {",
  "    const setup = []",
  "    const reporter = []",
  "    const cases = []",
  "    const outcomeContext = makeContext(context.runner, context.environment, { ...context, vitestProject: unit.project, workerEnvironment: 'node' })",
  "    for (const file of unique) {",
  "      setup.push({ testPath: resolve(root, file), environment: 'node' })",
  "      reporter.push({ moduleId: resolve(root, file), project: unit.project })",
  "      const outcomes = [{ file, groups: [], title: distributedTitle, context: outcomeContext, status: 'passed' }, ...exclusiveOutcomes(file, outcomeContext)]",
  "      cases.push(...outcomes.map((entry) => ({ moduleId: resolve(root, file), project: unit.project, groups: [...entry.groups], title: entry.title, fails: false, attempts: entry.status === 'passed' || entry.status === 'failed' ? 1 : 0, retry: 0, repeats: 0, repeatCount: 0 })))",
  "      files.push({ file, durationMs: 1, outcomes, failures: [] })",
  "    }",
  "    units.push({ ...common, files, evidence: { vitest: { setup, reporter, cases } } })",
  "  } else if (project.runner === 'playwright') {",
  "    const allOutcomes = []",
  "    for (const file of unique) {",
  "      const outcomes = PLAYWRIGHT_MODES.map((mode) => ({ file, groups: [], title: distributedTitle, context: makeContext('playwright', context.environment, { ...context, mode, project: 'desktop', browser: 'chromium' }), status: 'passed' }))",
  "      for (const declaration of declarations.filter((item) => item.file === file)) {",
  "        const rule = declaration.context",
  "        if (!rule) continue",
  "        outcomes.push({ file, groups: [...declaration.groups], title: declaration.title, context: makeContext('playwright', rule.environment ?? context.environment, { ...context, mode: rule.mode, project: rule.project, browser: rule.browser }), status: 'skipped' })",
  "      }",
  "      allOutcomes.push(...outcomes)",
  "      files.push({ file, durationMs: 1, outcomes, failures: [] })",
  "    }",
  "    const documents = PLAYWRIGHT_MODES.map((mode) => ({ mode, evidence: { mode, occurrences: allOutcomes.filter((entry) => entry.context.mode === mode).map((entry) => ({ file: entry.file, groups: [...entry.groups], title: entry.title, project: entry.context.project, browser: entry.context.browser })) } }))",
  "    units.push({ ...common, files, evidence: { playwright: { documents } } })",
  "  } else {",
  "    for (const file of unique) files.push({ file, durationMs: 1, outcomes: [{ file, groups: [], title: distributedTitle, context, status: 'passed' }, ...exclusiveOutcomes(file, context)], failures: [] })",
  "    units.push({ ...common, files })",
  "  }",
  "}",
  "mkdirSync(join(root, 'reports'), { recursive: true })",
  "writeFileSync(join(root, 'reports', 'synthetic.json'), JSON.stringify({ job: 'synthetic', units }, null, 2) + '\\n')",
  "const names = [...new Set(['plan', 'static', 'test', 'db', 'images', 'ci', ...plan.map((job) => job.name)])]",
  "writeFileSync(join(root, 'needs.json'), JSON.stringify(Object.fromEntries(names.map((name) => [name, { result: 'success' }]))) + '\\n')",
].join("\n")

const generateReports = (root: string): JobReport[] => {
  write(root, ".suite-reports.mjs", `${reportsScript}\n`)
  const result = spawnSync(process.execPath, [".suite-reports.mjs"], {
    cwd: root,
    env: { ...cleanGitEnvironment(), ASTRO_TELEMETRY_DISABLED: "1" },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  return [JSON.parse(readFileSync(join(root, "reports/synthetic.json"), "utf8")) as JobReport]
}

const fakeGh = (root: string): { bin: string; dir: string } => {
  const bin = join(root, "fake-bin")
  const dir = join(root, "fake-gh")
  mkdirSync(bin, { recursive: true })
  mkdirSync(dir, { recursive: true })
  const script = join(bin, "gh")
  writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const dir = process.env.FAKE_GH_DIR
if (args.includes("--paginate")) {
  process.stdout.write(fs.readFileSync(path.join(dir, "artifacts.jsonl"), "utf8"))
} else if (/\\/actions\\/workflows\\/ci\\.yml\\/runs\\?/.test(args[1] || "")) {
  const runs = path.join(dir, "push-runs.json")
  process.stdout.write(fs.existsSync(runs) ? fs.readFileSync(runs, "utf8") : JSON.stringify({ total_count: 0, workflow_runs: [] }))
} else if (/\\/actions\\/runs\\/\\d+$/.test(args[1] || "")) {
  process.stdout.write(fs.readFileSync(path.join(dir, "run.json"), "utf8"))
} else if (/\\/actions\\/artifacts\\/(\\d+)\\/zip$/.test(args[1] || "")) {
  const id = args[1].match(/\\/actions\\/artifacts\\/(\\d+)\\/zip$/)[1]
  process.stdout.write(fs.readFileSync(path.join(dir, "artifact-" + id + ".zip")))
} else {
  console.error("unexpected gh " + args.join(" "))
  process.exit(1)
}
`
  )
  chmodSync(script, 0o755)
  return { bin, dir }
}

const installArtifact = (
  fake: { dir: string },
  options: { artifactId: number; runId: number; sha: string; inventory: unknown }
): void => {
  const json = join(fake.dir, `inventory-${options.artifactId}.json`)
  const zip = join(fake.dir, `artifact-${options.artifactId}.zip`)
  writeFileSync(json, JSON.stringify(options.inventory))
  const made = spawnSync(
    "python3",
    [
      "-c",
      "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:\n z.write(sys.argv[2], 'inventory.json')",
      zip,
      json,
    ],
    { encoding: "utf8" }
  )
  assert.equal(made.status, 0, made.stderr)
  writeFileSync(
    join(fake.dir, "artifacts.jsonl"),
    `${JSON.stringify({
      id: options.artifactId,
      name: "test-inventory",
      expired: false,
      workflow_run: {
        id: options.runId,
        head_sha: options.sha,
        head_repository_id: REPO_ID,
        repository_id: REPO_ID,
      },
    })}\n`
  )
  writeFileSync(
    join(fake.dir, "run.json"),
    JSON.stringify({
      id: options.runId,
      path: ".github/workflows/ci.yml",
      event: "push",
      status: "completed",
      conclusion: "success",
      head_sha: options.sha,
      head_branch: "main",
      repository: { id: REPO_ID, full_name: REPO },
      head_repository: { id: REPO_ID, full_name: REPO },
    })
  )
}

const mainPushRun = (
  sha: string,
  changes: Record<string, unknown> = {}
): Record<string, unknown> => ({
  id: 900,
  path: ".github/workflows/ci.yml",
  event: "push",
  status: "completed",
  conclusion: "success",
  head_sha: sha,
  head_branch: "main",
  repository: { id: REPO_ID, full_name: REPO },
  head_repository: { id: REPO_ID, full_name: REPO },
  ...changes,
})

const writePushRuns = (fake: { dir: string }, runs: readonly Record<string, unknown>[]): void => {
  writeFileSync(
    join(fake.dir, "push-runs.json"),
    JSON.stringify({ total_count: runs.length, workflow_runs: runs })
  )
}

const runVerify = (
  root: string,
  fake: { dir: string; bin: string },
  extraEnv: Record<string, string> = {}
) => {
  const env: NodeJS.ProcessEnv = {
    ...cleanGitEnvironment(),
    PATH: `${fake.bin}:${process.env.PATH ?? ""}`,
    FAKE_GH_DIR: fake.dir,
    GITHUB_REPOSITORY: REPO,
    ASTRO_TELEMETRY_DISABLED: "1",
    NEEDS: readFileSync(join(root, "needs.json"), "utf8"),
    ...extraEnv,
  }
  for (const name of [
    "GITHUB_EVENT_NAME",
    "GITHUB_HEAD_SHA",
    "GITHUB_SHA",
    "GITHUB_EVENT_BEFORE",
    "GITHUB_REF",
    "GITHUB_REF_NAME",
    "GITHUB_HEAD_REF",
    "GITHUB_BASE_REF",
    "GITHUB_BASE_SHA",
    "GITHUB_STEP_SUMMARY",
  ]) {
    if (!(name in extraEnv)) Reflect.deleteProperty(env, name)
  }
  const result = spawnSync(process.execPath, ["scripts/suite-run.mts", "verify", "reports"], {
    cwd: root,
    env,
    encoding: "utf8",
  })
  return { ...result, combined: `${result.stdout}\n${result.stderr}` }
}

describe("CLI verify inventory provenance and recovery flows", () => {
  it("passes equal and added successors, publishes a reusable next base and rejects unauthorized removal", () => {
    const root = copyRepository()
    try {
      const base = commit(root, "base")
      const baseTree = git(root, "rev-parse", "HEAD^{tree}").trim()
      const baseReports = generateReports(root)
      const baseInventory = compileInventory(baseReports, {
        repository: REPO,
        commit: base,
        tree: baseTree,
      })
      const fake = fakeGh(root)
      installArtifact(fake, { artifactId: 10, runId: 20, sha: base, inventory: baseInventory })

      const equal = (() => {
        git(root, "commit", "--allow-empty", "--quiet", "-m", "equal successor")
        return git(root, "rev-parse", "HEAD").trim()
      })()
      const equalResult = runVerify(root, fake)
      assert.equal(equalResult.status, 0, equalResult.combined)
      assert.match(equalResult.stdout, /\| \*\*Total\*\*/)
      const equalInventoryPath = join(root, "test-inventory/inventory.json")
      assert.equal(existsSync(equalInventoryPath), true)
      const equalInventory = JSON.parse(readFileSync(equalInventoryPath, "utf8"))
      assert.equal(equalInventory.commit, equal)
      assert.equal(equalInventory.tree, baseTree)
      assert.deepEqual(equalInventory.counts, baseInventory.counts)

      // The CI job verifies reports read from disk, not only the images job at execution time:
      // dropping every outcome of one required Playwright mode from the artifact fails there too.
      const reportFile = join(root, "reports/synthetic.json")
      const synthetic = JSON.parse(readFileSync(reportFile, "utf8")) as JobReport
      for (const unit of synthetic.units) {
        if (unit.project !== "e2e") continue
        for (const file of unit.files) {
          file.outcomes = file.outcomes.filter((outcome) => outcome.context.mode !== "preview")
        }
      }
      writeFileSync(reportFile, `${JSON.stringify(synthetic, null, 2)}\n`)
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const tampered = runVerify(root, fake)
      assert.equal(tampered.status, 1, tampered.combined)
      assert.match(tampered.combined, /Playwright mode preview produced no results/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      generateReports(root)

      // A legitimate addition publishes a new candidate inventory.
      const added = (() => {
        write(
          root,
          "apps/api/src/cli-addition.test.ts",
          `import { expect, it } from "vitest"\nit("addition", () => { expect(1).toBe(1) })\n`
        )
        return commit(root, "addition")
      })()
      const addedTree = git(root, "rev-parse", "HEAD^{tree}").trim()
      generateReports(root)
      installArtifact(fake, {
        artifactId: 11,
        runId: 21,
        sha: equal,
        inventory: equalInventory,
      })
      const addedResult = runVerify(root, fake)
      assert.equal(addedResult.status, 0, addedResult.combined)
      const addedInventory = JSON.parse(readFileSync(equalInventoryPath, "utf8"))
      assert.equal(addedInventory.commit, added)
      assert.equal(addedInventory.tree, addedTree)
      assert.equal(addedInventory.counts.files, equalInventory.counts.files + 1)
      assert.equal(addedInventory.counts.executed, equalInventory.counts.executed + 1)

      // The new inventory serves as the next base; an unauthorized removal fails and publishes nothing.
      rmSync(join(root, "apps/web/src/theme/theme.test.ts"))
      const removed = commit(root, "unauthorized removal")
      generateReports(root)
      installArtifact(fake, {
        artifactId: 12,
        runId: 22,
        sha: added,
        inventory: addedInventory,
      })
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const removedResult = runVerify(root, fake)
      assert.equal(removedResult.status, 1, removedResult.combined)
      assert.match(removedResult.combined, /no longer runs/)
      assert.match(removedResult.combined, /theme\.test\.ts/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      // A dispatch on the removed main commit cannot approve the same removal without an
      // independent completed successful push on main for that exact SHA.
      writePushRuns(fake, [])
      const dispatch = runVerify(root, fake, {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: removed,
        RECOVERY_SHA: removed,
      })
      assert.equal(dispatch.status, 1, dispatch.combined)
      assert.match(
        dispatch.combined,
        /manual inventory recovery requires an independent completed successful Product CI push on main/
      )
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("refuses a pull request whose merge tree differs from its head tree without publishing", () => {
    const root = copyRepository()
    try {
      const base = commit(root, "base")
      const baseTree = git(root, "rev-parse", "HEAD^{tree}").trim()
      write(root, "main-addition.txt", "main\n")
      const main = commit(root, "main side")
      const mainTree = git(root, "rev-parse", "HEAD^{tree}").trim()
      const mainReports = generateReports(root)
      const mainInventory = compileInventory(mainReports, {
        repository: REPO,
        commit: main,
        tree: mainTree,
      })
      git(root, "checkout", "--quiet", "-b", "feature", base)
      write(root, "feature-addition.txt", "feature\n")
      const feature = commit(root, "feature side")
      git(root, "checkout", "--quiet", "main")
      git(root, "merge", "--quiet", "--no-edit", "--no-ff", "feature")
      const merge = git(root, "rev-parse", "HEAD").trim()
      assert.notEqual(merge, feature)
      generateReports(root)
      const fake = fakeGh(root)
      installArtifact(fake, { artifactId: 13, runId: 23, sha: main, inventory: mainInventory })
      const result = runVerify(root, fake, {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_HEAD_SHA: feature,
        GITHUB_BASE_SHA: main,
      })
      assert.equal(result.status, 1, result.combined)
      assert.match(result.combined, /tested head cannot be certified/)
      assert.match(result.combined, /differs from its head tree/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      void baseTree
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it("keeps synthetic slices distributed and models every exclusive rule when runbook is present", () => {
    const root = copyRepository()
    try {
      write(
        root,
        "packages/operations/src/runbook.int.test.ts",
        "process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX\nprocess.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL\n"
      )
      const [report] = generateReports(root)
      assert.ok(report)
      const runbookUnits = report.units.filter(({ project }) => project === "runbook")
      assert.deepEqual(
        runbookUnits.map(({ part }) => part),
        ["1/3", "2/3", "3/3"]
      )
      const traceTitle = "knows every function that each scenario runs"
      assert.deepEqual(
        runbookUnits.map((unit) => {
          const outcomes = unit.files.flatMap(({ outcomes: own }) => own)
          return [
            unit.part,
            outcomes.find(
              ({ title, groups }) => title === "synthetic distributed" && groups.length === 0
            )?.status,
            outcomes.find(({ title }) => title === traceTitle)?.status,
          ]
        }),
        [
          ["1/3", "passed", "passed"],
          ["2/3", "passed", "skipped"],
          ["3/3", "passed", "skipped"],
        ]
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("fails closed on an expired base in push and recovers only with confirmed main dispatch", () => {
    const root = copyRepository()
    try {
      const base = commit(root, "base")
      git(root, "commit", "--allow-empty", "--quiet", "-m", "current main")
      const current = git(root, "rev-parse", "HEAD").trim()
      const currentTree = git(root, "rev-parse", "HEAD^{tree}").trim()
      const reports = generateReports(root)
      const fake = fakeGh(root)
      // An expired exact-base artifact cannot authorize a normal push.
      installArtifact(fake, {
        artifactId: 30,
        runId: 40,
        sha: base,
        inventory: compileInventory(reports, {
          repository: REPO,
          commit: base,
          tree: git(root, "rev-parse", `${base}^{tree}`).trim(),
        }),
      })
      const artifactMeta = JSON.parse(
        readFileSync(join(fake.dir, "artifacts.jsonl"), "utf8")
      ) as Record<string, unknown>
      artifactMeta.expired = true
      writeFileSync(join(fake.dir, "artifacts.jsonl"), `${JSON.stringify(artifactMeta)}\n`)
      const push = runVerify(root, fake, {
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_BEFORE: base,
        GITHUB_SHA: current,
      })
      assert.equal(push.status, 1, push.combined)
      assert.match(push.combined, /expired/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)

      // Invalid dispatch ref or SHA confirmation cannot bypass the gate.
      for (const broken of [
        { GITHUB_REF: "refs/heads/other", RECOVERY_SHA: current },
        { GITHUB_REF: "refs/heads/main", RECOVERY_SHA: base },
        { GITHUB_REF: "refs/heads/main", GITHUB_SHA: "0".repeat(40), RECOVERY_SHA: "0".repeat(40) },
      ]) {
        rmSync(join(root, "test-inventory"), { recursive: true, force: true })
        const rejected = runVerify(
          root,
          fake,
          Object.assign(
            {
              GITHUB_EVENT_NAME: "workflow_dispatch",
              GITHUB_REF: "refs/heads/main",
              GITHUB_SHA: current,
              RECOVERY_SHA: current,
            },
            broken
          )
        )
        assert.equal(rejected.status, 1, rejected.combined)
        assert.match(rejected.combined, /manual recovery request is invalid/)
        assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      }

      // Without an independent completed successful main push for the exact SHA, the dispatch
      // cannot recover even with the exact confirmation.
      writePushRuns(fake, [])
      const unproven = runVerify(root, fake, {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: current,
        RECOVERY_SHA: current,
      })
      assert.equal(unproven.status, 1, unproven.combined)
      assert.match(
        unproven.combined,
        /manual inventory recovery requires an independent completed successful Product CI push on main/
      )
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      // The confirmed current-main dispatch recovers the exact tree when the prior successful
      // main push for that SHA exists independently, even though the base artifact expired.
      writePushRuns(fake, [mainPushRun(current)])
      const recovered = runVerify(root, fake, {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: current,
        RECOVERY_SHA: current,
      })
      assert.equal(recovered.status, 0, recovered.combined)
      assert.match(recovered.stdout, /Manual recovery: validating the complete tree/)
      const inventory = JSON.parse(
        readFileSync(join(root, "test-inventory/inventory.json"), "utf8")
      )
      assert.equal(inventory.commit, current)
      assert.equal(inventory.tree, currentTree)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("CLI pre-push checkout protection", () => {
  it("refuses divergent refs and any dirty tracked or untracked file before running typecheck", () => {
    const root = copyRepository()
    try {
      const base = commit(root, "base")
      write(root, "docs/pre-push-probe.md", "docs\n")
      const docsHead = commit(root, "docs head")
      git(root, "checkout", "--quiet", "-b", "other", base)
      write(root, "src/other-tree.ts", "export const other = 1\n")
      const other = commit(root, "other tree")
      git(root, "checkout", "--quiet", "main")

      const bin = mkdtempSync(join(tmpdir(), "suite-cli-bin-"))
      const marker = join(bin, "pnpm-called")
      const pnpm = join(bin, "pnpm")
      writeFileSync(pnpm, `#!/bin/sh\ntouch "$FAKE_PNPM_MARKER"\nexit 0\n`)
      chmodSync(pnpm, 0o755)
      const env: NodeJS.ProcessEnv = {
        ...cleanGitEnvironment(),
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        FAKE_PNPM_MARKER: marker,
      }
      const push = (input: string) => {
        const result = spawnSync(process.execPath, ["scripts/suite-run.mts", "push"], {
          cwd: root,
          env,
          encoding: "utf8",
          input,
        })
        return { ...result, combined: `${result.stdout}\n${result.stderr}` }
      }

      const clean = push(`refs/heads/main ${docsHead} refs/heads/main ${base}\n`)
      assert.equal(clean.status, 0, clean.combined)
      assert.equal(existsSync(marker), true)

      // An up-to-date push gives Git an empty stdin; there is nothing to check and no typecheck
      // or test process is started. A malformed non-empty line is still refused.
      rmSync(marker, { force: true })
      const nothing = push("")
      assert.equal(nothing.status, 0, nothing.combined)
      assert.equal(existsSync(marker), false)
      const malformed = push("not-a-four-field-line\n")
      assert.equal(malformed.status, 1, malformed.combined)
      assert.match(malformed.combined, /malformed pre-push ref line/)
      assert.equal(existsSync(marker), false)
      // A real stdin read error (a directory descriptor returns EISDIR) is not an empty EOF; it
      // reaches main's error handling and never authorizes the push.
      const directoryFd = openSync(root, "r")
      try {
        const unreadable = spawnSync(process.execPath, ["scripts/suite-run.mts", "push"], {
          cwd: root,
          env,
          encoding: "utf8",
          stdio: [directoryFd, "pipe", "pipe"],
        })
        assert.equal(unreadable.status, 2, `${unreadable.stdout}\n${unreadable.stderr}`)
        assert.match(unreadable.stderr, /EISDIR|illegal operation on a directory|directory/i)
        assert.doesNotMatch(unreadable.stderr, /malformed pre-push ref line|no refs/)
        assert.equal(existsSync(marker), false)
      } finally {
        closeSync(directoryFd)
      }

      // Negative control: dirty Markdown outside the pushed diff must be refused, even though
      // this push itself only changes documentation.
      rmSync(marker, { force: true })
      write(root, "README.md", "dirty documentation outside the pushed diff\n")
      const dirtyDocs = push(`refs/heads/main ${docsHead} refs/heads/main ${base}\n`)
      assert.equal(dirtyDocs.status, 1, dirtyDocs.combined)
      assert.match(dirtyDocs.combined, /worktree diverges.*README\.md.*including documentation/)
      assert.equal(existsSync(marker), false)
      git(root, "reset", "--hard", "-q", docsHead)

      rmSync(marker, { force: true })
      const divergent = push(`refs/heads/other ${other} refs/heads/other ${base}\n`)
      assert.equal(divergent.status, 1, divergent.combined)
      assert.match(divergent.combined, /Refusing pre-push: .*checkout HEAD/)
      assert.equal(existsSync(marker), false)

      write(root, "src/untracked.ts", "export const dirty = 1\n")
      const dirty = push(`refs/heads/main ${docsHead} refs/heads/main ${base}\n`)
      assert.equal(dirty.status, 1, dirty.combined)
      assert.match(dirty.combined, /worktree diverges.*src\/untracked\.ts/)
      assert.equal(existsSync(marker), false)
      git(root, "add", "src/untracked.ts")
      const staged = push(`refs/heads/main ${docsHead} refs/heads/main ${base}\n`)
      assert.equal(staged.status, 1, staged.combined)
      assert.match(staged.combined, /worktree diverges.*src\/untracked\.ts/)
      assert.equal(existsSync(marker), false)
      git(root, "reset", "--quiet", "HEAD", "--", "src/untracked.ts")
      rmSync(join(root, "src/untracked.ts"))
      // A branch deletion has no tree to compare and no changed files; typecheck still runs.
      const deletion = push(
        `(delete) 0000000000000000000000000000000000000000 refs/heads/gone ${base}\n`
      )
      assert.equal(deletion.status, 0, deletion.combined)
      assert.equal(existsSync(marker), true)
      rmSync(bin, { recursive: true, force: true })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("refuses local --report and job runbook full slices before starting any runner", () => {
    const root = copyRepository()
    try {
      write(
        root,
        "packages/operations/src/runbook.int.test.ts",
        "process.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX\nprocess.env.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL\n"
      )
      const env: NodeJS.ProcessEnv = {
        ...cleanGitEnvironment(),
        ASTRO_TELEMETRY_DISABLED: "1",
      }
      for (const name of [
        "GITHUB_ACTIONS",
        "GITHUB_WORKFLOW",
        "CI",
        "GITHUB_EVENT_NAME",
        "GITHUB_REF",
        "GITHUB_SHA",
        "GITHUB_REPOSITORY",
      ]) {
        Reflect.deleteProperty(env, name)
      }
      for (const args of [
        ["run", "--report", "runbook"],
        ["job", "runbook 1/3"],
        ["job", "runbook 2/3"],
        ["job", "runbook 3/3"],
      ]) {
        const result = spawnSync(process.execPath, ["scripts/suite-run.mts", ...args], {
          cwd: root,
          env,
          encoding: "utf8",
        })
        assert.equal(result.status, 2, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`)
        assert.match(
          result.stderr,
          /the runbook mutation sweep runs only in GitHub Actions Product CI/
        )
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("CLI interruption and ordinary failures", () => {
  it("forwards a signal only to the current unit, waits for it and never starts the next unit, while ordinary failures continue", async () => {
    const root = copyRepository()
    const signalFirst = join(root, "signal-first")
    const signalSecond = join(root, "signal-second")
    const failFirst = join(root, "fail-first")
    const failSecond = join(root, "fail-second")
    try {
      const firstFile = "scripts/signal-first.test.mts"
      const secondFile = "infra/probe/test/unit/signal-second.test.mts"
      write(
        root,
        firstFile,
        `import { it } from "node:test"
        import { writeFileSync } from "node:fs"
        it("waits for interruption", async () => {
          writeFileSync(process.env.SIGNAL_FIRST_MARKER ?? "", "started")
          await new Promise((resolve) => setTimeout(resolve, 60_000))
        })`
      )
      write(
        root,
        secondFile,
        `import { it } from "node:test"
        import { writeFileSync } from "node:fs"
        it("must not start after interruption", () => {
          writeFileSync(process.env.SIGNAL_SECOND_MARKER ?? "", "started")
        })`
      )
      const env: NodeJS.ProcessEnv = {
        ...cleanGitEnvironment(),
        ASTRO_TELEMETRY_DISABLED: "1",
        SIGNAL_FIRST_MARKER: signalFirst,
        SIGNAL_SECOND_MARKER: signalSecond,
        FAIL_FIRST_MARKER: failFirst,
        FAIL_SECOND_MARKER: failSecond,
      }
      for (const name of [
        "GITHUB_ACTIONS",
        "GITHUB_WORKFLOW",
        "CI",
        "GITHUB_EVENT_NAME",
        "GITHUB_REF",
        "GITHUB_SHA",
        "GITHUB_REPOSITORY",
        "NODE_TEST_CONTEXT",
      ]) {
        Reflect.deleteProperty(env, name)
      }
      const runner = spawn(
        process.execPath,
        ["scripts/suite-run.mts", "run", firstFile, secondFile],
        { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] }
      )
      let stdout = ""
      let stderr = ""
      runner.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      runner.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => runner.once("close", (code, signal) => resolveExit({ code, signal }))
      )
      let finished = false
      try {
        const deadline = Date.now() + 10_000
        while (!existsSync(signalFirst)) {
          if (Date.now() > deadline)
            throw new Error(`first unit did not start: ${stdout}\n${stderr}`)
          await new Promise((resolveWait) => setTimeout(resolveWait, 20))
        }
        assert.equal(existsSync(signalSecond), false)
        assert.ok(runner.pid)
        process.kill(runner.pid, "SIGTERM")
        let waitTimer: ReturnType<typeof setTimeout> | undefined
        try {
          const result = await Promise.race([
            closed,
            new Promise<never>((_resolve, reject) => {
              waitTimer = setTimeout(
                () => reject(new Error(`runner did not exit: ${stdout}\n${stderr}`)),
                10_000
              )
            }),
          ])
          finished = true
          assert.equal(result.code, 143, `${stdout}\n${stderr}`)
          assert.equal(result.signal, null)
          assert.equal(existsSync(signalSecond), false)
          assert.match(stderr, /interrupted by SIGTERM/)
        } finally {
          if (waitTimer) clearTimeout(waitTimer)
        }
      } finally {
        if (!finished && runner.pid) {
          try {
            process.kill(runner.pid, "SIGKILL")
          } catch {
            // The runner already closed between the timeout and the forced kill.
          }
          let killTimer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              closed,
              new Promise<void>((resolveWait) => {
                killTimer = setTimeout(resolveWait, 2_000)
              }),
            ])
          } finally {
            if (killTimer) clearTimeout(killTimer)
          }
        }
      }

      // A normal failing test is not an interruption: the next unit still runs.
      const failingFirst = "scripts/fail-first.test.mts"
      const failingSecond = "infra/probe/test/unit/fail-second.test.mts"
      write(
        root,
        failingFirst,
        `import { it } from "node:test"
        import { writeFileSync } from "node:fs"
        it("fails normally", () => {
          writeFileSync(process.env.FAIL_FIRST_MARKER ?? "", "started")
          throw new Error("ordinary failure")
        })`
      )
      write(
        root,
        failingSecond,
        `import { it } from "node:test"
        import { writeFileSync } from "node:fs"
        it("runs after an ordinary failure", () => {
          writeFileSync(process.env.FAIL_SECOND_MARKER ?? "", "started")
        })`
      )
      const failedRun = spawnSync(
        process.execPath,
        ["scripts/suite-run.mts", "run", failingFirst, failingSecond],
        { cwd: root, env, encoding: "utf8" }
      )
      assert.equal(failedRun.status, 1, `${failedRun.stdout}\n${failedRun.stderr}`)
      assert.equal(existsSync(failFirst), true)
      assert.equal(existsSync(failSecond), true)

      // A filtered split-file loop also stops before the next file after interruption.
      const splitFirst = "infra/deploy/test/integration/cli.integration.test.mts"
      const splitSecond = "infra/deploy/test/integration/environment.integration.test.mts"
      const splitFirstMarker = join(root, "split-first")
      const splitSecondMarker = join(root, "split-second")
      const projectsFile = join(root, "scripts/suite-projects.mts")
      const projectsSource = readFileSync(projectsFile, "utf8")
      const deployNeeds =
        "    concurrency: 1,\n    needs: { install: true, docker: true, postgresImage: true },\n    timeout: 15,"
      assert.ok(projectsSource.includes(deployNeeds))
      writeFileSync(
        projectsFile,
        projectsSource.replace(
          deployNeeds,
          "    concurrency: 1,\n    needs: { install: true, docker: true },\n    timeout: 15,"
        )
      )
      write(
        root,
        splitFirst,
        `import { it } from "node:test"
        import { writeFileSync } from "node:fs"
        it("operator CLI: the daily path", async () => {
          writeFileSync(process.env.SPLIT_FIRST_MARKER ?? "", "started")
          await new Promise((resolve) => setTimeout(resolve, 60_000))
        })`
      )
      write(
        root,
        splitSecond,
        `import { it } from "node:test"
        import { writeFileSync } from "node:fs"
        it("must not start after split interruption", () => {
          writeFileSync(process.env.SPLIT_SECOND_MARKER ?? "", "started")
        })`
      )
      const splitRunner = spawn(
        process.execPath,
        ["scripts/suite-run.mts", "run", "--part", "3/5", splitFirst, splitSecond],
        {
          cwd: root,
          env: {
            ...env,
            SPLIT_FIRST_MARKER: splitFirstMarker,
            SPLIT_SECOND_MARKER: splitSecondMarker,
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      )
      let splitStdout = ""
      let splitStderr = ""
      splitRunner.stdout?.setEncoding("utf8").on("data", (chunk: string) => (splitStdout += chunk))
      splitRunner.stderr?.setEncoding("utf8").on("data", (chunk: string) => (splitStderr += chunk))
      const splitClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => splitRunner.once("close", (code, signal) => resolveExit({ code, signal }))
      )
      let splitFinished = false
      try {
        const deadline = Date.now() + 10_000
        while (!existsSync(splitFirstMarker)) {
          if (Date.now() > deadline)
            throw new Error(`split file did not start: ${splitStdout}\n${splitStderr}`)
          await new Promise((resolveWait) => setTimeout(resolveWait, 20))
        }
        assert.equal(existsSync(splitSecondMarker), false)
        assert.ok(splitRunner.pid)
        process.kill(splitRunner.pid, "SIGTERM")
        let splitWaitTimer: ReturnType<typeof setTimeout> | undefined
        try {
          const result = await Promise.race([
            splitClosed,
            new Promise<never>((_resolve, reject) => {
              splitWaitTimer = setTimeout(
                () =>
                  reject(new Error(`split runner did not exit: ${splitStdout}\n${splitStderr}`)),
                10_000
              )
            }),
          ])
          splitFinished = true
          assert.equal(result.code, 143, `${splitStdout}\n${splitStderr}`)
          assert.equal(result.signal, null)
          assert.equal(existsSync(splitSecondMarker), false)
          assert.match(splitStderr, /interrupted by SIGTERM/)
        } finally {
          if (splitWaitTimer) clearTimeout(splitWaitTimer)
        }
      } finally {
        if (!splitFinished && splitRunner.pid) {
          try {
            process.kill(splitRunner.pid, "SIGKILL")
          } catch {
            // The runner already closed between the timeout and the forced kill.
          }
          let splitKillTimer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              splitClosed,
              new Promise<void>((resolveWait) => {
                splitKillTimer = setTimeout(resolveWait, 2_000)
              }),
            ])
          } finally {
            if (splitKillTimer) clearTimeout(splitKillTimer)
          }
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("CLI startup without installed packages", () => {
  it("starts plan, verify and job from an archive checkout without node_modules or TypeScript", () => {
    const root = copyRepository()
    try {
      assert.equal(existsSync(join(root, "node_modules")), false)
      const env: NodeJS.ProcessEnv = {
        ...cleanGitEnvironment(),
        ASTRO_TELEMETRY_DISABLED: "1",
      }
      for (const name of [
        "GITHUB_ACTIONS",
        "GITHUB_WORKFLOW",
        "CI",
        "GITHUB_EVENT_NAME",
        "GITHUB_EVENT_BEFORE",
        "GITHUB_HEAD_SHA",
        "GITHUB_REF",
        "GITHUB_SHA",
        "GITHUB_REPOSITORY",
        "RECOVERY_SHA",
        "NEEDS",
      ]) {
        Reflect.deleteProperty(env, name)
      }
      const run = (args: readonly string[]) =>
        spawnSync(process.execPath, ["scripts/suite-run.mts", ...args], {
          cwd: root,
          env,
          encoding: "utf8",
        })
      const plan = run(["plan"])
      assert.equal(plan.status, 0, `${plan.stdout}\n${plan.stderr}`)
      assert.match(plan.stdout, /^tests=/m)
      assert.match(plan.stdout, /^db=/m)
      assert.doesNotMatch(`${plan.stdout}\n${plan.stderr}`, /ERR_MODULE_NOT_FOUND/)
      const verify = run(["verify", "reports"])
      assert.equal(verify.status, 2, `${verify.stdout}\n${verify.stderr}`)
      assert.match(verify.stderr, /NEEDS has no job/)
      assert.doesNotMatch(`${verify.stdout}\n${verify.stderr}`, /ERR_MODULE_NOT_FOUND/)
      const job = run(["job", "no-such-job"])
      assert.equal(job.status, 2, `${job.stdout}\n${job.stderr}`)
      assert.match(job.stderr, /unknown job no-such-job/)
      assert.doesNotMatch(`${job.stdout}\n${job.stderr}`, /ERR_MODULE_NOT_FOUND/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

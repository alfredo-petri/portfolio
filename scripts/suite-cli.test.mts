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

import { goodParts, handOver } from "./measurement-fixture.mts"
import { ADOPTION_GUARD_FILES, ADOPTION_REFERENCE, BOOTSTRAP_BASE_SHA } from "./suite-baseline.mts"
import { compileInventory, type FileReport, type JobReport } from "./suite-report.mts"
import { ROOT, RUNBOOK_PARTS } from "./suite-projects.mts"

const cleanGitEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
}

// What a person or a runner may have, and that no fixture needs.
const withoutSecrets = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(env).filter(([key]) => !/TOKEN|SECRET|PASSW|CREDENTIAL|_KEY$|_URL$/i.test(key))
  )

const REPO = "alfredo-petri/portfolio"
const REPO_ID = 1157846958
const MEASUREMENTS = ".git/measurements"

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
  "import { makeContext, unitContext } from './scripts/suite-report.mts'",
  "import { REQUIRED_JOBS } from './scripts/suite-run.mts'",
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
  "  const slice = project.division.kind === 'slices'",
  // A new file can move the others to another shard, as in the CI, and the name of a test does not follow it.
  "  const isShard = project.division.kind === 'shards'",
  "  const distributedTitle = slice ? 'synthetic distributed' : isShard ? 'synthetic' : 'synthetic ' + unit.part",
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
  "    const { modes } = project.playwright",
  "    for (const file of unique) {",
  "      const outcomes = modes.map((mode) => ({ file, groups: [], title: distributedTitle, context: makeContext('playwright', context.environment, { ...context, mode, project: 'desktop', browser: 'chromium' }), status: 'passed' }))",
  "      for (const declaration of declarations.filter((item) => item.file === file)) {",
  "        const rule = declaration.context",
  "        if (!rule) continue",
  "        outcomes.push({ file, groups: [...declaration.groups], title: declaration.title, context: makeContext('playwright', rule.environment ?? context.environment, { ...context, mode: rule.mode, project: rule.project, browser: rule.browser }), status: 'skipped' })",
  "      }",
  "      allOutcomes.push(...outcomes)",
  "      files.push({ file, durationMs: 1, outcomes, failures: [] })",
  "    }",
  "    const documents = modes.map((mode) => ({ mode, evidence: { mode, occurrences: allOutcomes.filter((entry) => entry.context.mode === mode).map((entry) => ({ file: entry.file, groups: [...entry.groups], title: entry.title, project: entry.context.project, browser: entry.context.browser })) } }))",
  "    units.push({ ...common, files, evidence: { playwright: { documents } } })",
  "  } else {",
  "    for (const file of unique) files.push({ file, durationMs: 1, outcomes: [{ file, groups: [], title: distributedTitle, context, status: 'passed' }, ...exclusiveOutcomes(file, context)], failures: [] })",
  "    units.push({ ...common, files })",
  "  }",
  "}",
  "mkdirSync(join(root, 'reports'), { recursive: true })",
  "writeFileSync(join(root, 'reports', 'synthetic.json'), JSON.stringify({ job: 'synthetic', units }, null, 2) + '\\n')",
  "writeFileSync(join(root, 'needs.json'), JSON.stringify(Object.fromEntries(REQUIRED_JOBS.map((name) => [name, { result: 'success' }]))) + '\\n')",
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

const copyRepositoryAtAdoptionBase = (): { root: string; base: string; feature: string } => {
  const root = copyRepository()
  git(root, "add", "-A")
  const baseTree = git(root, "write-tree").trim()
  const commitTree = (tree: string, ...parents: string[]) =>
    git(
      root,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.test",
      "commit-tree",
      tree,
      ...parents.flatMap((parent) => ["-p", parent]),
      "-m",
      "fixture"
    ).trim()
  const base = commitTree(baseTree)
  const baselineFile = join(root, "scripts/suite-baseline.mts")
  const baselineSource = readFileSync(baselineFile, "utf8")
  const originalLiteral = `export const BOOTSTRAP_BASE_SHA = "${BOOTSTRAP_BASE_SHA}"`
  assert.ok(baselineSource.includes(originalLiteral))
  writeFileSync(
    baselineFile,
    baselineSource.replace(originalLiteral, `export const BOOTSTRAP_BASE_SHA = "${base}"`)
  )
  git(root, "add", "-A")
  const featureTree = git(root, "write-tree").trim()
  const feature = commitTree(featureTree, base)
  const merge = commitTree(featureTree, base, feature)
  git(root, "update-ref", "refs/heads/main", merge)
  git(root, "reset", "--mixed", "--quiet", merge)
  return { root, base, feature }
}

const writeJobReport = (root: string, report: JobReport): void => {
  write(root, "reports/synthetic.json", `${JSON.stringify(report, null, 2)}\n`)
}

const installAdoptionArtifact = (
  fake: { dir: string },
  inventory: unknown,
  rawInventory?: string
): void => {
  installArtifact(fake, {
    artifactId: ADOPTION_REFERENCE.artifactId,
    runId: ADOPTION_REFERENCE.runId,
    sha: ADOPTION_REFERENCE.headSha,
    branch: "ci/test-projects",
    inventory,
    ...(rawInventory === undefined ? {} : { rawInventory }),
  })
  writeFileSync(
    join(fake.dir, "run.json"),
    JSON.stringify(
      mainPushRun(ADOPTION_REFERENCE.headSha, {
        id: ADOPTION_REFERENCE.runId,
        event: "pull_request",
        head_branch: "ci/test-projects",
      })
    )
  )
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
// What changes on GitHub after it answered the request that the trigger names.
process.on("exit", () => {
  const late = path.join(dir, "late")
  if (!fs.existsSync(late) || !args.join(" ").includes(fs.readFileSync(path.join(late, "trigger"), "utf8"))) return
  for (const name of fs.readdirSync(late)) fs.copyFileSync(path.join(late, name), path.join(dir, name))
  fs.rmSync(late, { recursive: true })
})
if (args.includes("--paginate")) {
  process.stdout.write(fs.readFileSync(path.join(dir, "artifacts.jsonl"), "utf8"))
} else if (/\\/actions\\/workflows\\/ci\\.yml\\/runs\\?/.test(args[1] || "")) {
  const sha = /head_sha=([0-9a-f]{40})/.exec(args[1])
  const own = path.join(dir, "runs-" + (sha ? sha[1] : "") + ".json")
  const runs = fs.existsSync(own) ? own : path.join(dir, "push-runs.json")
  process.stdout.write(fs.existsSync(runs) ? fs.readFileSync(runs, "utf8") : JSON.stringify({ total_count: 0, workflow_runs: [] }))
} else if (/\\/actions\\/runs\\/\\d+$/.test(args[1] || "")) {
  const own = path.join(dir, "run-" + args[1].split("/").at(-1) + ".json")
  process.stdout.write(fs.readFileSync(fs.existsSync(own) ? own : path.join(dir, "run.json"), "utf8"))
} else if (/\\/git\\/ref\\/heads\\/main$/.test(args[1] || "")) {
  process.stdout.write(fs.readFileSync(path.join(dir, "main-ref.json"), "utf8"))
} else if (/\\/(commits\\/[0-9a-f]{40}|pulls\\/\\d+)$/.test(args[1] || "")) {
  const name = args[1].split("/").slice(-2).join("-") + ".json"
  process.stdout.write(fs.readFileSync(path.join(dir, name), "utf8"))
} else if (/\\/actions\\/runs\\/\\d+\\/attempts\\/\\d+(\\/jobs\\?per_page=100)?$/.test(args[1] || "")) {
  const [, id, attempt, jobs] = /runs\\/(\\d+)\\/attempts\\/(\\d+)(\\/jobs)?/.exec(args[1])
  const name = "attempt-" + id + "-" + attempt + (jobs ? "-jobs" : "") + ".json"
  process.stdout.write(fs.readFileSync(path.join(dir, name), "utf8"))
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
  // Public reads go without the token, which has no permission for them.
  const curl = join(bin, "curl")
  writeFileSync(
    curl,
    `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const url = process.argv.at(-1)
const found = /^https:\\/\\/api\\.github\\.com\\/repos\\/[^/]+\\/[^/]+\\/(check-suites\\/\\d+|commits\\/[0-9a-f]{40}\\/pulls)(\\?per_page=100)?$/.exec(url)
if (!found || process.env.GH_TOKEN || process.env.GITHUB_TOKEN) {
  console.error("unexpected curl " + process.argv.slice(2).join(" "))
  process.exit(1)
}
const file = path.join(process.env.FAKE_GH_DIR, found[1].replaceAll("/", "-") + ".json")
if (!fs.existsSync(file)) process.exit(22)
process.stdout.write(fs.readFileSync(file, "utf8"))
`
  )
  chmodSync(curl, 0o755)
  return { bin, dir }
}

const installArtifact = (
  fake: { dir: string },
  options: {
    artifactId: number
    runId: number
    sha: string
    branch?: string
    inventory: unknown
    rawInventory?: string
  }
): void => {
  const json = join(fake.dir, `inventory-${options.artifactId}.json`)
  const zip = join(fake.dir, `artifact-${options.artifactId}.zip`)
  writeFileSync(json, options.rawInventory ?? JSON.stringify(options.inventory))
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
        head_branch: options.branch ?? "main",
        head_repository_id: REPO_ID,
        repository_id: REPO_ID,
      },
    })}\n`
  )
  const run = mainPushRun(options.sha, { id: options.runId })
  writeFileSync(join(fake.dir, "run.json"), JSON.stringify(run))
  const runs = join(fake.dir, `runs-${options.sha}.json`)
  if (!existsSync(runs)) {
    writeFileSync(runs, JSON.stringify({ total_count: 1, workflow_runs: [run] }))
  }
}

const mainPushRun = (
  sha: string,
  changes: Record<string, unknown> = {}
): Record<string, unknown> => ({
  id: 900,
  // Later runs have greater numbers, and these fixtures give greater ids to later runs.
  run_number: changes.id ?? 900,
  run_attempt: 1,
  check_suite_id: 800,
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
  for (const run of runs) {
    writeFileSync(join(fake.dir, `run-${String(run.id)}.json`), JSON.stringify(run))
  }
}

// Runs `work` while GitHub changes in the middle of it, and puts back what it had said before.
const changingAfter = (
  fake: { dir: string },
  trigger: string,
  files: Record<string, unknown>,
  work: () => void
): void => {
  const before = Object.keys(files).map((name): [string, string | undefined] => {
    const path = join(fake.dir, name)
    return [path, existsSync(path) ? readFileSync(path, "utf8") : undefined]
  })
  const late = join(fake.dir, "late")
  mkdirSync(late)
  writeFileSync(join(late, "trigger"), trigger)
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(late, name), typeof content === "string" ? content : JSON.stringify(content))
  }
  work()
  assert.equal(existsSync(late), false, `nothing asked for ${trigger}`)
  for (const [path, content] of before) {
    if (content === undefined) rmSync(path, { force: true })
    else writeFileSync(path, content)
  }
}

const mainAt = (fake: { dir: string }, sha: string): void =>
  writeFileSync(
    join(fake.dir, "main-ref.json"),
    JSON.stringify({ ref: "refs/heads/main", object: { type: "commit", sha } })
  )

// The measurements of the run that asks, as its jobs would hand them over.
const measure = (root: string): { needs: string; commit: string; env: Record<string, string> } => {
  const run = { repository: REPO, runId: "900", attempt: 1 }
  // Beside what Git tracks, so that no commit of a fixture takes them.
  const directory = join(root, MEASUREMENTS)
  rmSync(directory, { recursive: true, force: true })
  const commit = git(root, "rev-parse", "HEAD").trim()
  const tree = git(root, "rev-parse", "HEAD^{tree}").trim()
  const handed = handOver(directory, goodParts({ ...run, commit, tree }, join(root, "apps/web")))
  const needs = JSON.parse(readFileSync(join(root, "needs.json"), "utf8")) as Record<string, object>
  for (const [name, { outputs }] of Object.entries(handed)) {
    if (needs[name]) needs[name] = { outputs, ...needs[name] }
  }
  return {
    needs: JSON.stringify(needs),
    commit,
    env: { GITHUB_RUN_ID: run.runId, GITHUB_RUN_ATTEMPT: "1" },
  }
}

const runVerify = (
  root: string,
  fake: { dir: string; bin: string },
  extraEnv: Record<string, string> = {},
  // What happens to the files on their way to the last job.
  onTheWay: () => void = () => {}
) => {
  const measured = measure(root)
  onTheWay()
  const env: NodeJS.ProcessEnv = {
    ...withoutSecrets(cleanGitEnvironment()),
    PATH: `${fake.bin}:${process.env.PATH ?? ""}`,
    FAKE_GH_DIR: fake.dir,
    GITHUB_REPOSITORY: REPO,
    ASTRO_TELEMETRY_DISABLED: "1",
    NEEDS: measured.needs,
    ...measured.env,
    // An event of a test says by itself which commit it checked out.
    ...(extraEnv.GITHUB_EVENT_NAME === undefined ? { GITHUB_SHA: measured.commit } : {}),
    ...extraEnv,
  }
  for (const name of [
    "GITHUB_EVENT_NAME",
    "GITHUB_HEAD_SHA",
    ...(extraEnv.GITHUB_EVENT_NAME === undefined ? [] : ["GITHUB_SHA"]),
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
  const result = spawnSync(
    process.execPath,
    ["scripts/suite-run.mts", "verify", "reports", MEASUREMENTS],
    {
      cwd: root,
      env,
      encoding: "utf8",
    }
  )
  return { ...result, combined: `${result.stdout}\n${result.stderr}` }
}

describe("CLI verify inventory provenance and recovery flows", () => {
  it("publishes no inventory without every job and every measurement of the images", () => {
    const root = copyRepository()
    try {
      const base = commit(root, "base")
      const tree = git(root, "rev-parse", "HEAD^{tree}").trim()
      const inventory = compileInventory(generateReports(root), {
        repository: REPO,
        commit: base,
        tree,
      })
      const fake = fakeGh(root)
      installArtifact(fake, { artifactId: 10, runId: 20, sha: base, inventory })
      git(root, "commit", "--allow-empty", "--quiet", "-m", "successor")
      const published = join(root, "test-inventory/inventory.json")
      const needs = JSON.parse(readFileSync(join(root, "needs.json"), "utf8")) as Record<
        string,
        object
      >
      const verify = (
        changed: Record<string, object>,
        after: (directory: string) => void = () => {}
      ) => {
        rmSync(join(root, "test-inventory"), { recursive: true, force: true })
        writeFileSync(join(root, "needs.json"), JSON.stringify(changed))
        return runVerify(root, fake, {}, () => after(join(root, MEASUREMENTS)))
      }
      const complete = verify(needs)
      assert.equal(complete.status, 0, complete.combined)
      assert.equal(existsSync(published), true)
      assert.match(complete.stdout, /## RF1: 18 samples/)

      const without = (name: string) =>
        Object.fromEntries(Object.entries(needs).filter(([job]) => job !== name))
      const cases: [string, ReturnType<typeof verify>, RegExp][] = [
        // All the reports are complete, and only the list of the jobs is shorter.
        ...["plan", "static", "test", "db", "images", "test-image"].map(
          (name): [string, ReturnType<typeof verify>, RegExp] => [
            `without ${name}`,
            verify(without(name)),
            new RegExp(`the job ${name} is not among the ones that the final job needs`),
          ]
        ),
        ...["failure", "cancelled", "skipped"].map(
          (result): [string, ReturnType<typeof verify>, RegExp] => [
            result,
            verify({ ...needs, "test-image": { result } }),
            new RegExp(`the job test-image ended as ${result}`),
          ]
        ),
        [
          "one more job",
          verify({ ...needs, other: { result: "success" } }),
          /the job other is not a known one/,
        ],
        [
          "no measurement",
          verify(needs, (directory) => rmSync(directory, { recursive: true })),
          /measurement of the test pages is missing/,
        ],
        [
          "a changed measurement",
          verify(needs, (directory) =>
            writeFileSync(
              join(directory, "real.json"),
              readFileSync(join(directory, "real.json"), "utf8").replace("0.95", "1")
            )
          ),
          /measurement of the real pages is not the one that the job images made/,
        ],
      ]
      for (const [name, result, problem] of cases) {
        assert.notEqual(result.status, 0, name)
        assert.match(result.combined, problem, name)
      }
      assert.equal(existsSync(published), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("says only where a content that it cannot read is from, also after a job that failed", () => {
    const secret = "SENTINEL-c4e7b2"
    const root = copyRepository()
    try {
      const base = commit(root, "base")
      const inventory = compileInventory(generateReports(root), {
        repository: REPO,
        commit: base,
        tree: git(root, "rev-parse", "HEAD^{tree}").trim(),
      })
      const fake = fakeGh(root)
      installArtifact(fake, { artifactId: 10, runId: 20, sha: base, inventory })
      git(root, "commit", "--allow-empty", "--quiet", "-m", "successor")
      assert.equal(existsSync(join(root, "node_modules")), false)
      const needs = JSON.parse(readFileSync(join(root, "needs.json"), "utf8")) as object
      writeFileSync(
        join(root, "needs.json"),
        JSON.stringify({ ...needs, static: { result: "failure" } })
      )
      const verify = (file?: string, text?: string, onTheWay: () => void = () => {}) => {
        const summary = join(root, ".git/summary.md")
        writeFileSync(summary, "")
        const path = join(root, file ?? "apps/web/content/site.json")
        const before = readFileSync(path)
        const { status, stdout, stderr } = runVerify(
          root,
          fake,
          { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary },
          () => {
            onTheWay()
            if (file === undefined) return
            if (text === undefined) rmSync(path)
            else writeFileSync(path, text)
          }
        )
        writeFileSync(path, before)
        const outputs = { stdout, stderr, summary: readFileSync(summary, "utf8") }
        // Only whether each output has it, so that a failure here does not write it either.
        const has = (part: string) =>
          Object.entries(outputs).flatMap(([name, said]) => (said.includes(part) ? [name] : []))
        return { status, has }
      }
      const every = ["stdout", "stderr", "summary"]
      const good = verify()
      assert.equal(good.status, 1)
      assert.deepEqual(good.has("the job static ended as failure"), every)
      assert.deepEqual(good.has("the measurements cannot be verified"), [])
      assert.deepEqual(good.has("## RF1: 18 samples"), ["stdout", "summary"])

      for (const [source, folder] of [
        ["real", "apps/web/content"],
        ["test", "apps/web/test/content"],
      ] as const) {
        for (const [name, text] of [
          ["profile", `{ "${secret}": ${secret} }`],
          ["experience", `[{ "${secret}": "${secret}`],
          ["projects", undefined],
          ["site", `${secret}\n::notice::${secret}`],
          // Only the last one of a repeated key would decide the pages.
          ["profile", `{ "en": "${secret}", "en": null, "pt-BR": null }`],
          ["site", `{ "channels": { "en": "${secret}", "\\u0065n": null } }`],
        ] as const) {
          const { status, has } = verify(`${folder}/${name}.json`, text)
          const label = `${source} ${name}`
          assert.equal(status, 1, label)
          const said = `the measurements cannot be verified: the ${source} content cannot be read to plan the pages`
          assert.deepEqual(has(said), every, label)
          assert.deepEqual(has(`::error::${said}`), ["stderr"], label)
          assert.deepEqual(has("the job static ended as failure"), every, label)
          for (const part of [secret.slice(0, 8), `${name}.json`, folder, "JSON", "ENOENT"]) {
            assert.deepEqual(has(part), [], `${label} repeats a part of it`)
          }
        }
      }
      // Any other error of the measurements, which the system tells with a path.
      const other = verify(undefined, undefined, () => {
        rmSync(join(root, MEASUREMENTS), { recursive: true })
        writeFileSync(join(root, MEASUREMENTS), secret)
      })
      const unknown = "the measurements cannot be verified: it failed for another reason"
      assert.deepEqual(other.has(unknown), every)
      for (const part of [secret, "ENOTDIR", "scandir", MEASUREMENTS]) {
        assert.deepEqual(other.has(part), [], "another error repeats a part of it")
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("says no text of the pages of the reports that it reads, and still what the jobs and measurements have", () => {
    const root = copyRepository()
    try {
      const base = commit(root, "base")
      const [report] = generateReports(root)
      assert.ok(report)
      const inventory = compileInventory([report], {
        repository: REPO,
        commit: base,
        tree: git(root, "rev-parse", "HEAD^{tree}").trim(),
      })
      const fake = fakeGh(root)
      installArtifact(fake, { artifactId: 10, runId: 20, sha: base, inventory })
      git(root, "commit", "--allow-empty", "--quiet", "-m", "successor")
      const needs = JSON.parse(readFileSync(join(root, "needs.json"), "utf8")) as object
      writeFileSync(
        join(root, "needs.json"),
        JSON.stringify({ ...needs, static: { result: "failure" } })
      )
      const summary = join(root, ".git/summary.md")
      const every = ["stdout", "stderr", "summary"]
      const titles = ["apps/web/seo", "apps/web/test/seo"].map((folder) => {
        const text = readFileSync(join(root, folder, "en.json"), "utf8")
        return (JSON.parse(text) as { home: { title: string } }).home.title
      })
      for (const [index, text] of titles.entries()) {
        const verify = (change: (file: FileReport) => void) => {
          const changed = structuredClone(report)
          const file = changed.units.find(({ project }) => project === "tooling")?.files[0]
          assert.ok(file)
          change(file)
          writeJobReport(root, changed)
          writeFileSync(summary, "")
          const { status, stdout, stderr } = runVerify(root, fake, {
            GITHUB_ACTIONS: "true",
            GITHUB_STEP_SUMMARY: summary,
          })
          const outputs = { stdout, stderr, summary: readFileSync(summary, "utf8") }
          const has = (part: string) =>
            Object.entries(outputs).flatMap(([name, said]) => (said.includes(part) ? [name] : []))
          assert.equal(status, 1)
          assert.deepEqual(has(text), [], `says the title ${index + 1}`)
          // What does not depend on the refused report is said all the same.
          assert.deepEqual(has("the job static ended as failure"), every)
          assert.deepEqual(has("## RF1: 18 samples"), ["stdout", "summary"])
          assert.equal(existsSync(join(root, "test-inventory")), false)
          return { file: file.file, has }
        }

        const quoted = verify((file) => {
          const [outcome] = file.outcomes
          assert.ok(outcome)
          outcome.status = "failed"
          const message = `expected '${text}' to be 'a'\n    at a safe place`
          file.failures = [{ name: outcome.title, message }]
        })
        assert.deepEqual(quoted.has(`${quoted.file} failed`), every)
        assert.deepEqual(quoted.has("at a safe place"), ["stdout", "summary"])
        assert.deepEqual(quoted.has("was left out"), ["stdout", "summary"])

        for (const change of [
          (file: FileReport) => {
            for (const outcome of file.outcomes) outcome.title = `shows ${text}`
          },
          (file: FileReport) => {
            for (const outcome of file.outcomes) outcome.groups = [text]
          },
        ]) {
          const named = verify(change)
          const said = `the name of a test in ${named.file} has a text of the pages`
          assert.deepEqual(named.has(said), every)
          assert.deepEqual(named.has(`::error::${said}`), ["stderr"])
          assert.deepEqual(named.has("did not run"), [])
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("needs the messages of the interface only to verify, and says only their language", () => {
    const secret = "SENTINEL-9b27f0"
    const root = copyRepository()
    try {
      const base = commit(root, "base")
      const inventory = compileInventory(generateReports(root), {
        repository: REPO,
        commit: base,
        tree: git(root, "rev-parse", "HEAD^{tree}").trim(),
      })
      const fake = fakeGh(root)
      installArtifact(fake, { artifactId: 10, runId: 20, sha: base, inventory })
      git(root, "commit", "--allow-empty", "--quiet", "-m", "successor")
      const head = git(root, "rev-parse", "HEAD").trim()
      assert.equal(existsSync(join(root, "node_modules")), false)
      const needs = JSON.parse(readFileSync(join(root, "needs.json"), "utf8")) as object
      writeFileSync(
        join(root, "needs.json"),
        JSON.stringify({ ...needs, static: { result: "failure" } })
      )

      // Only Git may start, and nothing may listen: no build, server or browser, even if this test fails.
      const guard = join(root, ".git/guard.cjs")
      const breach = join(root, ".git/breach")
      writeFileSync(
        guard,
        `const [cp, net, fs, path] = ["child_process", "net", "fs", "path"].map((name) => require("node:" + name))
const refuse = () => { fs.writeFileSync(${JSON.stringify(breach)}, ""); throw new Error("not in this test") }
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  const real = cp[name]
  cp[name] = (file, ...rest) => path.basename(String(file)) === "git" ? real(file, ...rest) : refuse()
}
net.Server.prototype.listen = refuse
net.Socket.prototype.connect = refuse
require("node:module").syncBuiltinESMExports()
`
      )
      const start = (args: readonly string[]) => {
        const { status, stdout, stderr } = spawnSync(
          process.execPath,
          ["--require", guard, ...args],
          {
            cwd: root,
            env: {
              PATH: process.env.PATH ?? "",
              GITHUB_ACTIONS: "true",
              GITHUB_REPOSITORY: REPO,
              GITHUB_RUN_ID: "900",
              GITHUB_RUN_ATTEMPT: "1",
              GITHUB_SHA: head,
            },
            encoding: "utf8",
            timeout: 60_000,
          }
        )
        const breached = existsSync(breach)
        rmSync(breach, { force: true })
        return { status, stdout, stderr, breached }
      }
      for (const body of [
        'import { spawn } from "node:child_process"; spawn("astro", ["build"])',
        'import { execFileSync } from "node:child_process"; execFileSync(process.execPath, ["-v"])',
        'import { createServer } from "node:http"; createServer().listen(0, "127.0.0.1")',
      ]) {
        const { status, breached } = start(["--input-type=module", "-e", body])
        assert.deepEqual([status, breached], [1, true])
      }

      const out = ".git/static.json"
      const measureStatic = () => start(["scripts/release-measure.mts", "static", "--out", out])
      const good = start(["scripts/suite-run.mts", "plan"])
      assert.deepEqual([good.status, good.stderr, good.breached], [0, "", false])
      assert.match(good.stdout, /^tests=.*\ndb=.*\n$/)
      // With good messages it goes on until the packages, which this copy has not.
      const further = measureStatic()
      assert.deepEqual([further.status, further.breached], [1, false])
      assert.equal(
        further.stderr,
        "measurement of the static pages: it failed for another reason\n"
      )

      const every = ["stdout", "stderr", "summary"]
      const home = '{ "heading": "x", "title": "x", "description": "x" }'
      for (const [locale, name, folder, text, said] of [
        ...(["en", "pt-BR"] as const).flatMap((one) => {
          const unread = `the messages in ${one} cannot be read to plan the pages`
          const messages = "src/i18n/messages"
          return [
            [one, "another token", messages, `{ "${secret}": ${secret} }`, unread],
            [
              one,
              "truncated with a command",
              messages,
              `{ "${secret}\n::notice::${secret}`,
              unread,
            ],
            [one, "absent", messages, undefined, unread],
          ] as const
        }),
        // The texts of the site and the invented ones, each with one language and some of its mistakes.
        ...(
          [
            ["real", "seo", "en"],
            ["test", "test/seo", "pt-BR"],
          ] as const
        ).flatMap(([source, texts, one]) => {
          const unread = `the ${source} SEO texts in ${one} cannot be read to plan the pages`
          const repeated = `{ "locale": "${secret}", "\\u006cocale": "${one}", "home": ${home} }`
          return [
            [
              one,
              `${source} SEO with a command`,
              texts,
              `{ "${secret}\n::notice::${secret}`,
              unread,
            ],
            [one, `${source} SEO without a text`, texts, `{ "home": "${secret}" }`, unread],
            [one, `${source} SEO with a repeated key`, texts, repeated, unread],
            [one, `${source} SEO absent`, texts, undefined, unread],
          ] as const
        }),
        [
          "en",
          "invented SEO that is not the recorded one",
          "test/seo",
          `{ "locale": "en", "home": { "heading": "${secret}", "title": "x", "description": "x" } }`,
          "the test SEO texts in en are not of that content",
        ],
      ] as const) {
        const label = `${locale} ${name}`
        const path = join(root, `apps/web/${folder}/${locale}.json`)
        const before = readFileSync(path)
        const spoil = () => {
          if (text === undefined) rmSync(path)
          else writeFileSync(path, text)
        }
        const summary = join(root, ".git/summary.md")
        writeFileSync(summary, "")
        const verified = runVerify(
          root,
          fake,
          { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary },
          spoil
        )
        const planned = start(["scripts/suite-run.mts", "plan"])
        const measured = measureStatic()
        writeFileSync(path, before)

        // Only whether each output has it, so that a failure here does not write it either.
        const outputs: Record<string, string> = {
          stdout: verified.stdout,
          stderr: verified.stderr,
          summary: readFileSync(summary, "utf8"),
        }
        const has = (part: string) =>
          Object.keys(outputs).filter((key) => outputs[key]?.includes(part))
        assert.equal(verified.status, 1, label)
        const problem = `the measurements cannot be verified: ${said}`
        assert.deepEqual(has(problem), every, label)
        assert.deepEqual(has(`::error::${problem}`), ["stderr"], label)
        assert.deepEqual(has("the job static ended as failure"), every, label)
        // The jobs and their files do not depend on any text of the site.
        assert.equal(planned.status, 0, label)
        assert.ok(planned.stdout === good.stdout && planned.stderr === "", label)
        assert.deepEqual(
          [measured.status, measured.stdout, measured.breached],
          [1, "", false],
          label
        )
        assert.ok(measured.stderr === `measurement of the static pages: ${said}\n`, label)
        assert.equal(existsSync(join(root, out)), false, label)
        for (const part of [
          secret.slice(0, 8),
          `${locale}.json`,
          "i18n",
          "JSON",
          "ENOENT",
          "    at ",
        ]) {
          assert.deepEqual(has(part), [], `${label} repeats a part of it`)
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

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
        GITHUB_SHA: git(root, "rev-parse", "HEAD").trim(),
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
  it("verifies the pinned adoption base against the fixed r5 transition reference with API simulation", () => {
    const { root, base, feature } = copyRepositoryAtAdoptionBase()
    const fake = fakeGh(root)
    try {
      const reports = generateReports(root)
      const report = reports[0]
      assert.ok(report)
      const newDeployFiles = new Map<string, { groups: string[]; title: string }[]>([
        [
          "infra/deploy/test/integration/cli-proven.integration.test.mts",
          [
            {
              groups: ["operator CLI: what is down or unproven at the end is never exit 0"],
              title: "synthetic unproven",
            },
            {
              groups: ["operator CLI: two at the same time"],
              title: "synthetic concurrent",
            },
          ],
        ],
        [
          "infra/deploy/test/integration/cli-outlives.integration.test.mts",
          [
            {
              groups: ["operator CLI: a client that outlives its operation"],
              title: "synthetic outlives",
            },
          ],
        ],
      ])
      for (const unit of report.units) {
        for (const file of unit.files) {
          const outcomes = newDeployFiles.get(file.file)
          if (!outcomes) continue
          const base = file.outcomes[0]
          assert.ok(base)
          file.outcomes = outcomes.map(({ groups, title }) => ({
            ...base,
            groups,
            title,
          }))
        }
      }
      writeJobReport(root, report)
      const referenceReport = structuredClone(report)
      for (const unit of referenceReport.units) {
        for (const file of unit.files) {
          if (ADOPTION_GUARD_FILES.has(file.file)) {
            const base = file.outcomes[0]
            assert.ok(base)
            file.outcomes = [
              {
                ...base,
                groups: [],
                title: `old guard ${file.file}`,
              },
            ]
            continue
          }
          if (file.file.endsWith("/cli-proven.integration.test.mts")) {
            file.file = "infra/deploy/test/integration/cli.integration.test.mts"
          } else if (file.file.endsWith("/cli-outlives.integration.test.mts")) {
            file.file = "infra/deploy/test/integration/cli-crash.integration.test.mts"
          }
        }
      }
      const reference = compileInventory([referenceReport], {
        repository: REPO,
        commit: ADOPTION_REFERENCE.headSha,
        tree: ADOPTION_REFERENCE.tree,
      })
      const env = {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_HEAD_SHA: feature,
        GITHUB_REPOSITORY: REPO,
        GITHUB_SHA: git(root, "rev-parse", "HEAD").trim(),
      }
      const exceptionsFile = join(root, "scripts/suite-exceptions.json")
      const originalExceptions = readFileSync(exceptionsFile, "utf8")

      // Positive: matching projection and additions pass; no fixed counts are used.
      const findFile = (source: JobReport, target: string) =>
        source.units.flatMap((unit) => unit.files).find((file) => file.file === target)
      const deployFile = findFile(
        report,
        "infra/deploy/test/integration/environment.integration.test.mts"
      )
      assert.ok(deployFile)
      const deployBase = deployFile.outcomes[0]
      assert.ok(deployBase)
      const addition = structuredClone(report)
      const additionFile = findFile(addition, deployFile.file)
      assert.ok(additionFile)
      additionFile.outcomes.push({ ...deployBase, title: "added transition case" })
      writeJobReport(root, addition)
      installAdoptionArtifact(fake, reference)
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const passed = runVerify(root, fake, env)
      assert.equal(passed.status, 0, passed.combined)
      assert.match(passed.combined, /Adoption transition reference/)
      assert.ok(passed.combined.includes(`not an inventory of ${base}`))
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), true)

      // The same exact adoption base is valid on a push when github.event.before is that base.
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const pushEnv = {
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_BEFORE: base,
        GITHUB_SHA: git(root, "rev-parse", "HEAD").trim(),
        GITHUB_REPOSITORY: REPO,
      }
      const pushed = runVerify(root, fake, pushEnv)
      assert.equal(pushed.status, 0, pushed.combined)
      assert.match(pushed.combined, /Adoption transition reference/)
      assert.ok(pushed.combined.includes(`not an inventory of ${base}`))
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), true)

      // Without the whole identity of the fixed run, neither event publishes an inventory.
      const runFile = join(fake.dir, "run.json")
      const referenceRun = JSON.parse(readFileSync(runFile, "utf8")) as Record<string, unknown>
      for (const field of ["run_attempt", "check_suite_id", "head_branch"]) {
        writeFileSync(runFile, JSON.stringify({ ...referenceRun, [field]: undefined }))
        for (const event of [env, pushEnv]) {
          rmSync(join(root, "test-inventory"), { recursive: true, force: true })
          const refused = runVerify(root, fake, event)
          assert.equal(refused.status, 1, refused.combined)
          assert.match(refused.combined, /has incomplete or contradictory metadata/, field)
          assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
        }
      }
      writeFileSync(runFile, JSON.stringify({ ...referenceRun, head_branch: "other" }))
      for (const event of [env, pushEnv]) {
        rmSync(join(root, "test-inventory"), { recursive: true, force: true })
        const refused = runVerify(root, fake, event)
        assert.equal(refused.status, 1, refused.combined)
        assert.match(refused.combined, /artifact head branch .* is missing or differs from its run/)
        assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      }
      writeFileSync(runFile, JSON.stringify(referenceRun))

      // Removal of one release case is refused even with a matching declaration.
      const removedReport = structuredClone(report)
      let releaseFile
      let releaseUnit
      for (const unit of removedReport.units) {
        const found = unit.files.find(({ file }) => file === "apps/web/e2e/release-t33.spec.ts")
        if (found) {
          releaseFile = found
          releaseUnit = unit
          break
        }
      }
      assert.ok(releaseFile)
      assert.ok(releaseUnit)
      const removedIndex = releaseFile.outcomes.findIndex(
        (outcome) => outcome.context.mode === "production"
      )
      assert.ok(removedIndex >= 0)
      const [removed] = releaseFile.outcomes.splice(removedIndex, 1)
      assert.ok(removed)
      const evidence = releaseUnit.evidence?.playwright?.documents
      assert.ok(evidence)
      const productionEvidence = evidence.find(({ mode }) => mode === "production")
      assert.ok(productionEvidence)
      const occurrences = (productionEvidence.evidence as { occurrences: unknown[] }).occurrences
      const occurrenceIndex = occurrences.findIndex(
        (occurrence) =>
          typeof occurrence === "object" &&
          occurrence !== null &&
          (occurrence as { file?: string }).file === removed.file &&
          (occurrence as { title?: string }).title === removed.title
      )
      assert.ok(occurrenceIndex >= 0)
      occurrences.splice(occurrenceIndex, 1)
      writeJobReport(root, removedReport)
      const exceptions = JSON.parse(originalExceptions) as {
        skips: unknown[]
        removals: unknown[]
        support: unknown[]
      }
      exceptions.removals.push({
        file: removed.file,
        groups: [...removed.groups],
        title: removed.title,
        reason: "attempted removal on adoption",
        context: removed.context,
      })
      writeFileSync(exceptionsFile, JSON.stringify(exceptions))
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const removedResult = runVerify(root, fake, env)
      assert.equal(removedResult.status, 1, removedResult.combined)
      assert.match(removedResult.combined, /No removal is authorized on the adoption base/)
      assert.match(removedResult.combined, /release-t33\.spec\.ts/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      writeFileSync(exceptionsFile, originalExceptions)

      // A new skip on a new guard file still fails, despite guard maintenance exclusion.
      const skippedReport = structuredClone(report)
      const guardFile = findFile(skippedReport, "scripts/suite-report.test.mts")
      assert.ok(guardFile)
      const guardBase = guardFile.outcomes[0]
      assert.ok(guardBase)
      guardFile.outcomes.push({ ...guardBase, title: "new guard skip", status: "skipped" })
      writeJobReport(root, skippedReport)
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const skippedResult = runVerify(root, fake, env)
      assert.equal(skippedResult.status, 1, skippedResult.combined)
      assert.match(skippedResult.combined, /new guard skip/)
      assert.match(
        skippedResult.combined,
        /without being skipped at the base|without a declared reason/
      )
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)

      // Missing and invalid references fail before publishing anything.
      writeJobReport(root, report)
      writeFileSync(join(fake.dir, "artifacts.jsonl"), "")
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const missing = runVerify(root, fake, env)
      assert.equal(missing.status, 1, missing.combined)
      assert.match(missing.combined, /missing adoption transition reference artifact/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)

      installAdoptionArtifact(fake, {
        ...reference,
        tree: "f".repeat(40),
      })
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const invalid = runVerify(root, fake, env)
      assert.equal(invalid.status, 1, invalid.combined)
      assert.match(invalid.combined, /Invalid adoption transition reference inventory/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)

      // The local HOME cache is never a fallback: valid metadata plus a failing API download rejects
      // even when the exact formerly cached ZIP exists.
      installAdoptionArtifact(fake, reference)
      const cachedHome = mkdtempSync(join(tmpdir(), "suite-adoption-home-"))
      try {
        const cacheDir = join(cachedHome, ".cache", "gh", `portfolio-${ADOPTION_REFERENCE.runId}`)
        mkdirSync(cacheDir, { recursive: true })
        const fakeZip = join(fake.dir, `artifact-${ADOPTION_REFERENCE.artifactId}.zip`)
        copyFileSync(fakeZip, join(cacheDir, `${ADOPTION_REFERENCE.artifactId}.zip`))
        rmSync(fakeZip)
        rmSync(join(root, "test-inventory"), { recursive: true, force: true })
        const unavailable = runVerify(root, fake, { ...env, HOME: cachedHome })
        assert.equal(unavailable.status, 1, unavailable.combined)
        assert.match(unavailable.combined, /Invalid adoption transition reference inventory/)
        assert.match(unavailable.combined, /could not download artifact/)
        assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      } finally {
        rmSync(cachedHome, { recursive: true, force: true })
      }

      // Invalid ZIP and malformed JSON fail from the API download path as well.
      installAdoptionArtifact(fake, reference)
      writeFileSync(join(fake.dir, `artifact-${ADOPTION_REFERENCE.artifactId}.zip`), "not a zip")
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const corrupt = runVerify(root, fake, env)
      assert.equal(corrupt.status, 1, corrupt.combined)
      assert.match(corrupt.combined, /Invalid adoption transition reference inventory/)
      assert.match(corrupt.combined, /not a ZIP archive/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)

      // Sound JSON with the right size is not enough when the archive says that it was another one.
      installAdoptionArtifact(fake, reference)
      const archive = join(fake.dir, `artifact-${ADOPTION_REFERENCE.artifactId}.zip`)
      const altered = readFileSync(archive)
      const checksum = altered.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16
      altered.writeUInt8(altered.readUInt8(checksum) ^ 1, checksum)
      writeFileSync(archive, altered)
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const mismatched = runVerify(root, fake, env)
      assert.equal(mismatched.status, 1, mismatched.combined)
      assert.match(mismatched.combined, /ZIP entry checksum mismatch/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)

      installAdoptionArtifact(fake, reference, "{")
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const malformed = runVerify(root, fake, env)
      assert.equal(malformed.status, 1, malformed.combined)
      assert.match(malformed.combined, /Invalid adoption transition reference inventory/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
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
      const parts = Array.from({ length: RUNBOOK_PARTS }, (_, at) => `${at + 1}/${RUNBOOK_PARTS}`)
      assert.deepEqual(
        runbookUnits.map(({ part }) => part),
        parts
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
        parts.map((part, at) => [part, "passed", at === 0 ? "passed" : "skipped"])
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
      const detail = join(fake.dir, "run-900.json")
      writeFileSync(detail, JSON.stringify(mainPushRun(current, { conclusion: "failure" })))
      const contradicted = runVerify(root, fake, {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: current,
        RECOVERY_SHA: current,
      })
      assert.equal(contradicted.status, 1, contradicted.combined)
      assert.match(contradicted.combined, /run 900 contradicts its own listing/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      // An older green event of the same commit does not make up for the latest one.
      writePushRuns(fake, [
        mainPushRun(current),
        mainPushRun(current, { id: 950, conclusion: "failure" }),
      ])
      const superseded = runVerify(root, fake, {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: current,
        RECOVERY_SHA: current,
      })
      assert.equal(superseded.status, 1, superseded.combined)
      assert.match(superseded.combined, /requires an independent completed successful/)
      assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      writePushRuns(fake, [mainPushRun(current)])
      const dispatched = {
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: current,
        RECOVERY_SHA: current,
      }
      const unconfirmed = (pattern: RegExp): void => {
        const refused = runVerify(root, fake, dispatched)
        assert.equal(refused.status, 1, refused.combined)
        assert.match(refused.combined, pattern)
        assert.equal(existsSync(join(root, "test-inventory/inventory.json")), false)
      }
      // The remote main has to be still at the confirmed commit right before publishing.
      unconfirmed(/not confirmed before publishing: .*git\/ref\/heads\/main failed/)
      const tipFile = join(fake.dir, "main-ref.json")
      for (const answer of [
        { ref: "refs/heads/main", object: { type: "commit", sha: base } },
        { ref: "refs/heads/main", object: { type: "commit" } },
        { ref: "refs/heads/main", object: { sha: current } },
        { object: { type: "commit", sha: current } },
        { message: "Not Found", status: "404" },
      ]) {
        writeFileSync(tipFile, JSON.stringify(answer))
        unconfirmed(/not confirmed before publishing: main is not at /)
      }
      // main moves on, or its push runs again, after the first proof.
      mainAt(fake, current)
      changingAfter(
        fake,
        "/actions/runs/900",
        { "main-ref.json": { ref: "refs/heads/main", object: { type: "commit", sha: base } } },
        () => unconfirmed(/not confirmed before publishing: main is not at /)
      )
      const pushRuns = (...runs: Record<string, unknown>[]) => ({
        total_count: runs.length,
        workflow_runs: runs,
      })
      const released = mainPushRun(current)
      const states = [
        { status: "in_progress", conclusion: null },
        { conclusion: "failure" },
        { conclusion: "cancelled" },
        { conclusion: "success" },
      ].flatMap((state) => {
        const again = mainPushRun(current, { run_attempt: 2, ...state })
        const another = mainPushRun(current, { id: 950, ...state })
        return [
          { "push-runs.json": pushRuns(released, another), "run-950.json": another },
          { "run-900.json": again },
          { "push-runs.json": pushRuns(again), "run-900.json": again },
        ]
      })
      for (const files of [...states, { "push-runs.json": "" }]) {
        changingAfter(fake, "/actions/runs/900", files, () =>
          unconfirmed(/not confirmed before publishing: the push run 900 that released/)
        )
      }
      const recovered = runVerify(root, fake, dispatched)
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

describe("CLI verify of the exact revert of a failed squash", () => {
  const started = (attempt: number): string => `2026-01-01T0${attempt}:00:00Z`

  const failedAttempts = (
    fake: { dir: string },
    sha: string,
    conclusions: readonly string[] = ["failure", "failure"]
  ): void => {
    const runOf = (attempt: number) =>
      mainPushRun(sha, {
        id: 901,
        check_suite_id: 902,
        run_attempt: attempt,
        run_started_at: started(attempt),
        conclusion: conclusions[attempt - 1],
      })
    writeFileSync(
      join(fake.dir, `runs-${sha}.json`),
      JSON.stringify({ total_count: 1, workflow_runs: [runOf(conclusions.length)] })
    )
    for (const [index, conclusion] of conclusions.entries()) {
      const attempt = index + 1
      const job = (name: string, step: string) => ({
        run_id: 901,
        run_attempt: attempt,
        head_sha: sha,
        name,
        status: "completed",
        conclusion,
        started_at: started(attempt),
        completed_at: started(attempt),
        steps: [
          {
            name: step,
            number: 1,
            status: "completed",
            conclusion,
            started_at: started(attempt),
            completed_at: started(attempt),
          },
        ],
      })
      writeFileSync(join(fake.dir, `attempt-901-${attempt}.json`), JSON.stringify(runOf(attempt)))
      writeFileSync(
        join(fake.dir, `attempt-901-${attempt}-jobs.json`),
        JSON.stringify({
          total_count: 2,
          jobs: [job("fast", "Run the job"), job("ci", "Run the gate")],
        })
      )
    }
  }

  // What GitHub records of the squash of pull request 1: its push, its signature and its origin.
  const squashOf = (fake: { dir: string }, sha: string, parent: string, tree: string): void => {
    const proposed = "9".repeat(40)
    const repository = { id: REPO_ID, full_name: REPO }
    const documents: Record<string, unknown> = {
      "check-suites-902": {
        id: 902,
        head_branch: "main",
        head_sha: sha,
        before: parent,
        after: sha,
        status: "completed",
        conclusion: "failure",
        app: { slug: "github-actions" },
        repository,
      },
      [`commits-${sha}`]: {
        sha,
        parents: [{ sha: parent }],
        committer: { login: "web-flow", id: 19864447 },
        commit: { tree: { sha: tree }, verification: { verified: true, reason: "valid" } },
      },
      [`commits-${proposed}`]: { sha: proposed, commit: { tree: { sha: tree } } },
      [`commits-${sha}-pulls`]: [{ number: 1, merge_commit_sha: sha, base: { ref: "main" } }],
      "pulls-1": {
        number: 1,
        merged: true,
        merge_commit_sha: sha,
        head: { sha: proposed },
        base: { ref: "main", repo: repository },
      },
    }
    for (const [name, document] of Object.entries(documents)) {
      writeFileSync(join(fake.dir, `${name}.json`), JSON.stringify(document))
    }
  }

  it("certifies the exact revert in the pull request and the push, then its next successor", () => {
    const root = copyRepository()
    try {
      const published = join(root, "test-inventory/inventory.json")
      writeFileSync(
        join(root, ".git/info/exclude"),
        ["/reports", "/needs.json", "/.suite-reports.mjs", "/fake-bin", "/fake-gh"].join("\n")
      )
      const treeOf = (sha: string) => git(root, "rev-parse", `${sha}^{tree}`).trim()
      const certified = commit(root, "certified")
      const inventory = compileInventory(generateReports(root), {
        repository: REPO,
        commit: certified,
        tree: treeOf(certified),
      })
      const fake = fakeGh(root)
      installArtifact(fake, { artifactId: 50, runId: 60, sha: certified, inventory })
      writePushRuns(fake, [])
      writeFileSync(
        join(fake.dir, `runs-${certified}.json`),
        JSON.stringify({
          total_count: 1,
          workflow_runs: [mainPushRun(certified, { id: 60 })],
        })
      )

      const added = "scripts/failed-addition.test.mts"
      write(root, added, `import { it } from "node:test"\nit("fails on main", () => {})\n`)
      write(root, ".changeset/failed-change.md", `---\n"@portfolio/web": patch\n---\n\nFails.\n`)
      const failed = commit(root, "failed squash")
      failedAttempts(fake, failed)
      squashOf(fake, failed, certified, treeOf(failed))

      // A pull request to another branch, with the failed commit as its head, ended green.
      const failedInventory = compileInventory(generateReports(root), {
        repository: REPO,
        commit: failed,
        tree: treeOf(failed),
      })
      const artifactsFile = join(fake.dir, "artifacts.jsonl")
      const ofParent = readFileSync(artifactsFile, "utf8")
      const parentRun = readFileSync(join(fake.dir, "run.json"), "utf8")
      installArtifact(fake, {
        artifactId: 52,
        runId: 62,
        sha: failed,
        branch: "side",
        inventory: failedInventory,
      })
      writeFileSync(artifactsFile, ofParent + readFileSync(artifactsFile, "utf8"))
      writeFileSync(join(fake.dir, "run.json"), parentRun)
      const sideRun = mainPushRun(failed, { id: 62, event: "pull_request", head_branch: "side" })
      writeFileSync(join(fake.dir, "run-62.json"), JSON.stringify(sideRun))
      const runsFile = join(fake.dir, `runs-${failed}.json`)
      const [redRun] = JSON.parse(readFileSync(runsFile, "utf8")).workflow_runs as [
        Record<string, unknown>,
      ]
      const greenRun = mainPushRun(failed, { id: 901 })
      const failedRuns = (...runs: Record<string, unknown>[]): void =>
        writeFileSync(runsFile, JSON.stringify({ total_count: runs.length, workflow_runs: runs }))
      failedRuns(sideRun, redRun)

      // An ordinary successor cannot inherit that green result on main; only a stacked pull request
      // or a green push of the same commit makes the inventory usable.
      git(root, "checkout", "--quiet", "-b", "ordinary")
      write(root, "docs/ordinary.md", "ordinary\n")
      const ordinary = commit(root, "ordinary successor")
      const ordinaryPush = {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_BEFORE: failed,
        GITHUB_SHA: ordinary,
      }
      git(root, "checkout", "--quiet", "--detach", failed)
      git(root, "merge", "--quiet", "--no-edit", "--no-ff", "ordinary")
      const ordinaryPull = {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REF: "refs/pull/3/merge",
        GITHUB_SHA: git(root, "rev-parse", "HEAD").trim(),
        GITHUB_BASE_REF: "main",
        GITHUB_BASE_SHA: failed,
        GITHUB_HEAD_SHA: ordinary,
      }
      const ordinaryResult = (
        event: Record<string, string> & { GITHUB_SHA: string },
        accepted: boolean,
        pattern = /pull request inventory lacks an independent completed successful Product CI push/
      ): void => {
        git(root, "checkout", "--quiet", "--detach", event.GITHUB_SHA)
        rmSync(join(root, "test-inventory"), { recursive: true, force: true })
        const result = runVerify(root, fake, event)
        assert.equal(result.status, accepted ? 0 : 1, result.combined)
        assert.equal(existsSync(published), accepted)
        if (!accepted) assert.match(result.combined, pattern)
      }
      ordinaryResult({ ...ordinaryPull, GITHUB_BASE_REF: "next" }, true)
      // The push that authorizes the inventory of the pull request has to be green in its detail too.
      const pushDetail = join(fake.dir, "run-901.json")
      failedRuns(sideRun, greenRun)
      for (const detail of [{ ...greenRun, conclusion: "failure" }, redRun]) {
        writeFileSync(pushDetail, JSON.stringify(detail))
        ordinaryResult(ordinaryPush, false, /run 901 contradicts its own listing/)
        ordinaryResult(ordinaryPull, false, /run 901 contradicts its own listing/)
      }
      writeFileSync(pushDetail, JSON.stringify(greenRun))
      ordinaryResult(ordinaryPush, true)
      ordinaryResult(ordinaryPull, true)
      const green = readFileSync(runsFile, "utf8")
      writeFileSync(runsFile, green.replace('"total_count":2', '"total_count":3'))
      ordinaryResult(ordinaryPush, false, /push-run metadata is incomplete/)
      failedRuns(sideRun, redRun)
      ordinaryResult(ordinaryPush, false)
      ordinaryResult(ordinaryPull, false)
      // One run cannot have failed and passed at once, in either order; two runs can.
      const passed = { ...redRun, conclusion: "success" }
      for (const contradiction of [
        [sideRun, redRun, passed],
        [passed, sideRun, redRun],
      ]) {
        failedRuns(...contradiction)
        ordinaryResult(ordinaryPush, false, /run 901 is listed more than once/)
        ordinaryResult(ordinaryPull, false, /run 901 is listed more than once/)
      }
      // The detail alone cannot turn the run of the pull request into a green push.
      const sideDetail = join(fake.dir, "run-62.json")
      failedRuns(sideRun, redRun)
      writeFileSync(sideDetail, JSON.stringify({ ...sideRun, event: "push", head_branch: "main" }))
      ordinaryResult(ordinaryPush, false, /run 62 contradicts its own listing/)
      ordinaryResult(ordinaryPull, false, /run 62 contradicts its own listing/)
      writeFileSync(sideDetail, JSON.stringify(sideRun))
      // Only the latest push event of the commit releases it, in any order of the list.
      const later = { ...passed, id: 903, run_number: 903 }
      const old = { ...passed, id: 899, run_number: 899 }
      for (const run of [later, old]) {
        writeFileSync(join(fake.dir, `run-${run.id}.json`), JSON.stringify(run))
      }
      failedRuns(sideRun, redRun, later)
      ordinaryResult(ordinaryPush, true)
      for (const pushes of [
        [old, redRun],
        [redRun, old],
        [old, { ...redRun, status: "in_progress", conclusion: null }],
      ]) {
        failedRuns(sideRun, ...pushes)
        ordinaryResult(ordinaryPush, false)
        ordinaryResult(ordinaryPull, false)
      }
      failedRuns(sideRun, old, { ...redRun, run_number: 899 })
      ordinaryResult(ordinaryPush, false, /have the same run number 899/)
      // The push that released the base has to be the same one when the result is published, whoever
      // owns the inventory and whichever answer is already up to date.
      failedRuns(sideRun, greenRun)
      writeFileSync(pushDetail, JSON.stringify(greenRun))
      const runsName = `runs-${failed}.json`
      const listOfRuns = (...runs: Record<string, unknown>[]) => ({
        total_count: runs.length,
        workflow_runs: runs,
      })
      const pendingRerun = { ...greenRun, run_attempt: 2, status: "in_progress", conclusion: null }
      const nextPush = { ...greenRun, id: 903, run_number: 903 }
      const changes: [string, Record<string, unknown>][] = [
        ["rerun", { [runsName]: listOfRuns(pendingRerun), "run-901.json": pendingRerun }],
        ["rerun in the detail", { "run-901.json": pendingRerun }],
        [
          "green rerun",
          {
            [runsName]: listOfRuns({ ...greenRun, run_attempt: 2 }),
            "run-901.json": { ...greenRun, run_attempt: 2 },
          },
        ],
        ["later push", { [runsName]: listOfRuns(greenRun, nextPush), "run-903.json": nextPush }],
        ["no list", { [runsName]: "" }],
        ["no detail", { "run-901.json": "" }],
      ]
      const lost = /not confirmed before publishing: the push run 901 that released/
      const allArtifacts = readFileSync(artifactsFile, "utf8")
      const ofRun = (id: number): string => allArtifacts.replace('"id":62', `"id":${id}`)
      const recoveryRun = mainPushRun(failed, { id: 63, event: "workflow_dispatch" })
      writeFileSync(join(fake.dir, "run-63.json"), JSON.stringify(recoveryRun))
      for (const event of [ordinaryPush, ordinaryPull]) {
        for (const [, files] of changes) {
          changingAfter(fake, "/artifacts/52/zip", files, () => ordinaryResult(event, false, lost))
        }
        for (const owner of [901, 63]) {
          writeFileSync(artifactsFile, ofRun(owner))
          ordinaryResult(event, true)
          changingAfter(fake, "/artifacts/52/zip", changes[0]?.[1] ?? {}, () =>
            ordinaryResult(event, false, lost)
          )
        }
        writeFileSync(artifactsFile, allArtifacts)
        // What only a pull request beside main does decides nothing.
        const besideAgain = { ...sideRun, run_attempt: 2, status: "in_progress", conclusion: null }
        changingAfter(
          fake,
          "/artifacts/52/zip",
          { [runsName]: listOfRuns(besideAgain, greenRun), "run-62.json": besideAgain },
          () => ordinaryResult(event, true)
        )
      }
      // Stacked on another branch, only the inventory of a recovery depends on that push.
      const stackedPull = { ...ordinaryPull, GITHUB_BASE_REF: "next" }
      changingAfter(fake, "/artifacts/52/zip", changes[0]?.[1] ?? {}, () =>
        ordinaryResult(stackedPull, true)
      )
      writeFileSync(artifactsFile, ofRun(63))
      ordinaryResult(stackedPull, true)
      changingAfter(fake, "/artifacts/52/zip", changes[0]?.[1] ?? {}, () =>
        ordinaryResult(stackedPull, false, lost)
      )
      writeFileSync(artifactsFile, allArtifacts)
      failedRuns(sideRun, redRun)
      writeFileSync(pushDetail, JSON.stringify(redRun))
      git(root, "checkout", "--quiet", "main")

      git(root, "checkout", "--quiet", "-b", "revert")
      rmSync(join(root, added))
      rmSync(join(root, ".changeset/failed-change.md"))
      const note = ".changeset/revert-failed-change.md"
      write(
        root,
        note,
        `---\n"@portfolio/web": patch\n---\n\nRestore the certified tree.\n\nThis reverts commit ${failed}.\n`
      )
      const head = commit(root, "revert")
      git(root, "checkout", "--quiet", "main")
      git(root, "merge", "--quiet", "--no-edit", "--no-ff", "revert")
      const reports = generateReports(root)
      const pullRequest = {
        GH_TOKEN: "synthetic",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REF: "refs/pull/2/merge",
        GITHUB_SHA: git(root, "rev-parse", "HEAD").trim(),
        GITHUB_BASE_REF: "main",
        GITHUB_BASE_SHA: failed,
        GITHUB_HEAD_SHA: head,
      }
      const refuse = (pattern: RegExp, env: Record<string, string>): void => {
        rmSync(join(root, "test-inventory"), { recursive: true, force: true })
        const refused = runVerify(root, fake, env)
        assert.notEqual(refused.status, 0, refused.combined)
        assert.match(refused.combined, pattern)
        assert.equal(existsSync(published), false)
      }
      // The event itself has to name the merge, the base and the head that were checked out.
      const refuseMetadata = (
        event: Record<string, string>,
        fields: Record<string, [swapped: string, pattern: RegExp]>
      ): void => {
        for (const [name, [swapped, pattern]] of Object.entries(fields)) {
          const missing = { ...event }
          Reflect.deleteProperty(missing, name)
          refuse(pattern, missing)
          refuse(pattern, { ...event, [name]: swapped })
        }
      }
      refuseMetadata(pullRequest, {
        GITHUB_REF: ["refs/pull/2/head", /only a pull request to main/],
        GITHUB_SHA: [head, /does not name the checked-out commit in GITHUB_SHA/],
        // Stacked on another branch, it follows the ordinary rule and removes the tests of its base.
        GITHUB_BASE_REF: ["next", /only a pull request to main|failed-addition.* no longer runs/],
        GITHUB_BASE_SHA: [certified, /does not name the failed squash .* in GITHUB_BASE_SHA/],
        GITHUB_HEAD_SHA: [failed, /does not name the head of the pull request/],
      })
      // The run of the inventory beside main has to be the listed one in its own metadata too.
      const contradicted = (event: Record<string, string>): void => {
        for (const change of [
          { event: "workflow_dispatch", head_branch: "main" },
          { event: "push", head_branch: "main" },
          { run_attempt: 2 },
          { head_repository: undefined },
        ]) {
          writeFileSync(sideDetail, JSON.stringify({ ...sideRun, ...change }))
          refuse(
            /exact revert exception does not apply: run 62 (?:contradicts|has incomplete)/,
            event
          )
        }
        writeFileSync(sideDetail, JSON.stringify(sideRun))
        // Neither may an artifact name the failed push with another SHA, nor the side run with the
        // branch of another one.
        const listedArtifacts = readFileSync(artifactsFile, "utf8")
        const ofSide = listedArtifacts.trim().split("\n").at(-1) ?? ""
        for (const text of [
          `${listedArtifacts}${ofSide.replace('"id":52', '"id":53').replace('"id":62', '"id":901').replace(failed, ordinary)}\n`,
          listedArtifacts.replace('"head_branch":"side"', '"head_branch":"main"'),
        ]) {
          assert.notEqual(text, listedArtifacts)
          writeFileSync(artifactsFile, text)
          refuse(
            /exact revert exception does not apply: artifact 5[23] of run .* contradicts/,
            event
          )
        }
        writeFileSync(artifactsFile, listedArtifacts)
        // The failed push ran again after its attempts were read.
        for (const change of [
          { status: "in_progress", conclusion: null },
          { conclusion: "success" },
          { conclusion: "failure" },
        ]) {
          writeFileSync(pushDetail, JSON.stringify({ ...redRun, run_attempt: 3, ...change }))
          refuse(/not confirmed before publishing: the runs of .* changed while/, event)
        }
        writeFileSync(pushDetail, JSON.stringify(redRun))
        // The parent stopped being released after its inventory was downloaded.
        const parentPush = mainPushRun(certified, { id: 60 })
        const parentRuns = (...runs: Record<string, unknown>[]) => ({
          total_count: runs.length,
          workflow_runs: runs,
        })
        const again = { ...parentPush, run_attempt: 2, status: "in_progress", conclusion: null }
        for (const files of [
          { [`runs-${certified}.json`]: parentRuns(again), "run.json": again },
          {
            [`runs-${certified}.json`]: parentRuns(parentPush, {
              ...parentPush,
              id: 70,
              run_number: 70,
            }),
          },
        ]) {
          changingAfter(fake, "/artifacts/50/zip", files, () =>
            refuse(/not confirmed before publishing: the push run 60 that released/, event)
          )
        }
      }
      contradicted(pullRequest)
      // The rerun of this pull request after main advanced, or without a proof of where it is.
      refuse(/not confirmed before publishing: .*git\/ref\/heads\/main failed/, pullRequest)
      mainAt(fake, ordinary)
      refuse(/not confirmed before publishing: main is not at /, pullRequest)
      mainAt(fake, failed)
      const proposed = runVerify(root, fake, pullRequest)
      assert.equal(proposed.status, 0, proposed.combined)
      assert.match(proposed.combined, /Exact revert/)
      assert.equal(JSON.parse(readFileSync(published, "utf8")).commit, head)

      // The squash of that pull request is the push: one parent, the failed commit.
      git(root, "reset", "--quiet", "--soft", failed)
      const reverted = commit(root, "revert (#2)")
      const push = {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_BEFORE: failed,
        GITHUB_SHA: reverted,
      }
      refuseMetadata(push, {
        GITHUB_REF: ["refs/heads/next", /only a pull request to main or a push on main/],
        GITHUB_SHA: [failed, /checked-out commit in GITHUB_SHA|differs from the pushed SHA/],
        GITHUB_EVENT_BEFORE: [head, /github\.event\.before|is not a single squash on top/],
      })

      contradicted(push)
      // The push is already on main, which is no longer at the failed squash.
      mainAt(fake, reverted)

      // The comparison is symmetric: neither an added nor a missing case is accepted.
      const [report] = reports
      assert.ok(report)
      const changed = (change: (outcomes: { title: string }[]) => void): void => {
        const copy = structuredClone(report)
        const file = copy.units
          .find(({ project }) => project === "tooling")
          ?.files.find((item) => item.file === "scripts/suite-cli.test.mts")
        assert.ok(file)
        change(file.outcomes)
        writeJobReport(root, copy)
      }
      changed((outcomes) => outcomes.push({ ...outcomes[0], title: "extra case" }))
      refuse(/extra case.*is not in the certified inventory/, push)
      changed((outcomes) => outcomes.push({ ...outcomes[0], title: outcomes[0]?.title ?? "" }))
      refuse(/ran 2 time\(s\) instead of the certified 1/, push)
      changed((outcomes) => {
        for (const outcome of outcomes) outcome.title = "renamed case"
      })
      refuse(/certified case .* is missing/, push)
      writeJobReport(root, report)

      // Every job still has to succeed, and one failed attempt is not a persistent failure.
      const needs = readFileSync(join(root, "needs.json"), "utf8")
      write(root, "needs.json", JSON.stringify({ ...JSON.parse(needs), db: { result: "failure" } }))
      refuse(/the job db ended as failure/, push)
      write(root, "needs.json", needs)
      failedAttempts(fake, failed, ["failure"])
      refuse(/exact revert exception does not apply: .*at least two attempts/, push)
      failedAttempts(fake, failed)
      failedRuns(sideRun, redRun)
      rmSync(join(fake.dir, "check-suites-902.json"))
      refuse(
        /exact revert exception does not apply: public read of .*check-suites\/902 failed/,
        push
      )
      squashOf(fake, failed, certified, treeOf(failed))

      // Incomplete metadata of either commit proves nothing.
      const altered = (file: string, change: (text: string) => string, pattern: RegExp): void => {
        const path = join(fake.dir, file)
        const original = readFileSync(path, "utf8")
        assert.notEqual(change(original), original)
        writeFileSync(path, change(original))
        refuse(pattern, push)
        writeFileSync(path, original)
      }
      const withoutId = (text: string): string => text.replaceAll(`"id":${REPO_ID},`, "")
      altered(
        `runs-${certified}.json`,
        withoutId,
        /run 60 has incomplete or contradictory metadata/
      )
      altered("run.json", withoutId, /run 60 has incomplete or contradictory metadata/)
      altered(
        "artifacts.jsonl",
        (text) => text.replace('"expired":false,', ""),
        /incomplete metadata/
      )
      altered(
        "artifacts.jsonl",
        (text) => text.replace(`,"repository_id":${REPO_ID}`, ""),
        /incomplete metadata/
      )
      altered(
        "attempt-901-2-jobs.json",
        (text) =>
          text.replaceAll('"number":1,"status":"completed"', '"number":1,"status":"queued"'),
        /has invalid steps/
      )

      // An empty subtree is invisible in the files, but it is not the certified tree.
      const entries = git(root, "ls-tree", "HEAD")
      const mktree = (input: string): string => {
        const made = spawnSync("git", ["mktree"], {
          cwd: root,
          env: cleanGitEnvironment(),
          encoding: "utf8",
          input,
        })
        assert.equal(made.status, 0, made.stderr)
        return made.stdout.trim()
      }
      const extra = mktree(`${entries}040000 tree ${mktree("")}\textra\n`)
      const identity = ["-c", "user.name=test", "-c", "user.email=test@example.test"]
      const padded = git(root, ...identity, "commit-tree", extra, "-p", failed, "-m", "x").trim()
      git(root, "update-ref", "HEAD", padded)
      refuse(/2 path\(s\) differ: .*extra/, { ...push, GITHUB_SHA: padded })
      git(root, "update-ref", "HEAD", reverted)

      // The recovery dispatch gains nothing from the revert.
      const dispatch = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main" }
      refuse(/manual recovery request is invalid/, {
        ...dispatch,
        GITHUB_SHA: reverted,
        RECOVERY_SHA: reverted,
      })

      const pushed = runVerify(root, fake, push)
      assert.equal(pushed.status, 0, pushed.combined)
      const next = JSON.parse(readFileSync(published, "utf8"))
      assert.equal(next.commit, reverted)
      assert.equal(next.tree, treeOf(reverted))
      assert.deepEqual(next.outcomes, inventory.outcomes)

      // The revert is an ordinary certified base for the next change.
      installArtifact(fake, { artifactId: 51, runId: 61, sha: reverted, inventory: next })
      write(root, added, `import { it } from "node:test"\nit("works now", () => {})\n`)
      const successor = commit(root, "successor")
      generateReports(root)
      rmSync(join(root, "test-inventory"), { recursive: true, force: true })
      const followed = runVerify(root, fake, {
        ...push,
        GITHUB_EVENT_BEFORE: reverted,
        GITHUB_SHA: successor,
      })
      assert.equal(followed.status, 0, followed.combined)
      assert.doesNotMatch(followed.combined, /Exact revert/)
      assert.equal(JSON.parse(readFileSync(published, "utf8")).commit, successor)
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
      // Built from parts: a path named by this file would select the guard suites in the copy.
      write(root, ["docs", "pre-push-probe.md"].join("/"), "docs\n")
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
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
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
      assert.match(clean.stdout, /No test to run here/)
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

  it("runs the tests that name either side of a rename, in test:changed and in the pre-push", () => {
    const root = copyRepository()
    const bin = mkdtempSync(join(tmpdir(), "suite-cli-bin-"))
    try {
      // Built from parts, so that this file does not name them and is not selected in the copy.
      const pathOf = (side: string): string => `scripts/rename-probe-${side}.mts`
      const testOf = (side: string): string => `scripts/names-${side}.test.mts`
      const sides = ["origin", "destination"]
      write(root, pathOf("origin"), "export const value = 1\n")
      for (const side of sides) {
        write(
          root,
          testOf(side),
          `import { it } from "node:test"\nconst named = "${pathOf(side)}"\nit("names the ${side}", () => { void named })\n`
        )
      }
      // Only a measured file fits the budget of the pre-push.
      const durationsFile = join(root, "scripts/suite-durations.json")
      const durations = JSON.parse(readFileSync(durationsFile, "utf8")) as Record<string, number>
      for (const side of sides) durations[testOf(side)] = 0.1
      writeFileSync(durationsFile, JSON.stringify(durations))
      git(root, "config", "diff.renames", "true")
      const base = commit(root, "base")
      git(root, "checkout", "--quiet", "-b", "rename")
      git(root, "mv", pathOf("origin"), pathOf("destination"))

      const pnpm = join(bin, "pnpm")
      writeFileSync(pnpm, "#!/bin/sh\nexit 0\n")
      chmodSync(pnpm, 0o755)
      const env: NodeJS.ProcessEnv = {
        ...cleanGitEnvironment(),
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      }
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      const run = (args: string[], input = ""): string => {
        const result = spawnSync(process.execPath, ["scripts/suite-run.mts", ...args], {
          cwd: root,
          env,
          encoding: "utf8",
          input,
        })
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
        return result.stdout
      }
      const runsBoth = (args: string[]): void => {
        const stdout = run(args)
        assert.match(stdout, /tooling local: 2 files/)
        for (const side of sides) assert.match(stdout, new RegExp(`names the ${side}`))
      }
      runsBoth(["changed", "--base", "main"])
      const renamed = commit(root, "rename")
      runsBoth(["changed", "--base", "main"])

      // The pre-push finds both and leaves them to the CI, without a command to run them here.
      const pushed = run(["push"], `refs/heads/rename ${renamed} refs/heads/rename ${base}\n`)
      for (const side of sides) {
        assert.ok(pushed.includes(`${testOf(side)} (not reviewed for the pre-push`), pushed)
      }
      assert.match(pushed, /No test to run here/)
      assert.doesNotMatch(pushed, /pnpm test/)
    } finally {
      rmSync(bin, { recursive: true, force: true })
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
        ...Array.from({ length: RUNBOOK_PARTS }, (_, at) => [
          "job",
          `runbook ${at + 1}/${RUNBOOK_PARTS}`,
        ]),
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
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("CLI directed files without a test", () => {
  it("fails a Node file that runs no case, alone or beside others, and keeps path titles, skips and diagnostics", () => {
    const root = copyRepository()
    try {
      const probe = (name: string, body: string): string => {
        const file = `scripts/${name}-probe.test.mts`
        write(root, file, `import { describe, it } from "node:test"\n${body}\n`)
        return file
      }
      const empty = probe("empty", `if (process.argv.length === 0) it("never", describe)`)
      const group = probe("group", `describe("only a group", () => { void it })`)
      const titled = probe("titled", `void describe\nit(import.meta.filename, () => {})`)
      const skipped = probe("skipped", `void describe\nit.skip("skipped case", () => {})`)
      const failing = probe(
        "failing",
        `void describe\nit("fails", () => { throw new Error("probe failure") })`
      )
      const env: NodeJS.ProcessEnv = cleanGitEnvironment()
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      const run = (...files: string[]) => {
        const result = spawnSync(process.execPath, ["scripts/suite-run.mts", "run", ...files], {
          cwd: root,
          env,
          encoding: "utf8",
        })
        const repeat = result.stderr.split("Repeat only what failed:\n")[1] ?? ""
        return { ...result, repeat: repeat.trim().split("\n").filter(Boolean) }
      }
      const silent = (file: string): string => `${file} ran no test: pnpm test ${file}`

      for (const file of [empty, group]) {
        const alone = run(file)
        assert.equal(alone.status, 1, `${alone.stdout}\n${alone.stderr}`)
        assert.deepEqual(alone.repeat, [silent(file)])
      }
      // The neighbour runs and is not blamed, although its title is a path like the empty marker.
      const beside = run(empty, titled)
      assert.equal(beside.status, 1, `${beside.stdout}\n${beside.stderr}`)
      assert.match(beside.stdout, /titled-probe\.test\.mts/)
      assert.deepEqual(beside.repeat, [silent(empty)])
      const mixed = run(empty, failing)
      assert.equal(mixed.status, 1, `${mixed.stdout}\n${mixed.stderr}`)
      assert.match(mixed.stdout, /probe failure/)
      assert.deepEqual(mixed.repeat, [`${failing}: pnpm test ${failing}`, silent(empty)])

      const accepted = run(titled, skipped)
      assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`)
      assert.deepEqual(accepted.repeat, [])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("CLI pinned image interruption", () => {
  it("forwards SIGTERM to a blocking docker inspect, waits for it and never starts the pull", async () => {
    const root = copyRepository()
    const bin = join(root, "fake-bin")
    const started = join(root, "inspect-started.json")
    const terminated = join(root, "inspect-terminated")
    const closed = join(root, "inspect-closed")
    const pulled = join(root, "pull-started")
    try {
      mkdirSync(bin, { recursive: true })
      const fake = join(bin, "docker")
      write(
        root,
        "fake-bin/docker",
        `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
if (args.includes("pull")) {
  fs.writeFileSync(process.env.FAKE_PULL_MARKER, args.join(" "))
  process.exit(0)
}
if (args.includes("inspect")) {
  process.on("SIGTERM", () => {
    fs.writeFileSync(process.env.FAKE_TERMINATED_MARKER, "terminated")
    setTimeout(() => {
      fs.writeFileSync(process.env.FAKE_CLOSED_MARKER, "closed")
      process.exit(143)
    }, 100)
  })
  fs.writeFileSync(process.env.FAKE_STARTED_MARKER, JSON.stringify({
    args,
    host: process.env.DOCKER_HOST ?? null,
    context: process.env.DOCKER_CONTEXT ?? null,
  }))
  setInterval(() => {}, 1000)
} else {
  fs.writeFileSync(process.env.FAKE_PULL_MARKER, "unexpected " + args.join(" "))
  process.exit(2)
}
`
      )
      chmodSync(fake, 0o755)
      const env: NodeJS.ProcessEnv = {
        ...cleanGitEnvironment(),
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        ASTRO_TELEMETRY_DISABLED: "1",
        PORTFOLIO_DOCKER_CONTEXT: "explicit-context",
        DOCKER_HOST: "tcp://secret.invalid:2375",
        DOCKER_CONTEXT: "secret-inherited-context",
        FAKE_STARTED_MARKER: started,
        FAKE_TERMINATED_MARKER: terminated,
        FAKE_CLOSED_MARKER: closed,
        FAKE_PULL_MARKER: pulled,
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
        "NODE_TEST_CONTEXT",
      ]) {
        Reflect.deleteProperty(env, name)
      }
      const runner = spawn(
        process.execPath,
        ["scripts/suite-run.mts", "run", "infra/docker/test/integration/dockerignore.test.mts"],
        { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] }
      )
      let stdout = ""
      let stderr = ""
      runner.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
      runner.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const runnerClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => runner.once("close", (code, signal) => resolveExit({ code, signal }))
      )
      let finished = false
      try {
        const deadline = Date.now() + 10_000
        while (!existsSync(started)) {
          if (Date.now() > deadline) throw new Error(`inspect did not start: ${stdout}\n${stderr}`)
          await new Promise((resolveWait) => setTimeout(resolveWait, 20))
        }
        assert.ok(runner.pid)
        process.kill(runner.pid, "SIGTERM")
        let waitTimer: ReturnType<typeof setTimeout> | undefined
        try {
          const result = await Promise.race([
            runnerClosed,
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
          assert.equal(existsSync(terminated), true)
          assert.equal(existsSync(closed), true)
          assert.equal(existsSync(pulled), false)
          assert.match(stderr, /interrupted by SIGTERM/)
          const call = JSON.parse(readFileSync(started, "utf8")) as {
            args: string[]
            host: null
            context: null
          }
          assert.deepEqual(call.args.slice(0, 2), ["--context", "explicit-context"])
          assert.ok(call.args.includes("inspect"))
          assert.equal(call.host, null)
          assert.equal(call.context, null)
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
              runnerClosed,
              new Promise<void>((resolveWait) => {
                killTimer = setTimeout(resolveWait, 2_000)
              }),
            ])
          } finally {
            if (killTimer) clearTimeout(killTimer)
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

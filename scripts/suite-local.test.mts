import assert from "node:assert/strict"
import childProcess, { spawn, type SpawnOptions, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"
import { isDeepStrictEqual } from "node:util"

import {
  affectedTests,
  changedFiles,
  changedFilesForPush,
  parsePushRefs,
  verifyPushCheckout,
} from "./suite-changes.mts"
import { Repository } from "./suite-files.mts"
import { settleAllOrThrow } from "../infra/docker/test/helpers/containers.mts"
import {
  divide,
  planJobs,
  type Project,
  readDurations,
  readSources,
  ROOT,
  runbookProject,
  RUNBOOK_FILE,
  RUNBOOK_PARTS,
} from "./suite-projects.mts"
import { CI_ONLY_TESTS, PUSH_FILES, quickSelection, reportUnits } from "./suite-push.mts"
import { makeContext, planProblems, type UnitReport, unitProblems } from "./suite-report.mts"
import { assertRunbookSweepAllowed, childEnv, pullPinned, selectUnits } from "./suite-run.mts"

const cleanGitEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
}

const git = (root: string, ...args: string[]): string => {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: root,
    env: cleanGitEnvironment(),
    encoding: "utf8",
  })
  assert.equal(status, 0, stderr)
  return stdout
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

const inGitRepo = (work: (root: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "suite-local-"))
  const saved = { ...process.env }
  for (const key of Object.keys(saved))
    if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
  try {
    git(root, "init", "--quiet", "--initial-branch=main")
    work(root)
  } finally {
    Object.assign(process.env, saved)
    rmSync(root, { recursive: true, force: true })
  }
}

describe("local selection", () => {
  const project = (changes: Partial<Project>): Project => ({
    name: "p",
    runner: "node",
    summary: "",
    include: ["p/*.test.mts"],
    division: { kind: "shards", total: 1 },
    needs: {},
    timeout: 5,
    ...changes,
  })
  const projects = [
    project({
      name: "db",
      runner: "vitest",
      include: ["db/*.test.ts"],
      needs: { postgres: true, docker: true },
    }),
    project({
      name: "e2e",
      runner: "playwright",
      include: ["e2e/*.spec.ts"],
      needs: { docker: true, browsers: true },
    }),
    project({ name: "functional", runner: "vitest", include: ["apps/*.test.ts"] }),
  ]
  const files = new Map<string, string[]>([
    ["db", ["db/a.test.ts", "db/b.test.ts"]],
    ["e2e", ["e2e/x.spec.ts", "e2e/y.spec.ts"]],
    ["functional", ["apps/f.test.ts"]],
  ])

  it("pnpm test:db <file> filters the project instead of opening all of it", () => {
    const units = selectUnits(["db", "db/a.test.ts"], undefined, {}, projects, files)
    assert.deepEqual(
      units.map(({ files: own }) => own),
      [["db/a.test.ts"]]
    )
    assert.deepEqual(
      selectUnits(["db"], undefined, {}, projects, files).map(({ files: own }) => own),
      [["db/a.test.ts", "db/b.test.ts"]]
    )
    assert.throws(
      () => selectUnits(["db", "missing.test.ts"], undefined, {}, projects, files),
      /no file of db matches/
    )
    assert.throws(() => selectUnits(["db", "test.ts"], undefined, {}, projects, files), /ambiguous/)
  })

  it("never broadens a partial E2E selection and keeps whole E2E explicit", () => {
    assert.throws(
      () => selectUnits(["e2e", "e2e/x.spec.ts"], undefined, {}, projects, files),
      /Playwright e2e runs the whole release suite/
    )
    assert.throws(
      () => selectUnits(["e2e/x.spec.ts"], undefined, {}, projects, files),
      /Playwright e2e runs the whole release suite/
    )
    assert.deepEqual(
      selectUnits(["e2e"], undefined, {}, projects, files).map(({ files: own }) => own),
      [["e2e/x.spec.ts", "e2e/y.spec.ts"]]
    )
    assert.deepEqual(
      selectUnits([], undefined, {}, projects, files).map(({ project }) => project),
      ["functional"]
    )
  })

  it("rejects ambiguous file selectors unless they are a directory path", () => {
    assert.throws(() => selectUnits(["test.ts"], undefined, {}, projects, files), /ambiguous/)
    // The repository directory path selects every file under it.
    const dir = "apps/web/src"
    const withDir = new Map<string, string[]>([
      ["functional", [`${dir}/a.test.ts`, `${dir}/b.test.ts`]],
    ])
    const only = [project({ name: "functional", runner: "vitest", include: [`${dir}/*.test.ts`] })]
    assert.deepEqual(
      selectUnits([dir], undefined, {}, only, withDir).map(({ files: own }) => own),
      [[`${dir}/a.test.ts`, `${dir}/b.test.ts`]]
    )
  })
  it("restricts named projects to their own files and directory selectors to descendants", () => {
    assert.throws(
      () => selectUnits(["db", "apps/f.test.ts"], undefined, {}, projects, files),
      /no file of db matches/
    )
    // index.test.ts exists in two projects: a global basename is ambiguous, a named project is not.
    const global = new Map<string, string[]>([
      ["functional", ["packages/telemetry/src/index.test.ts"]],
      ["process", ["packages/unix-socket/src/index.test.ts"]],
    ])
    const namedProjects = [
      project({ name: "functional", runner: "vitest", include: ["packages/**/*.test.ts"] }),
      project({ name: "process", runner: "vitest", include: ["packages/**/*.test.ts"] }),
    ]
    assert.throws(
      () => selectUnits(["index.test.ts"], undefined, {}, namedProjects, global),
      /ambiguous[\s\S]*packages\/telemetry\/src\/index\.test\.ts[\s\S]*packages\/unix-socket\/src\/index\.test\.ts/
    )
    assert.deepEqual(
      selectUnits(["functional", "index.test.ts"], undefined, {}, namedProjects, global).map(
        ({ files: own }) => own
      ),
      [["packages/telemetry/src/index.test.ts"]]
    )
    const themeDir = "apps/web/src/theme"
    const themes = new Map<string, string[]>([
      ["functional", [`${themeDir}/a.test.ts`, "apps/web/src/theme-extra/b.test.ts"]],
    ])
    const themeProjects = [
      project({ name: "functional", runner: "vitest", include: ["apps/web/src/**/*.test.ts"] }),
    ]
    assert.deepEqual(
      selectUnits([themeDir], undefined, {}, themeProjects, themes).map(({ files: own }) => own),
      [[`${themeDir}/a.test.ts`]]
    )
  })

  it("never selects the runbook sweep implicitly and runs only a local sample on explicit selection", () => {
    const operationsDir = "packages/operations/src"
    const runbookAware = [
      project({
        name: "db",
        runner: "vitest",
        include: [`${operationsDir}/*.int.test.ts`],
        needs: { postgres: true, docker: true },
      }),
      project({ name: "functional", runner: "vitest", include: ["apps/*.test.ts"] }),
      runbookProject,
    ]
    const runbookFiles = new Map<string, string[]>([
      ["db", [`${operationsDir}/restoration.int.test.ts`]],
      ["functional", ["apps/f.test.ts"]],
      ["runbook", [RUNBOOK_FILE]],
    ])
    assert.deepEqual(
      selectUnits([], undefined, {}, runbookAware, runbookFiles).map(({ project }) => project),
      ["functional"]
    )
    const restricted = selectUnits(["db", operationsDir], undefined, {}, runbookAware, runbookFiles)
    assert.deepEqual(
      restricted.map(({ project, part, files: own }) => [project, part, own]),
      [["db", "local", [`${operationsDir}/restoration.int.test.ts`]]]
    )
    for (const target of [[RUNBOOK_FILE], ["runbook"]]) {
      const sample = selectUnits(target, undefined, {}, runbookAware, runbookFiles)
      assert.deepEqual(
        sample.map(({ project, part, files: own, env }) => [project, part, own, env]),
        [["runbook", "local", [RUNBOOK_FILE], {}]]
      )
    }
    const localSample = selectUnits([RUNBOOK_FILE], undefined, {}, runbookAware, runbookFiles)[0]
    assert.ok(localSample)
    const inherited = {
      ...process.env,
      PORTFOLIO_RUNBOOK_MUTANTS: "all",
      PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: "11",
      PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: "12",
      ASTRO_TELEMETRY_DISABLED: "0",
      DOCKER_HOST: "tcp://inherited.invalid:2375",
      DOCKER_CONTEXT: "inherited-context",
    }
    const localEnv = childEnv(runbookProject, localSample, inherited)
    assert.equal(localEnv.PORTFOLIO_RUNBOOK_MUTANTS, undefined)
    assert.equal(localEnv.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX, undefined)
    assert.equal(localEnv.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL, undefined)
    assert.equal(localEnv.ASTRO_TELEMETRY_DISABLED, "0")
    assert.equal(localEnv.DOCKER_HOST, "unix:///nonexistent/docker.sock")
    assert.equal(localEnv.DOCKER_CONTEXT, undefined)
    // The CI slices still receive the explicit full-sweep environment and base-1 shard pair.
    const [slice] = selectUnits([RUNBOOK_FILE], undefined, {}, runbookAware, runbookFiles).map(
      (unit) => unit
    )
    assert.ok(slice)
    for (const index of ["2", "12"]) {
      const fullEnv = childEnv(
        runbookProject,
        {
          project: "runbook",
          part: `${index}/12`,
          files: [RUNBOOK_FILE],
          env: {
            PORTFOLIO_RUNBOOK_MUTANTS: "all",
            PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX: index,
            PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL: "12",
          },
        },
        inherited
      )
      assert.equal(fullEnv.PORTFOLIO_RUNBOOK_MUTANTS, "all")
      assert.equal(fullEnv.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_INDEX, index)
      assert.equal(fullEnv.PORTFOLIO_RUNBOOK_MUTANTS_SHARD_TOTAL, "12")
    }
  })

  it("gives the exact files of the pre-push only to its own units, never from the shell", () => {
    const functional = project({ name: "functional", runner: "vitest" })
    const unit = { project: "functional", part: "local", files: ["apps/f.test.ts"], env: {} }
    const inherited = { [PUSH_FILES]: '["apps/other.test.ts"]' }
    const ordinary = childEnv(functional, unit, inherited)
    assert.ok(Object.hasOwn(ordinary, PUSH_FILES))
    assert.equal(ordinary[PUSH_FILES], undefined)
    const own = JSON.stringify(unit.files)
    const pushed = childEnv(functional, { ...unit, env: { [PUSH_FILES]: own } }, inherited)
    assert.equal(pushed[PUSH_FILES], own)
  })

  it("asks the CI for the tests that only it runs, and refuses them missing or skipped there", () => {
    const jobs = planJobs(readSources(), readDurations())
    const ci = { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "Product CI" }
    for (const file of CI_ONLY_TESTS) {
      const owners = jobs.filter(({ units }) => units.some(({ files }) => files.includes(file)))
      const [owner, ...others] = owners
      assert.ok(owner)
      assert.match(owner.name, /^tooling \d\/\d$/)
      assert.deepEqual(others, [])
      const units = owners.flatMap((job) => job.units)
      assert.deepEqual(reportUnits(units, ci), units)
      const local = reportUnits(units, {})
      assert.ok(local.every(({ files }) => files.length > 0 && !files.includes(file)))

      const planned = units.find(({ files }) => files.includes(file))
      assert.ok(planned)
      const unit = { ...planned, files: [file] }
      const context = makeContext("node")
      const report = (status?: "passed" | "skipped"): UnitReport => {
        const outcome = { file, groups: [], title: "a case", context }
        const outcomes = status === undefined ? [] : [{ ...outcome, status }]
        const files = [{ file, durationMs: 1, outcomes, failures: [] }]
        const { project: name, part } = unit
        return { project: name, part, exitCode: 0, durationMs: 1, context, files }
      }
      const problems = (status?: "passed" | "skipped") =>
        unitProblems(unit, report(status), [], undefined, context).join("\n")
      assert.equal(problems("passed"), "")
      assert.match(problems("skipped"), /suite-push-run\.test\.mts skipped "a case"/)
      assert.match(problems(), /suite-push-run\.test\.mts did not run/)
      // The final check of the CI compares with the whole plan, whatever a job left out.
      const plan = owners.map((job) => ({ ...job, units: [planned] }))
      const reports = [{ job: owner.name, units: [{ ...report("passed"), files: [] }] }]
      const missing = planProblems(plan, reports, []).join("\n")
      assert.match(missing, /suite-push-run\.test\.mts did not run/)
    }
  })

  it("refuses runbook full slices from local --report or job and allows them only in Product CI", () => {
    const slices = divide(runbookProject, [RUNBOOK_FILE], {})
    assert.equal(slices.length, RUNBOOK_PARTS)
    assert.throws(() => assertRunbookSweepAllowed(slices, {}), /only in GitHub Actions Product CI/)
    assert.throws(
      () => assertRunbookSweepAllowed(slices, { GITHUB_ACTIONS: "true" }),
      /only in GitHub Actions Product CI/
    )
    assert.doesNotThrow(() =>
      assertRunbookSweepAllowed(slices, {
        GITHUB_ACTIONS: "true",
        GITHUB_WORKFLOW: "Product CI",
      })
    )
    assert.doesNotThrow(() =>
      assertRunbookSweepAllowed(
        [{ project: "functional", part: "local", files: ["apps/f.test.ts"], env: {} }],
        {}
      )
    )
  })

  it("requires an explicit non-empty Docker context before pullPinned and strips inherited Docker selectors", async () => {
    const image = "suite-image-explicit"
    const directory = mkdtempSync(join(tmpdir(), "suite-pull-"))
    // There is no such folder, so nothing would be found there even without the stand-in below.
    const nowhere = join(directory, "nowhere")
    const launchers = [
      ...(["spawn", "spawnSync", "exec", "execSync"] as const),
      ...(["execFile", "execFileSync", "fork"] as const),
    ]
    const real = Object.fromEntries(launchers.map((name) => [name, childProcess[name]]))
    const names = ["PATH", "DOCKER_HOST", "DOCKER_CONTEXT", "PORTFOLIO_DOCKER_CONTEXT"]
    const saved = names.map((name) => [name, process.env[name]] as const)

    // Docker is a function of this process: it knows these two commands, in this order and once each.
    const operations = [
      { args: ["image", "inspect", image], status: 1 },
      { args: ["pull", image], status: 0 },
    ]
    const calls: (readonly string[])[] = []
    const unexpected: string[] = []
    const refuse = (what: string): never => {
      unexpected.push(what)
      throw new Error("not in this test")
    }
    const fakeSpawn = (
      file: string,
      args: readonly string[] = [],
      { cwd, env, stdio }: SpawnOptions = {}
    ) => {
      const operation = operations[calls.length]
      const isKnown =
        operation !== undefined &&
        isDeepStrictEqual(
          { file, args, cwd, stdio },
          {
            file: "docker",
            args: ["--context", "explicit-context", ...operation.args],
            cwd: ROOT,
            stdio: ["ignore", "ignore", "pipe"],
          }
        )
      if (!isKnown) return refuse(`spawn ${[file, ...args].join(" ")}`)
      // Only the name of what is wrong: the environment itself is never told.
      if (env?.PATH !== nowhere) return refuse("another PATH")
      for (const name of ["DOCKER_HOST", "DOCKER_CONTEXT"]) {
        if (name in env) return refuse(`an inherited ${name}`)
      }
      calls.push(args)
      const child = Object.assign(new EventEmitter(), {
        stderr: null,
        kill: () => refuse("kill"),
      })
      setImmediate(() => child.emit("close", operation.status, null))
      return child
    }

    try {
      Object.assign(process.env, {
        PATH: nowhere,
        DOCKER_HOST: "tcp://secret-host.invalid:2375",
        DOCKER_CONTEXT: "secret-inherited-context",
      })
      for (const name of launchers) {
        Object.assign(childProcess, { [name]: () => refuse(name) })
      }
      Object.assign(childProcess, { spawn: fakeSpawn })
      syncBuiltinESMExports()
      // What an import of it calls, as the runner has. Nothing goes on without it.
      assert.ok(Object.is(spawn, fakeSpawn), "the stand-in of spawn is not in place")

      for (const value of [undefined, "", "   "]) {
        if (value === undefined) Reflect.deleteProperty(process.env, "PORTFOLIO_DOCKER_CONTEXT")
        else process.env.PORTFOLIO_DOCKER_CONTEXT = value
        await assert.rejects(pullPinned(`suite-image-missing-${String(value)}`), (error: Error) => {
          assert.match(error.message, /PORTFOLIO_DOCKER_CONTEXT/)
          assert.doesNotMatch(error.message, /secret-host|secret-inherited-context/)
          return true
        })
        assert.deepEqual([calls, unexpected], [[], []])
      }
      process.env.PORTFOLIO_DOCKER_CONTEXT = "explicit-context"
      await pullPinned(image)
      assert.deepEqual(
        calls,
        operations.map(({ args }) => ["--context", "explicit-context", ...args])
      )
    } finally {
      // The real ones come back only after the stand-in has no more use, and before any other test.
      Object.assign(childProcess, real)
      syncBuiltinESMExports()
      for (const [name, value] of saved) {
        if (value === undefined) Reflect.deleteProperty(process.env, name)
        else process.env[name] = value
      }
      rmSync(directory, { recursive: true, force: true })
    }
    // Also what the runner would have caught.
    assert.deepEqual(unexpected, [])
  })

  it("keeps quick/pre-push conservative for unmeasured and rounded-zero files", () => {
    const files = ["measured.ts", "zero.ts", "missing.ts", "too-big.ts", "negative.ts"]
    const durations = { "measured.ts": 0.4, "zero.ts": 0, "too-big.ts": 20, "negative.ts": -1 }
    const selection = quickSelection(files, durations, 10)
    assert.deepEqual(selection.chosen, ["measured.ts"])
    assert.deepEqual(Object.fromEntries(selection.left.map(({ file, reason }) => [file, reason])), {
      "missing.ts": "no measured duration",
      "negative.ts": "rounded zero duration is not a measurement",
      "too-big.ts": "over the quick budget",
      "zero.ts": "rounded zero duration is not a measurement",
    })
    const manyZeros = quickSelection(
      Array.from({ length: 50 }, (_, index) => `zero-${index}.test.ts`),
      Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`zero-${index}.test.ts`, 0])),
      10
    )
    assert.deepEqual(manyZeros.chosen, [])
    assert.equal(manyZeros.left.length, 50)
  })
})

describe("pre-push refs and removed dependencies", () => {
  it("tests only what the pushed refs contain, never the worktree or another HEAD", () => {
    inGitRepo((root) => {
      write(root, "base.txt", "base\n")
      write(root, "src/a.ts", "export const a = 1\n")
      const base = commit(root, "base")
      git(root, "branch", "incoming", base)
      git(root, "checkout", "-q", "-b", "feature")
      write(root, "src/a.ts", "export const a = 2\n")
      const feature = commit(root, "feature")
      git(root, "checkout", "-q", "incoming")
      write(root, "src/b.ts", "export const b = 1\n")
      const incoming = commit(root, "incoming")
      git(root, "checkout", "-q", "feature")
      write(root, "src/worktree.ts", "uncommitted\n")
      write(root, "src/untracked.ts", "untracked\n")

      assert.equal(
        changedFilesForPush(
          `refs/heads/feature ${feature} refs/heads/feature ${base}\n`,
          "main",
          root
        ).join("\n"),
        "src/a.ts"
      )
      assert.deepEqual(
        changedFilesForPush(
          `refs/heads/feature ${feature} refs/heads/feature 0000000000000000000000000000000000000000\n`,
          "main",
          root
        ),
        ["src/a.ts"]
      )
      assert.equal(
        changedFilesForPush(
          `refs/heads/feature ${feature} refs/heads/feature ${base}\nrefs/heads/incoming ${incoming} refs/heads/incoming ${base}\n`,
          "main",
          root
        ).join("\n"),
        "src/a.ts\nsrc/b.ts"
      )
      // The ref being pushed differs from HEAD: use the ref's commit, not HEAD or worktree.
      assert.equal(
        changedFilesForPush(
          `refs/heads/incoming ${incoming} refs/heads/incoming ${base}\n`,
          "main",
          root
        ).join("\n"),
        "src/b.ts"
      )
      assert.throws(() => changedFilesForPush("", "main", root), /no refs/)
      assert.deepEqual(parsePushRefs("a b c d\n"), [
        { local: "a", localSha: "b", remote: "c", remoteSha: "d" },
      ])
    })
  })

  it("follows a dependency that was removed from the worktree", () => {
    inGitRepo((root) => {
      write(root, "src/dep.ts", "export const value = 1\n")
      write(root, "src/use.ts", `export { value } from "./dep.ts"`)
      write(root, "src/use.test.ts", `import { value } from "./use.ts"`)
      write(root, "src/text.test.ts", `const path = "src/dep.ts"`)
      write(root, "src/other.test.ts", `export {}`)
      commit(root, "base")
      git(root, "rm", "-q", "src/dep.ts")
      const tests = ["src/use.test.ts", "src/text.test.ts", "src/other.test.ts"]
      assert.ok(!new Repository(root).files.has("src/dep.ts"))
      assert.deepEqual(affectedTests(["src/dep.ts"], tests, root), [
        "src/use.test.ts",
        "src/text.test.ts",
      ])
    })
  })

  it("follows both names of a renamed file, staged or committed", () => {
    inGitRepo((root) => {
      // Git detects renames by default; set it here so that no personal setting hides the case.
      git(root, "config", "diff.renames", "true")
      write(root, "src/origin.ts", "export const value = 1\n")
      write(root, "src/origin.test.ts", `const path = "src/origin.ts"`)
      write(root, "src/destination.test.ts", `const path = "src/destination.ts"`)
      write(root, "src/other.test.ts", `export {}`)
      const base = commit(root, "base")
      git(root, "checkout", "-q", "-b", "feature")
      git(root, "mv", "src/origin.ts", "src/destination.ts")
      const tests = ["src/origin.test.ts", "src/destination.test.ts", "src/other.test.ts"]
      const follows = (changed: string[]): void => {
        assert.deepEqual(changed, ["src/destination.ts", "src/origin.ts"])
        assert.deepEqual(affectedTests(changed, tests, root), [
          "src/origin.test.ts",
          "src/destination.test.ts",
        ])
      }
      follows(changedFiles("main", root))
      const renamed = commit(root, "rename")
      follows(changedFiles("main", root))
      for (const remote of [base, "0".repeat(40)]) {
        const input = `refs/heads/feature ${renamed} refs/heads/feature ${remote}\n`
        follows(changedFilesForPush(input, "main", root))
        follows(verifyPushCheckout(input, "main", root).changed)
      }
    })
  })

  it("refuses divergent checkout trees and every dirty tracked or untracked file", () => {
    inGitRepo((root) => {
      write(root, "src/a.ts", "export const a = 1\n")
      const base = commit(root, "base")
      write(root, "src/a.ts", "export const a = 2\n")
      const otherTree = commit(root, "other tree")
      git(root, "reset", "--hard", "-q", base)
      write(root, "README.md", "docs\n")
      const docsCommit = commit(root, "docs")
      write(root, "src/a.ts", "export const a = 3\n")
      const changed = commit(root, "code")
      const sameTree = (() => {
        git(
          root,
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.test",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "same tree"
        )
        return git(root, "rev-parse", "HEAD").trim()
      })()
      assert.deepEqual(
        verifyPushCheckout(
          `refs/heads/main ${sameTree} refs/heads/main ${base}\n` +
            `refs/heads/twin ${changed} refs/heads/twin ${docsCommit}\n` +
            `(delete) 0000000000000000000000000000000000000000 refs/heads/gone ${base}\n`,
          "main",
          root
        ),
        { changed: ["README.md", "src/a.ts"], deletedRefs: 1 }
      )
      // A ref with another checkout tree is refused before types or tests run.
      assert.throws(
        () =>
          verifyPushCheckout(
            `refs/heads/other ${otherTree} refs/heads/other ${base}\n`,
            "main",
            root
          ),
        /Refusing pre-push: .*tree.*checkout HEAD/
      )
      // Dirty relevant files, staged or unstaged or untracked or deleted, cannot hide a red commit.
      write(root, "src/a.ts", "dirty\n")
      assert.throws(
        () =>
          verifyPushCheckout(
            `refs/heads/main ${sameTree} refs/heads/main ${changed}\n`,
            "main",
            root
          ),
        /worktree diverges.*src\/a\.ts/
      )
      git(root, "add", "src/a.ts")
      assert.throws(
        () =>
          verifyPushCheckout(
            `refs/heads/main ${sameTree} refs/heads/main ${changed}\n`,
            "main",
            root
          ),
        /worktree diverges.*src\/a\.ts/
      )
      git(root, "reset", "--hard", "-q", sameTree)
      write(root, "src/untracked.ts", "new\n")
      assert.throws(
        () =>
          verifyPushCheckout(
            `refs/heads/main ${sameTree} refs/heads/main ${changed}\n`,
            "main",
            root
          ),
        /worktree diverges.*src\/untracked\.ts/
      )
      rmSync(join(root, "src/untracked.ts"))
      git(root, "rm", "-q", "src/a.ts")
      assert.throws(
        () =>
          verifyPushCheckout(
            `refs/heads/main ${sameTree} refs/heads/main ${changed}\n`,
            "main",
            root
          ),
        /worktree diverges.*src\/a\.ts/
      )
      git(root, "reset", "--hard", "-q", sameTree)
      // Any dirty Markdown, even outside the pushed diff, is refused rather than inferred irrelevant.
      write(root, "README.md", "local notes\n")
      assert.throws(
        () =>
          verifyPushCheckout(
            `refs/heads/main ${sameTree} refs/heads/main ${docsCommit}\n`,
            "main",
            root
          ),
        /worktree diverges.*README\.md.*including documentation/
      )
      assert.throws(
        () =>
          verifyPushCheckout(`refs/heads/main ${sameTree} refs/heads/main ${base}\n`, "main", root),
        /worktree diverges.*README\.md/
      )
      git(root, "reset", "--hard", "-q", sameTree)
      assert.deepEqual(
        verifyPushCheckout(
          `refs/heads/main ${sameTree} refs/heads/main ${docsCommit}\n`,
          "main",
          root
        ),
        { changed: ["src/a.ts"], deletedRefs: 0 }
      )
      assert.throws(
        () => verifyPushCheckout("not-a-four-field-line\n", "main", root),
        /malformed pre-push ref line/
      )
    })
  })
  it("waits for all parallel build siblings before preserving the first real failure", async () => {
    let rejectFirst!: (reason: unknown) => void
    let rejectSecond!: (reason: unknown) => void
    let releaseSibling!: () => void
    let siblingFinished = false
    let settled = false
    let outcome:
      | { status: "fulfilled"; value: string[] }
      | { status: "rejected"; reason: unknown }
      | undefined
    const first = new Promise<string>((_resolve, reject) => {
      rejectFirst = reject
    })
    const second = new Promise<string>((_resolve, reject) => {
      rejectSecond = reject
    })
    const sibling = new Promise<string>((resolve) => {
      releaseSibling = () => {
        siblingFinished = true
        resolve("built")
      }
    })
    const all = settleAllOrThrow([first, second, sibling])
    void all.then(
      (value) => {
        settled = true
        outcome = { status: "fulfilled", value }
      },
      (reason: unknown) => {
        settled = true
        outcome = { status: "rejected", reason }
      }
    )
    const firstFailure = new Error("first real build failure")
    rejectFirst(firstFailure)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(siblingFinished, false)
    assert.equal(settled, false)
    rejectSecond(new Error("second later build failure"))
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(siblingFinished, false)
    assert.equal(settled, false)
    releaseSibling()
    const rejected = await all.then(
      () => undefined,
      (reason: unknown) => reason
    )
    assert.equal(siblingFinished, true)
    assert.equal(rejected, firstFailure)
    assert.equal(outcome?.status, "rejected")
    assert.equal((outcome as { reason: unknown }).reason, firstFailure)
    assert.deepEqual(await settleAllOrThrow([Promise.resolve("a"), Promise.resolve("b")]), [
      "a",
      "b",
    ])
  })

  it("isolates every fixture from an inherited absolute GIT_DIR without touching the sacrificial repo", () => {
    const sacrificial = mkdtempSync(join(tmpdir(), "suite-sacrificial-"))
    try {
      const gitDir = join(sacrificial, ".git")
      git(sacrificial, "init", "--quiet", "--initial-branch=main")
      write(sacrificial, "keep.txt", "keep\n")
      commit(sacrificial, "keep")
      git(sacrificial, "config", "probe.keep", "yes")
      git(sacrificial, "branch", "keeper")
      write(sacrificial, "keep.txt", "dirty worktree kept\n")
      const snapshot = () => ({
        head: git(sacrificial, "rev-parse", "HEAD"),
        refs: git(sacrificial, "for-each-ref", "--format=%(refname) %(objectname)"),
        index: createHash("sha256")
          .update(readFileSync(join(gitDir, "index")))
          .digest("hex"),
        config: readFileSync(join(gitDir, "config"), "utf8"),
        status: git(sacrificial, "status", "--porcelain=v1", "-z", "--untracked-files=all"),
      })
      const before = snapshot()
      const env = {
        ...cleanGitEnvironment(),
        GIT_DIR: gitDir,
        GIT_WORK_TREE: sacrificial,
      }
      Reflect.deleteProperty(env, "NODE_TEST_CONTEXT")
      for (const [file, pattern] of [
        ["scripts/suite-local.test.mts", "tests only what the pushed refs contain"],
        ["scripts/suite-baseline.test.mts", "reads base exceptions from the git base"],
        ["scripts/suite-cli.test.mts", "refuses divergent refs"],
      ] as const) {
        const result = spawnSync(
          process.execPath,
          ["--test", `--test-name-pattern=${pattern}`, file],
          {
            cwd: ROOT,
            env,
            encoding: "utf8",
          }
        )
        assert.equal(result.status, 0, `${file}: ${result.stderr}${result.stdout}`)
        assert.match(result.stdout, /tests 1/)
        assert.deepEqual(snapshot(), before, file)
      }
    } finally {
      rmSync(sacrificial, { recursive: true, force: true })
    }
  })
})

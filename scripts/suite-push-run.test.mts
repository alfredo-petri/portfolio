import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"

import { inProductCi } from "./suite-push.mts"

// The pre-push with the real Vitest, in a copy of the sources with the packages of this checkout. The
// rules alone are in suite-push.test.mts. It starts processes, so it is skipped anywhere but in the
// Product CI, which in turn refuses a skipped test. A local report leaves it out (CI_ONLY_TESTS).
const LOCAL = inProductCi() ? false : "starts processes: only the Product CI runs it"
const ROOT = resolve(import.meta.dirname, "..")
const FUNCTIONAL = "packages/operations/src/erasure-destination.test.ts"
const VERCEL = "apps/web/src/deploy/vercel-config.test.ts"
const DOM = "apps/web/src/theme/ThemeToggle.test.tsx"
const PAGES = "apps/web/src/pages/_pages.test.ts"
const CONFIG = "vitest.config.mts"
const PUSH_CONFIG = "scripts/suite-push-vitest.config.mts"
const NEIGHBOUR = `${FUNCTIONAL}.server.test.ts`
const DURABILITY = "packages/operations/src/durability.ts"

const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(?:GIT_|GITHUB_|PORTFOLIO_|NODE_TEST_CONTEXT$|NODE_OPTIONS$)/.test(key)
    )
  )

const git = (root: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd: root, env: cleanEnv(), encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

const commit = (root: string, message: string): string => {
  git(root, "add", "-A")
  git(root, "commit", "--quiet", "-m", message)
  return git(root, "rev-parse", "HEAD")
}

const copyCheckout = (root: string): void => {
  const listed = git(ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
  for (const file of listed.split("\0").filter(Boolean)) {
    if (!existsSync(join(ROOT, file))) continue
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(join(ROOT, file), join(root, file))
  }
  for (const modules of globSync("{,apps/*/,packages/*/}node_modules", { cwd: ROOT })) {
    symlinkSync(join(ROOT, modules), join(root, modules), "dir")
  }
  git(root, "init", "--quiet", "--initial-branch=main")
  git(root, "config", "user.name", "test")
  git(root, "config", "user.email", "test@example.test")
  // The links are not directories, so the pattern of .gitignore does not cover them.
  appendFileSync(join(root, ".git/info/exclude"), "node_modules\n")
}

const inCopy = (work: (root: string, bin: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "suite-push-repo-"))
  const bin = mkdtempSync(join(tmpdir(), "suite-push-bin-"))
  try {
    copyCheckout(root)
    // The types are not the subject here.
    writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(bin, "pnpm"), 0o755)
    work(root, bin)
  } finally {
    rmSync(bin, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
}

const runner = (root: string, bin: string, args: string[], input = "") => {
  const result = spawnSync(process.execPath, ["scripts/suite-run.mts", ...args], {
    cwd: root,
    env: { ...cleanEnv(), PATH: `${bin}:${process.env.PATH ?? ""}`, ASTRO_TELEMETRY_DISABLED: "1" },
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
  })
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` }
}

// Every file fits the budget, so that only the safety of a test can leave it out.
const measure = (root: string): void => {
  const file = join(root, "scripts/suite-durations.json")
  const durations = JSON.parse(readFileSync(file, "utf8")) as Record<string, number>
  const fast = Object.fromEntries([FUNCTIONAL, VERCEL, DOM, PAGES].map((name) => [name, 0.1]))
  writeFileSync(file, JSON.stringify({ ...durations, ...fast }))
}

const push = (root: string, bin: string, base: string, head: string) =>
  runner(root, bin, ["push"], `refs/heads/main ${head} refs/heads/main ${base}\n`)

const quick = (root: string, bin: string) =>
  runner(root, bin, ["changed", "--base", "main", "--quick"])

// The same change in the worktree and then in a commit.
const quickAndPush = (root: string, bin: string, base: string) => [
  quick(root, bin),
  push(root, bin, base, commit(root, "change")),
]

// Harmless code that only says that it was loaded.
const markers = (root: string) => {
  const path = (name: string): string => join(root, ".git", `loaded-${name}`)
  return {
    code: (name: string): string =>
      `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(path(name))}, "")\n`,
    // A snapshot runs as the body of a function, where nothing can be imported.
    script: (name: string): string =>
      `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(path(name))}, "")\n`,
    loaded: (name: string): boolean => existsSync(path(name)),
  }
}

const neighbourOf = (code: (name: string) => string): string =>
  `${code("neighbour")}import { it } from "vitest"\nit("is a neighbour", () => {})\n`

describe("pre-push with the real Vitest", { skip: LOCAL }, () => {
  it("loads the approved file, and neither its neighbour nor Astro", () => {
    inCopy((root, bin) => {
      measure(root)
      const { code, loaded } = markers(root)
      // Vitest loads it for the project dom even when --project asks for another one.
      appendFileSync(join(root, "apps/web/vitest.config.ts"), code("web-config"))
      const base = commit(root, "base")
      for (const file of [FUNCTIONAL, DOM, PAGES]) {
        appendFileSync(join(root, file), "\n// changed\n")
      }
      writeFileSync(join(root, NEIGHBOUR), neighbourOf(code))

      const { status, output } = push(root, bin, base, commit(root, "change"))
      assert.equal(status, 0, output)
      assert.match(output, /functional local: 1 files/)
      assert.doesNotMatch(output, /(?:dom|process|tooling) local:/)
      for (const file of [DOM, PAGES, NEIGHBOUR]) {
        assert.ok(output.includes(`${file} (not reviewed for the pre-push`), output)
      }
      assert.doesNotMatch(output, /pnpm test/)
      for (const name of ["neighbour", "web-config"]) {
        assert.equal(loaded(name), false, `the pre-push loaded ${name}`)
      }

      // The markers work: the ordinary command, which did not change, loads both.
      const ordinary = runner(root, bin, ["run", FUNCTIONAL])
      assert.equal(ordinary.status, 0, ordinary.output)
      for (const name of ["neighbour", "web-config"]) assert.equal(loaded(name), true, name)
    })
  })

  it("keeps the choice in test:changed --quick, and sends a failure or an empty file to the CI", () => {
    inCopy((root, bin) => {
      measure(root)
      const { code, loaded } = markers(root)
      commit(root, "base")
      const source = readFileSync(join(root, FUNCTIONAL), "utf8")
      writeFileSync(join(root, NEIGHBOUR), neighbourOf(code))
      for (const [name, changed] of [
        ["a failure", `${source}\nit("fails on purpose", () => { expect(1).toBe(2) })\n`],
        ["no case", 'import { describe } from "vitest"\ndescribe("nothing", () => {})\n'],
      ] as const) {
        writeFileSync(join(root, FUNCTIONAL), changed)
        const { status, output } = quick(root, bin)
        assert.equal(status, 1, `${name}\n${output}`)
        assert.match(output, /functional local: 1 files/, name)
        assert.ok(output.includes(`${NEIGHBOUR} (not reviewed for the pre-push`), output)
        assert.equal(loaded("neighbour"), false, name)
        const [, advice = ""] = output.split("These files did not pass:\n")
        assert.ok(advice.startsWith(FUNCTIONAL), `${name}\n${output}`)
        assert.match(advice, /The CI runs them/, name)
        assert.doesNotMatch(output, /pnpm test/, name)
      }
    })
  })

  it("reads nothing through a link, and keeps the tests that do not reach it", () => {
    inCopy((root, bin) => {
      measure(root)
      const { code, loaded } = markers(root)
      commit(root, "base")
      appendFileSync(join(root, FUNCTIONAL), "\n// changed\n")
      // Whoever reads this manifest fails: it is not JSON, and it is outside the repository.
      const manifest = join(root, "packages/probe/package.json")
      writeFileSync(join(bin, "package.json"), "{")
      mkdirSync(dirname(manifest), { recursive: true })
      symlinkSync(join(bin, "package.json"), manifest)
      const apart = quick(root, bin)
      assert.equal(apart.status, 0, apart.output)
      assert.match(apart.output, /functional local: 1 files/)
      assert.notEqual(runner(root, bin, ["list"]).status, 0, "the ordinary command reads it")
      rmSync(manifest)

      const source = readFileSync(join(root, DURABILITY), "utf8")
      writeFileSync(join(bin, "durability.ts"), `${code("linked")}${source}`)
      rmSync(join(root, DURABILITY))
      symlinkSync(join(bin, "durability.ts"), join(root, DURABILITY))
      const reached = quick(root, bin)
      assert.equal(reached.status, 0, reached.output)
      const reason = "loads ./durability.ts, which is a link or leaves the repository"
      assert.ok(reached.output.includes(`${FUNCTIONAL} (${reason}`), reached.output)
      assert.match(reached.output, /No test to run here/)
      assert.equal(loaded("linked"), false)

      const ordinary = runner(root, bin, ["run", FUNCTIONAL])
      assert.equal(loaded("linked"), true, ordinary.output)
    })
  })

  it("leaves to the CI a test that loads an environment of its own", () => {
    inCopy((root, bin) => {
      measure(root)
      const { code, loaded } = markers(root)
      const environment = `{ name: "probe", viteEnvironment: "ssr", setup: () => ({ teardown() {} }) }`
      writeFileSync(
        join(root, "probe-environment.mjs"),
        `${code("environment")}export default ${environment}\n`
      )
      const base = commit(root, "base")
      appendFileSync(join(root, FUNCTIONAL), "\n// @jest-environment probe-environment\n")

      const { status, output } = push(root, bin, base, commit(root, "change"))
      assert.equal(status, 0, output)
      assert.ok(output.includes(`${FUNCTIONAL} (uses @jest-environment in ${FUNCTIONAL})`), output)
      assert.match(output, /No test to run here/)
      assert.equal(loaded("environment"), false)

      // The marker works, whatever the ordinary command says of an environment that it does not know.
      const ordinary = runner(root, bin, ["run", FUNCTIONAL])
      assert.equal(loaded("environment"), true, ordinary.output)
    })
  })

  it("leaves to the CI a test with a mock, which may load a neighbour", () => {
    inCopy((root, bin) => {
      measure(root)
      const { code, loaded } = markers(root)
      const mock = join(root, dirname(DURABILITY), "__mocks__/durability.ts")
      mkdirSync(dirname(mock), { recursive: true })
      const double = "export const fsDurability = { syncFile() {}, syncDirectory() {} }"
      writeFileSync(mock, `${code("mock")}${double}\n`)
      const base = commit(root, "base")
      appendFileSync(
        join(root, FUNCTIONAL),
        '\nimport { vi } from "vitest"\nvi.mock("./durability.ts", { spy: false })\n'
      )
      for (const { status, output } of quickAndPush(root, bin, base)) {
        assert.equal(status, 0, output)
        assert.ok(output.includes(`${FUNCTIONAL} (uses mock in ${FUNCTIONAL})`), output)
        assert.match(output, /No test to run here/)
        assert.equal(loaded("mock"), false)
      }

      const ordinary = runner(root, bin, ["run", FUNCTIONAL])
      assert.equal(loaded("mock"), true, ordinary.output)
    })
  })

  it("leaves to the CI a test with a snapshot, which Vitest runs even when nothing uses it", () => {
    inCopy((root, bin) => {
      measure(root)
      const { script, loaded } = markers(root)
      const folder = `${dirname(FUNCTIONAL)}/__snapshots__`
      const snapshot = `${folder}/${basename(FUNCTIONAL)}.snap`
      const base = commit(root, "base")
      // Git lists none of them.
      appendFileSync(join(root, ".git/info/exclude"), "__snapshots__\n")
      mkdirSync(join(root, folder))
      appendFileSync(join(root, FUNCTIONAL), "\n// changed\n")
      writeFileSync(join(root, `${folder}/crypto.test.ts.snap`), script("other-snapshot"))
      const apart = quick(root, bin)
      assert.equal(apart.status, 0, apart.output)
      assert.match(apart.output, /functional local: 1 files/)

      writeFileSync(join(root, snapshot), script("snapshot"))
      const reason = `${FUNCTIONAL} (has ${snapshot}, which Vitest runs before the test)`
      for (const { status, output } of quickAndPush(root, bin, base)) {
        assert.equal(status, 0, output)
        assert.ok(output.includes(reason), output)
        assert.match(output, /No test to run here/)
        for (const name of ["snapshot", "other-snapshot"]) assert.equal(loaded(name), false, name)
      }

      const ordinary = runner(root, bin, ["run", FUNCTIONAL])
      assert.equal(loaded("snapshot"), true, ordinary.output)
    })
  })

  it("does not load a project serializer in the hook, and runs both approved tests", () => {
    inCopy((root, bin) => {
      measure(root)
      const { code, loaded } = markers(root)
      const configPath = join(root, CONFIG)
      const source = readFileSync(configPath, "utf8")
      const anchor = 'name: "functional",'
      const setupLine = 'setupFiles: ["./scripts/suite-functional-setup.mts", evidenceSetup],'
      assert.equal(source.split(anchor).length, 2)
      assert.equal(source.split(setupLine).length, 2)
      const markerPath = (name: string): string => join(root, ".git", `loaded-${name}`)
      writeFileSync(
        join(root, "scripts/serializer.mjs"),
        `${code("serializer")}export default { test: () => false, serialize: () => "" }\n`
      )
      writeFileSync(
        join(root, "scripts/ordinary-other-setup.mts"),
        `${code("ordinary-setup")}export {}\n`
      )
      writeFileSync(
        join(root, "scripts/marker-factory.mjs"),
        `import { writeFileSync } from "node:fs"\nexport const markFactory = () => { writeFileSync(${JSON.stringify(markerPath("factory"))}, "") }\n`
      )
      const changed = source
        .replace(
          setupLine,
          'setupFiles: ["./scripts/suite-functional-setup.mts", evidenceSetup, "./scripts/ordinary-other-setup.mts"],'
        )
        .replace(anchor, `${anchor}\n          snapshotSerializers: ["./scripts/serializer.mjs"],`)
      const prelude =
        `import { writeFileSync as markConfig } from "node:fs"\n` +
        `import { markFactory } from "./scripts/marker-factory.mjs"\n` +
        `markConfig(${JSON.stringify(markerPath("config"))}, "")\n` +
        `markFactory()\n`
      writeFileSync(configPath, prelude + changed)
      const base = commit(root, "base")
      const vercelMarker = join(root, ".git", "loaded-vercel")
      const erasureMarker = join(root, ".git", "loaded-erasure")
      appendFileSync(
        join(root, VERCEL),
        `\nimport { writeFileSync as markVercel } from "node:fs"\nit("marks vercel-config execution", () => { markVercel(${JSON.stringify(vercelMarker)}, "") })\n`
      )
      appendFileSync(
        join(root, FUNCTIONAL),
        `\nit("marks erasure-destination execution", () => { writeFileSync(${JSON.stringify(erasureMarker)}, "") })\n`
      )
      const quickRun = quick(root, bin)
      assert.equal(quickRun.status, 0, quickRun.output)
      assert.match(quickRun.output, /functional local: 2 files/)
      for (const name of ["config", "factory", "serializer", "ordinary-setup"]) {
        assert.equal(loaded(name), false, `quick loaded ${name}`)
      }
      assert.equal(loaded("vercel"), true, "quick did not run vercel-config")
      assert.equal(loaded("erasure"), true, "quick did not run erasure-destination")
      rmSync(vercelMarker, { force: true })
      rmSync(erasureMarker, { force: true })
      const pushRun = push(root, bin, base, commit(root, "change"))
      assert.equal(pushRun.status, 0, pushRun.output)
      assert.match(pushRun.output, /functional local: 2 files/)
      for (const name of ["config", "factory", "serializer", "ordinary-setup"]) {
        assert.equal(loaded(name), false, `pre-push loaded ${name}`)
      }
      assert.equal(loaded("vercel"), true, "pre-push did not run vercel-config")
      assert.equal(loaded("erasure"), true, "pre-push did not run erasure-destination")

      const ordinary = runner(root, bin, ["run", VERCEL])
      assert.equal(ordinary.status, 0, ordinary.output)
      for (const name of ["config", "factory", "serializer", "ordinary-setup"]) {
        assert.equal(loaded(name), true, `ordinary command did not load ${name}`)
      }
    })
  })

  it("loads no configuration of PostCSS", () => {
    inCopy((root, bin) => {
      measure(root)
      const { code, loaded } = markers(root)
      writeFileSync(
        join(root, "postcss.config.mjs"),
        `${code("postcss")}export default { plugins: [] }\n`
      )
      const base = commit(root, "base")
      appendFileSync(join(root, FUNCTIONAL), "\n// changed\n")
      for (const { status, output } of quickAndPush(root, bin, base)) {
        assert.equal(status, 0, output)
        assert.match(output, /functional local: 1 files/)
        assert.equal(loaded("postcss"), false)
      }

      const ordinary = runner(root, bin, ["run", FUNCTIONAL])
      assert.equal(ordinary.status, 0, ordinary.output)
      assert.equal(loaded("postcss"), true)
    })
  })

  it("fails before any test when the configuration loads a setup that nobody reviewed", () => {
    inCopy((root, bin) => {
      measure(root)
      const { code, loaded } = markers(root)
      const caseMarker = join(root, ".git", "loaded-case")
      writeFileSync(join(root, "scripts/other-setup.mts"), code("setup"))
      const source = readFileSync(join(root, PUSH_CONFIG), "utf8")
      const own = "setupFiles: setupFiles,"
      assert.equal(source.split(own).length, 2)
      for (const [name, changed] of [
        ["one more setup", 'setupFiles: [...setupFiles, "./scripts/other-setup.mts"],'],
        ["a global setup", 'setupFiles: setupFiles, globalSetup: ["./scripts/other-setup.mts"],'],
        // The same reviewed files in the same order, with the second moved to globalSetup.
        ["a moved setup", "setupFiles: setupFiles.slice(0, 1), globalSetup: [setupFiles[1]],"],
        // The same reviewed files, in the other order.
        ["a swapped setup", "setupFiles: [setupFiles[1], setupFiles[0]],"],
      ] as const) {
        writeFileSync(
          join(root, PUSH_CONFIG),
          source.replace(own, () => changed)
        )
        const base = commit(root, name)
        appendFileSync(
          join(root, FUNCTIONAL),
          `\nit("marks protected test execution", () => { writeFileSync(${JSON.stringify(caseMarker)}, "") })\n`
        )
        const { status, output } = push(root, bin, base, commit(root, "change"))
        assert.notEqual(status, 0, `${name}\n${output}`)
        assert.match(output, /scripts\/suite-push\.mts only reviewed setupFiles/, name)
        assert.equal(loaded("setup"), false, name)
        assert.equal(loaded("case"), false, name)
      }
    })
  })
})

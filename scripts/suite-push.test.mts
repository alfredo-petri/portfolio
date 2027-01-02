import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, matchesGlob, relative, resolve } from "node:path"
import { describe, it } from "node:test"

import { type Found, pathKind } from "./suite-files.mts"
import {
  CI_ONLY_TESTS,
  forPush,
  inProductCi,
  type PushConfig,
  pushFailureText,
  pushSelection,
  pushTree,
  refusalOf,
  reportUnits,
  REVIEWED_TESTS,
  SETUP,
  type Tree,
  type VitestProject,
} from "./suite-push.mts"

// This file starts no process, not even Git: suite-projects.mts and suite-run.mts list the files with
// it as soon as they are imported. What needs the real Vitest is in suite-push-run.test.mts.
const ROOT = resolve(import.meta.dirname, "..")
const PAGES = "apps/web/src/pages/_pages.test.ts"
const THEME = "apps/web/src/theme/ThemeToggle.test.tsx"
const VERCEL = "apps/web/src/deploy/vercel-config.test.ts"
const ERASURE = "packages/operations/src/erasure-destination.test.ts"
// Dependencies are the subject here, so every other file counts as functional.
const checkout = pushTree(ROOT, (file) => ([PAGES, THEME].includes(file) ? "dom" : "functional"))

const TEST = "a/a.test.ts"
const [PROCESS_BLOCK = "", EVIDENCE = ""] = SETUP
const blockOfProcesses = readFileSync(join(ROOT, PROCESS_BLOCK), "utf8")
// A disk in memory, because Node creates no symbolic link for a process with restricted permissions.
// Each of `others` is neither a file nor a folder nor a link, as a socket or a pipe.
const diskOf = (
  files: readonly string[],
  links: readonly string[] = [],
  others: readonly string[] = []
) => {
  const asked: string[] = []
  const stat = (path: string): Found | undefined => {
    const file = relative(ROOT, path)
    asked.push(file)
    const isLink = links.includes(file)
    const isFile = !isLink && files.includes(file)
    const isOther = others.includes(file)
    const all = [...files, ...links, ...others]
    const isDirectory = !isLink && !isFile && all.some((other) => other.startsWith(`${file}/`))
    if (!isLink && !isFile && !isOther && !isDirectory) return undefined
    return {
      isSymbolicLink: () => isLink,
      isFile: () => isFile,
      isDirectory: () => isDirectory,
    }
  }
  return { asked, stat }
}
const treeOf = (
  files: Record<string, string>,
  project = "functional",
  links: readonly string[] = [],
  others: readonly string[] = []
): Tree => {
  const { stat } = diskOf([...Object.keys(files), ...SETUP], links, others)
  const kind = (file: string) => pathKind(ROOT, file, stat)
  return {
    source: (file) => {
      assert.equal(kind(file), "file", `${file} was read`)
      return files[file] ?? (file === PROCESS_BLOCK ? blockOfProcesses : "")
    },
    kind,
    projectOf: () => project,
  }
}
// Durations are fixed: the ones of the CI change, and no risk depends on them.
const select = (files: Record<string, string>, reviewed = [TEST], seconds = 0.1) =>
  pushSelection([TEST], { [TEST]: seconds }, treeOf(files), { reviewed })
const reasonOf = (files: Record<string, string>, project?: string): string | undefined =>
  refusalOf(TEST, treeOf(files, project), [TEST])
const fast = (files: readonly string[]) => Object.fromEntries(files.map((file) => [file, 0.1]))

describe("tests that the pre-push leaves to the CI", () => {
  const UNSAFE = {
    "a server on a port or a socket": [
      "apps/rum-gateway/src/availability.test.ts",
      "apps/rum-gateway/src/rum-rejection.test.ts",
      "apps/rum-gateway/src/server.test.ts",
      "apps/rum-gateway/src/transport-hardening.test.ts",
      "apps/web/src/server/web-server.test.ts",
      "packages/operations/src/remote-verification-lifecycle.test.ts",
      "packages/operations/src/testing/s3.test.ts",
      "packages/telemetry/src/collector.test.ts",
      "packages/unix-socket/src/index.test.ts",
      "scripts/release-e2e-stack.test.mts",
    ],
    "a socket only in the code under test": ["packages/operations/src/local-retention.test.ts"],
    "a signal": [
      "apps/rum-gateway/src/process.test.ts",
      "packages/operations/src/lock.test.ts",
      "packages/operations/src/pg-tools.test.ts",
      "scripts/release-e2e.test.mts",
      "scripts/release-e2e-lifecycle.test.mts",
    ],
    "a process": [
      "packages/db/src/cli/check-migrations.test.ts",
      "scripts/changeset-check.test.mts",
      "scripts/suite-baseline.test.mts",
      "scripts/suite-local.test.mts",
    ],
  }
  for (const [need, files] of Object.entries(UNSAFE)) {
    it(`leaves the real tests that need ${need}`, () => {
      for (const file of files) {
        const { chosen, left } = pushSelection([file], fast(files), checkout)
        assert.deepEqual(chosen, [], file)
        assert.match(left[0]?.reason ?? "", /^not reviewed for the pre-push/, file)
        // Adding it to the list is not enough either.
        const listed = pushSelection([file], fast(files), checkout, { reviewed: [file] })
        assert.deepEqual(listed.chosen, [], file)
        assert.match(listed.left[0]?.reason ?? "", /^(?:loads|uses) /, file)
      }
    })
  }

  it("never runs scripts/suite-report.test.mts, whatever its duration", () => {
    const file = "scripts/suite-report.test.mts"
    assert.equal(REVIEWED_TESTS.includes(file), false)
    assert.deepEqual(pushSelection([file], fast([file]), checkout).chosen, [])
  })

  it("leaves pages and components, even if they were listed and classified as functional", () => {
    for (const file of [PAGES, THEME]) {
      assert.equal(REVIEWED_TESTS.includes(file), false)
      assert.match(refusalOf(file, checkout, [file]) ?? "", /^runs in the project dom/)
      const functional = { ...checkout, projectOf: () => "functional" }
      assert.match(refusalOf(file, functional, [file]) ?? "", /^(?:loads|uses) /)
    }
  })

  it("leaves a new test until someone reviews it, even a pure one with a duration", () => {
    const { chosen, left } = select({ [TEST]: 'import { it } from "vitest"' }, [])
    assert.deepEqual(chosen, [])
    assert.match(left[0]?.reason ?? "", /^not reviewed for the pre-push/)
  })
})

describe("tests that the pre-push still runs", () => {
  it("chooses every reviewed test of this checkout", () => {
    const { chosen, left } = pushSelection(REVIEWED_TESTS, fast(REVIEWED_TESTS), checkout)
    assert.deepEqual(left, [])
    assert.deepEqual([...chosen].sort(), [...REVIEWED_TESTS].sort())
    assert.ok(chosen.length > 0)
  })

  it("chooses the functional tests among the unsafe ones of the same change", () => {
    const changed = ["apps/web/src/server/web-server.test.ts", ERASURE, THEME, PAGES, VERCEL]
    assert.deepEqual(pushSelection(changed, fast(changed), checkout).chosen, [VERCEL, ERASURE])
  })

  it("keeps the budget and the positive measurement for a reviewed test", () => {
    const pure = { [TEST]: 'import { it } from "vitest"' }
    assert.deepEqual(select(pure).chosen, [TEST])
    for (const [seconds, reason] of [
      [0, /rounded zero/],
      [10.1, /over the quick budget/],
    ] as const) {
      const { chosen, left } = select(pure, [TEST], seconds)
      assert.deepEqual(chosen, [])
      assert.match(left[0]?.reason ?? "", reason)
    }
    const unmeasured = pushSelection([TEST], {}, treeOf(pure), { reviewed: [TEST] })
    assert.match(unmeasured.left[0]?.reason ?? "", /no measured duration/)
  })
})

describe("dependencies of a reviewed test", () => {
  const behind = (source: string): Record<string, string> => ({
    [TEST]: 'import { it } from "vitest"\nimport { b } from "./b.ts"',
    "a/b.ts": 'export { c } from "./c.ts"',
    "a/c.ts": source,
  })

  it("follows what the code under test loads and says where it is", () => {
    assert.equal(reasonOf(behind("export const c = 1")), undefined)
    assert.equal(reasonOf(behind('import { connect } from "node:net"')), "loads node:net in a/c.ts")
  })

  for (const source of [
    'import net from "net"',
    'import{connect}from"node:net"',
    "import {\n  createServer,\n} from 'node:http'",
    'const a = 1; import "node:dgram"',
    'export * from "node:child_process"',
    'import { type Server, createServer } from "node:http"',
    'import type, { connect } from "node:net"',
    'const net = await import("node:net")',
    "const net = await import(`node:net`)",
    'const net = require("net")',
    'vi.mock("node:net")',
    'vi.mock("node:net", factory)',
    'vi.mock("./d.ts")',
    'vi.mock("./b.ts", () => ({ b }))',
    'vi.mock("./b.ts", { spy: false })',
    'const name = "node:child_process"',
    'import { Client } from "pg"',
    'import { Client } from /* driver */ "pg"',
    'import * as net /* sockets */ from "pg"',
    'import { missing } from "./missing.ts"',
    "const net = await import(name)",
    'const net = await import("./b.ts" + name)',
    'const net = await import(/* @vite-ignore */ "x")',
    'import net = require("net")',
    "await fetch(address)",
    "const get = globalThis.fetch",
    "new WebSocket(address)",
    "new EventSource(address)",
    "new Worker(file)",
    "server.listen(0)",
    'process.kill(pid, "SIGTERM")',
    'process.once("SIGTERM", stop)',
    "process.exit(1)",
    'process["kill"](pid)',
    "const { kill } = process",
    'process.getBuiltinModule("net")',
    "createRequire(import.meta.url)",
    'eval("1")',
    'import { Window } from "happy-dom"',
    'import { loadRenderers } from "astro:container"',
    'import { createElement } from "react"',
    'import { parse } from "parse5"',
    'import { THEME_STORAGE_KEY } from "@/theme/theme"',
    'import { createLogger } from "@portfolio/telemetry"',
    'import font from "@fontsource-variable/geist/files/geist.woff2?url"',
    'import text from "./content.json?raw"',
  ]) {
    it(`leaves to the CI: ${JSON.stringify(source)}`, () => {
      assert.match(reasonOf(behind(source)) ?? "", /^(?:loads|uses) .+ in a\/c\.ts$/s)
    })
  }

  it("accepts types, the environment and modules that open nothing", () => {
    for (const source of [
      'import type { Server } from "node:http"',
      'export type { Server } from "node:http"',
      'import type * as http from "node:http"',
      'import { readFileSync } from "node:fs"',
      "process.env.HOME",
      "process.getuid?.()",
      "process.stderr.write(line)",
      "resolve(import.meta.dirname, name)",
      "// A JSON import, like `JSON.parse`, may print what it refuses.",
      "/**\n * What a page may import\n * from the content.\n */",
    ]) {
      assert.equal(reasonOf(behind(source)), undefined, source)
    }
  })

  it("leaves to the CI a mock, which Vitest may take from a neighbour that no import names", () => {
    const files = {
      [TEST]: 'import { vi } from "vitest"\nimport "./b.ts"\nvi.mock("./b.ts", { spy: false })',
      "a/b.ts": "",
      "a/__mocks__/b.ts": 'import "node:net"',
    }
    assert.equal(reasonOf(files), `uses mock in ${TEST}`)
  })

  it("follows plain code and JSON, and no file that a plugin or a JSX runtime would read", () => {
    const loading = (file: string) => ({ [TEST]: `import "./${file}"`, [`a/${file}`]: "" })
    for (const file of ["b.ts", "b.mts", "b.js", "b.mjs", "b.json"]) {
      assert.equal(reasonOf(loading(file)), undefined, file)
    }
    for (const file of ["page.astro", "global.css", "view.tsx", "view.jsx", "addon.node"]) {
      assert.equal(reasonOf(loading(file)), `loads a/${file}, which is not plain code`)
    }
    const view = "a/view.test.tsx"
    const reason = refusalOf(view, treeOf({ [view]: "" }), [view])
    assert.equal(reason, `loads ${view}, which is not plain code`)
  })

  for (const source of [
    "// @vitest-environment happy-dom",
    "/** @jest-environment probe */",
    '// @vitest-environment-options { "url": "https://example.test" }',
    '// @jest-environment-options { "url": "https://example.test" }',
    'import { it /* @vitest-environment probe */ } from "vitest"',
    'const text = "@jest-environment probe"',
  ]) {
    it(`leaves to the CI a test that chooses its environment: ${JSON.stringify(source)}`, () => {
      const files = { [TEST]: `import { it } from "vitest"\n${source}` }
      assert.match(reasonOf(files) ?? "", /^uses @(?:vitest|jest)-environment in a\/a\.test\.ts$/)
    })
  }

  it("ignores the same words in a helper, where Vitest does not read them", () => {
    assert.equal(reasonOf(behind("// @vitest-environment probe")), undefined)
  })

  it("ends in a cycle and looks at every file of it", () => {
    const cycle = {
      [TEST]: 'import "./b.ts"',
      "a/b.ts": 'import "./c.ts"',
      "a/c.ts": 'import "./b.ts"\nimport "node:tls"',
    }
    assert.equal(reasonOf(cycle), "loads node:tls in a/c.ts")
  })

  for (const call of [
    'import.meta.glob("./plugins/*.ts")',
    'import.meta.glob("./plugins/*.ts", { eager: true })',
    'import.meta\n  .glob<Plugin>(["./plugins/*.ts"], { eager: true })',
    'import.meta["glob"]("./plugins/*.ts")',
    "const { glob } = import.meta",
  ]) {
    it(`leaves to the CI a module that only a glob of a helper reaches: ${JSON.stringify(call)}`, () => {
      const files = {
        [TEST]: 'import { plugins } from "./helper.ts"',
        "a/helper.ts": `export const plugins = ${call}`,
        "a/plugins/socket.ts": 'import { connect } from "node:net"',
      }
      assert.match(reasonOf(files) ?? "", /^uses import\.meta[^]* in a\/helper\.ts$/)
    })
  }
})

describe("file that an import without extension means", () => {
  const importing = (files: Record<string, string>) =>
    reasonOf({ [TEST]: 'import { theme } from "./theme"', ...files })
  const NET = 'import "node:net"'

  it("reads the JavaScript that Vite prefers", () => {
    for (const extension of ["mjs", "js", "mts", "ts"]) {
      const file = `a/theme.${extension}`
      assert.equal(importing({ [file]: "export const theme = 1" }), undefined, file)
      assert.equal(importing({ [file]: NET }), `loads node:net in ${file}`)
    }
    assert.equal(importing({ "a/theme/index.js": NET }), "loads node:net in a/theme/index.js")
  })

  it("refuses two files for the same name, whichever is the unsafe one", () => {
    for (const other of ["a/theme.js", "a/theme.mjs", "a/theme.tsx", "a/theme/index.ts"]) {
      assert.match(
        importing({ "a/theme.ts": "export const theme = 1", [other]: NET }) ?? "",
        /^loads \.\/theme, which can be .+ or .+, in a\/a\.test\.ts$/,
        other
      )
    }
    assert.match(importing({ "a/theme/package.json": '{"main":"x.js"}' }) ?? "", /^loads \.\/theme/)
  })

  it("does not confuse a complete name with its neighbours", () => {
    const files = { [TEST]: 'import "./theme.ts"', "a/theme.ts": "", "a/theme.ts.js": NET }
    assert.equal(reasonOf(files), undefined)
  })

  it("does not take a file beside the import for the package of the same name", () => {
    assert.equal(reasonOf({ [TEST]: 'import pg from "pg"', "a/pg.ts": "" }), `loads pg in ${TEST}`)
  })

  const onDisk = (files: Record<string, string>, work: (root: string, tree: Tree) => void) => {
    const root = mkdtempSync(join(tmpdir(), "suite-push-"))
    try {
      const setup = { [PROCESS_BLOCK]: blockOfProcesses, [EVIDENCE]: "" }
      for (const [file, source] of Object.entries({ ...setup, ...files })) {
        mkdirSync(dirname(join(root, file)), { recursive: true })
        writeFileSync(join(root, file), source)
      }
      const tree = pushTree(root, () => "functional")
      work(root, tree)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it("sees on the disk a file that Git ignores", () => {
    const files = { [TEST]: 'import "./theme"', "a/theme.ts": "", "a/theme.js": NET }
    onDisk(files, (root, tree) => {
      assert.match(refusalOf(TEST, tree, [TEST]) ?? "", /^loads \.\/theme, which can be /)
      rmSync(join(root, "a/theme.js"))
      assert.equal(refusalOf(TEST, tree, [TEST]), undefined)
    })
  })

  it("sees on the disk a snapshot that Git ignores", () => {
    const snapshot = "a/__snapshots__/a.test.ts.snap"
    onDisk({ [TEST]: "", [snapshot]: "" }, (root, tree) => {
      const reason = `has ${snapshot}, which Vitest runs before the test`
      assert.equal(refusalOf(TEST, tree, [TEST]), reason)
      rmSync(join(root, snapshot))
      assert.equal(refusalOf(TEST, tree, [TEST]), undefined)
    })
  })

  // Vite takes the first condition that it accepts, and `node` is one of them.
  it("never guesses which file the conditions of a workspace package give", () => {
    const entry = { node: "./net.ts", development: "./index.ts" }
    const files = {
      [TEST]: 'import "@portfolio/probe"',
      "packages/probe/package.json": JSON.stringify({
        name: "@portfolio/probe",
        exports: { ".": entry },
      }),
      "packages/probe/index.ts": "",
      "packages/probe/net.ts": NET,
    }
    onDisk(files, (_root, tree) => {
      assert.equal(refusalOf(TEST, tree, [TEST]), `loads @portfolio/probe in ${TEST}`)
    })
  })
})

describe("links and paths that leave the repository", () => {
  it("stops at the first link, and asks nothing about a path outside", () => {
    const files = ["a/b.ts", "a/folder/c.ts"]
    const links = ["a/link.ts", "a/linked"]
    const others = ["a/pipe.ts"]
    for (const [file, kind, asked] of [
      ["a/b.ts", "file", ["a", "a/b.ts"]],
      ["a/./folder/../b.ts", "file", ["a", "a/b.ts"]],
      ["a/folder", "folder", ["a", "a/folder"]],
      ["a/pipe.ts", "refused", ["a", "a/pipe.ts"]],
      ["a/pipe.ts/d.ts", "missing", ["a", "a/pipe.ts"]],
      ["a/none/d.ts", "missing", ["a", "a/none"]],
      ["a/b.ts/d.ts", "missing", ["a", "a/b.ts"]],
      ["a/link.ts", "refused", ["a", "a/link.ts"]],
      ["a/linked/deep/d.ts", "refused", ["a", "a/linked"]],
      ["../outside.ts", "refused", []],
      ["a/../../outside.ts", "refused", []],
      ["..", "refused", []],
      ["/outside.ts", "refused", []],
    ] as const) {
      const disk = diskOf(files, links, others)
      assert.equal(pathKind(ROOT, file, disk.stat), kind, file)
      assert.deepEqual(disk.asked, asked, file)
    }
  })

  const reason = (files: Record<string, string>, links: string[] = []) =>
    refusalOf(TEST, treeOf({ [TEST]: "", ...files }, "functional", links), [TEST])

  it("reads neither a test nor a setup that is a link", () => {
    for (const file of [TEST, ...SETUP]) {
      assert.equal(reason({}, [file]), `needs ${file}, which is a link or is missing`)
    }
    assert.equal(reason({}, ["a"]), `needs ${TEST}, which is a link or is missing`)
  })

  for (const [name, link] of [
    ["./b.ts", "a/b.ts"],
    ["./data.json", "a/data.json"],
    ["./folder/c.ts", "a/folder"],
    ["./theme", "a/theme.js"],
    ["./theme", "a/theme"],
    ["../outside/c.ts", "outside"],
  ] as const) {
    it(`leaves to the CI ${name} when ${link} is a link`, () => {
      const files = { [TEST]: `import "${name}"`, "a/theme.ts": "" }
      const refused = `loads ${name}, which is a link or leaves the repository, in ${TEST}`
      assert.equal(reason(files, [link]), refused)
    })
  }

  it("leaves to the CI an import that leaves the repository, even to come back", () => {
    for (const name of ["../../outside.ts", "../../outside.json", "../../repository/a/b.ts"]) {
      const refused = `loads ${name}, which is a link or leaves the repository, in ${TEST}`
      assert.equal(reason({ [TEST]: `import "${name}"` }), refused)
    }
  })

  it("keeps a test when the link is not among the files that it reaches", () => {
    const files = { [TEST]: 'import "./b.ts"', "a/b.ts": "" }
    assert.equal(reason(files, ["a/other.ts", "elsewhere"]), undefined)
  })
})

describe("snapshot that Vitest runs before a test, even one that compares nothing", () => {
  const SNAPSHOT = "a/__snapshots__/a.test.ts.snap"
  const pure = { [TEST]: 'import { it } from "vitest"' }

  for (const [what, files, links, others] of [
    ["a file", { [SNAPSHOT]: "" }, [], []],
    ["a link", {}, [SNAPSHOT], []],
    ["in a folder that is a link", {}, ["a/__snapshots__"], []],
    ["a folder", { [`${SNAPSHOT}/other`]: "" }, [], []],
    ["neither a file nor a folder", {}, [], [SNAPSHOT]],
  ] as const) {
    it(`leaves the test to the CI, without reading it, when it is ${what}`, () => {
      const tree = treeOf({ ...pure, ...files }, "functional", links, others)
      const source = (file: string): string => {
        assert.notEqual(file, SNAPSHOT)
        return tree.source(file)
      }
      const reason = `has ${SNAPSHOT}, which Vitest runs before the test`
      assert.equal(refusalOf(TEST, { ...tree, source }, [TEST]), reason)
    })
  }

  it("keeps a test without one, whatever its neighbours have", () => {
    for (const file of [
      "a/__snapshots__/b.test.ts.snap",
      "a/__snapshots__/a.test.ts.snap.old",
      "a/a.test.ts.snap",
      "__snapshots__/a.test.ts.snap",
      // Nothing can be inside of a file.
      "a/__snapshots__",
    ]) {
      assert.equal(reasonOf({ ...pure, [file]: "" }), undefined, file)
    }
  })
})

describe("test that loads another test", () => {
  for (const [name, other] of [
    ["./other.test.ts", "a/other.test.ts"],
    ["./other.test", "a/other.test.ts"],
    ["./other.spec.mts", "a/other.spec.mts"],
  ] as const) {
    it(`leaves to the CI the cases that ${name} would add`, () => {
      const cases = 'import { it } from "vitest"\nit("is a case", () => {})'
      const refused = `loads ${other}, which is another test`
      const direct = { [TEST]: `import "${name}"`, [other]: cases }
      assert.equal(reasonOf(direct), refused)
      const behind = { [TEST]: 'import "./b.ts"', "a/b.ts": `import "${name}"`, [other]: cases }
      assert.equal(reasonOf(behind), refused)
      // Each of them may be reviewed, but the cases would run twice and count for the wrong file.
      assert.equal(refusalOf(TEST, treeOf(direct), [TEST, other]), refused)
    })
  }
})

describe("setup that Vitest loads before a reviewed test", () => {
  const pure = { [TEST]: 'import { it } from "vitest"' }

  it("follows what the setup loads", () => {
    const files = { ...pure, [EVIDENCE]: 'import "./help"', "scripts/help.ts": 'import "node:net"' }
    assert.equal(reasonOf(files), "loads node:net in scripts/help.ts")
  })

  it("accepts the reviewed block of processes, and nothing else in its place", () => {
    assert.equal(reasonOf(pure), undefined)
    for (const change of ['\nimport "./help.mts"\n', "\nchildProcess.spawnSync('id')\n"]) {
      const files = {
        ...pure,
        [PROCESS_BLOCK]: blockOfProcesses + change,
        "scripts/help.mts": 'import "node:net"',
      }
      assert.equal(reasonOf(files), `loads node:child_process in ${PROCESS_BLOCK}`)
    }
    // The same text is refused anywhere else.
    const copied = { [TEST]: 'import "./b.ts"', "a/b.ts": blockOfProcesses }
    assert.equal(reasonOf(copied), "loads node:child_process in a/b.ts")
  })

  it("leaves to the CI a test of any other project", () => {
    for (const project of ["dom", "process", "tooling", "toString"]) {
      const reason = `runs in the project ${project}, and the pre-push only runs functional`
      assert.equal(reasonOf(pure, project), reason)
    }
  })
})

describe("what Vitest loads in the pre-push", () => {
  type Config = VitestProject & { test: NonNullable<VitestProject["test"]> }
  const redirectedPackage = join(ROOT, "scripts/other.mts")
  const alias = {
    "@": join(ROOT, "apps/web/src"),
    ajv: redirectedPackage,
    "@vercel/routing-utils": redirectedPackage,
  }
  const own = SETUP.map((file) => join(ROOT, file))
  const projectFor = (test: Record<string, unknown> = {}) => ({
    extends: "./other.config.ts",
    plugins: [{ name: "other" }],
    css: { postcss: "./styles" },
    resolve: { alias, conditions: ["node"] },
    test: {
      name: "functional",
      root: ROOT,
      environment: "node",
      include: ["{src,packages,apps}/**/*.test.{ts,tsx}"],
      setupFiles: own,
      snapshotSerializers: ["./scripts/serializer.mjs"],
      runner: "./scripts/runner.mjs",
      diff: "./scripts/diff.mjs",
      resolveSnapshotPath: () => "scripts/other.snap",
      snapshotEnvironment: "./scripts/other.mts",
      execArgv: ["--inspect"],
      ...test,
    },
  })
  const whole = {
    css: { postcss: "./styles" },
    resolve: { alias },
    test: {
      globalSetup: ["./scripts/global.mts"],
      resolveSnapshotPath: () => "scripts/other.snap",
      snapshotSerializers: ["./scripts/serializer.mjs"],
      runner: "./scripts/runner.mjs",
      diff: "./scripts/diff.mjs",
      snapshotEnvironment: "./scripts/other.mts",
      update: "all",
      projects: [
        projectFor(),
        projectFor({ name: "dom", extends: "./apps/web/vitest.config.ts" }),
        projectFor({ name: "db", globalSetup: ["./scripts/global.mts"] }),
      ],
    },
  }
  const pushed = (files: unknown, projectTest: Record<string, unknown> = {}) =>
    forPush(
      {
        ...whole,
        test: {
          ...whole.test,
          projects: [projectFor(projectTest), ...whole.test.projects.slice(1)],
        },
      },
      JSON.stringify(files)
    ) as PushConfig
  const approve = (files: unknown, test: Config["test"] = {}): Config => {
    const config = {
      root: ROOT,
      test: {
        include: ["{src,packages,apps}/**/*.test.{ts,tsx}"],
        exclude: ["**/node_modules/**"],
        setupFiles: own,
        ...test,
      },
    }
    for (const { plugins } of pushed(files).test.projects) {
      for (const plugin of plugins) plugin.configResolved(config)
    }
    return config
  }
  // As globFiles and filterFiles of Vitest 4.1.7 do: globs, and then any part of the path.
  const loaded = ({ root, test }: Config, filters: string[], disk: string[]): string[] =>
    disk.filter((file) => {
      const path = relative(root, join(ROOT, file))
      const matches = (globs: readonly string[] = []) =>
        globs.some((glob) => matchesGlob(path, glob))
      return (
        matches(test.include) &&
        !matches(test.exclude) &&
        filters.some((filter) => join(ROOT, file).toLowerCase().includes(filter.toLowerCase()))
      )
    })

  it("projects only the reviewed options of the functional project", () => {
    const config = pushed([ERASURE], { globalSetup: ["./scripts/global.mts"] })
    const [project] = config.test.projects
    assert.equal(Object.hasOwn(project.test, "snapshotSerializers"), false)
    assert.deepEqual(Object.keys(config).sort(), ["css", "test"])
    assert.deepEqual(Object.keys(config.test).sort(), ["projects", "update"])
    assert.equal(config.test.update, "none")
    assert.equal(config.test.projects.length, 1)
    assert.equal(project.test.name, "functional")
    assert.equal(Object.hasOwn(project, "extends"), false)
    assert.deepEqual(Object.keys(project).sort(), ["css", "plugins", "test"])
    assert.equal(Object.hasOwn(project, "resolve"), false)
    assert.deepEqual(project.test, {
      name: "functional",
      root: ROOT,
      include: ["{src,packages,apps}/**/*.test.{ts,tsx}"],
      setupFiles: own,
      globalSetup: ["./scripts/global.mts"],
    })
    const names = project.plugins.map(({ name }) => name)
    assert.deepEqual(names, ["portfolio:push-files"])
  })

  it("does not inherit an alias that redirects a package", () => {
    const config = pushed([ERASURE])
    const [project] = config.test.projects
    assert.equal(Object.hasOwn(project, "resolve"), false)
    assert.equal(Object.hasOwn(project, "alias"), false)
    assert.equal(project.test.name, "functional")
    assert.equal(forPush(whole, undefined), whole)
    assert.equal(whole.test.projects[0].resolve.alias.ajv, redirectedPackage)
    assert.equal(whole.test.projects[0].resolve.alias["@vercel/routing-utils"], redirectedPackage)
  })

  it("gives Vite a PostCSS without plugins, so that it looks for no configuration of it", () => {
    const config = pushed([ERASURE])
    for (const { css } of [config, ...config.test.projects]) {
      assert.deepEqual(css, { postcss: { plugins: [] } })
    }
  })

  it("keeps snapshot updates disabled in the protected root", () => {
    assert.equal(pushed([ERASURE]).test.update, "none")
    assert.equal(whole.test.update, "all")
  })

  it("keeps root, dir and the exact reviewed paths", () => {
    const config = approve([VERCEL, ERASURE])
    assert.equal(config.root, ROOT)
    assert.equal(config.test.dir, ROOT)
    assert.deepEqual(config.test.include, [VERCEL, ERASURE])
    assert.deepEqual(config.test.exclude, [])
    assert.deepEqual(config.test.includeSource, [])
    assert.equal(config.test.environment, "node")
    assert.equal(config.test.snapshotEnvironment, undefined)
  })

  it("refuses a selected file outside the reviewed tests or repeated", () => {
    for (const files of [[PAGES], [ERASURE, PAGES], [VERCEL, VERCEL], [ERASURE, ERASURE]]) {
      assert.throws(() => approve(files), /not reviewed|duplicate/i, JSON.stringify(files))
    }
  })

  it("changes nothing in any other command", () => {
    assert.equal(forPush(whole, undefined), whole)
    assert.equal(whole.test.update, "all")
    assert.deepEqual(whole.test.projects[0].resolve, { alias, conditions: ["node"] })
    assert.deepEqual(whole.test.projects[0].test.snapshotSerializers, ["./scripts/serializer.mjs"])
  })

  it("loads only the exact path, not a neighbour whose name contains it", () => {
    const disk = [
      ERASURE,
      `${ERASURE}.server.test.ts`,
      ERASURE.replace(/[^/]+$/, "x/$&"),
      ERASURE.replace("erasure-", "Erasure-"),
    ]
    assert.deepEqual(loaded(approve([ERASURE]), [ERASURE], disk), [ERASURE])
  })

  it("keeps the environment of Node, whatever the configuration asks for", () => {
    assert.equal(approve([ERASURE], { environment: "happy-dom" }).test.environment, "node")
  })

  it("keeps the place where Vitest looks for a snapshot", () => {
    const { test } = approve([ERASURE], { snapshotEnvironment: "./scripts/other.mts" })
    assert.equal(test.snapshotEnvironment, undefined)
  })

  it("keeps the setup checks after projecting the functional project", () => {
    const runProject = (projectTest: Record<string, unknown> = {}): Config => {
      const [project] = pushed([ERASURE], projectTest).test.projects
      const resolved: Config = { root: ROOT, test: { ...project.test } }
      for (const plugin of project.plugins) plugin.configResolved(resolved)
      return resolved
    }
    const accepted = runProject()
    assert.deepEqual(accepted.test.include, [ERASURE])
    assert.equal(accepted.test.environment, "node")
    for (const projectTest of [
      { setupFiles: [...own, join(ROOT, "scripts/other.mts")] },
      { globalSetup: ["./scripts/global.mts"] },
      { setupFiles: own.slice(1), globalSetup: own.slice(0, 1) },
      { setupFiles: [] },
    ]) {
      assert.throws(() => runProject(projectTest), /scripts\/suite-push\.mts only reviewed/)
    }
  })

  it("refuses a configuration that loads something else before the tests", () => {
    for (const test of [
      { setupFiles: [...own, join(ROOT, "scripts/other.mts")] },
      { setupFiles: own.slice(1) },
      { setupFiles: own[0] },
      { setupFiles: [...own].reverse() },
      { globalSetup: "./scripts/global.mts" },
      // A reviewed setup is not reviewed to run in the main process, before the block of processes.
      { setupFiles: own.slice(0, 1), globalSetup: own.slice(1) },
      { setupFiles: own.slice(1), globalSetup: own.slice(0, 1) },
      { setupFiles: [], globalSetup: own },
    ]) {
      assert.throws(() => approve([ERASURE], test), /scripts\/suite-push\.mts only reviewed/)
    }
    approve([ERASURE], { setupFiles: SETUP.map((file) => `./${file}`), globalSetup: [] })
  })

  it("refuses a list that is not made of plain paths", () => {
    for (const files of [
      [],
      ["a/*.test.ts"],
      ["a/[b].test.ts"],
      ["../a.test.ts"],
      [1],
      "a",
      null,
    ]) {
      assert.throws(() => approve(files), /exact paths/)
    }
  })
})

describe("what the pre-push says of a failure", () => {
  it("names the files and sends to the CI, without a command that has no protection", () => {
    const text = pushFailureText(["a/a.test.ts"], ["a/b.test.ts"])
    assert.match(text, /^a\/a\.test\.ts failed$/m)
    assert.match(text, /^a\/b\.test\.ts ran no test$/m)
    assert.match(text, /\bCI\b/)
    assert.doesNotMatch(text, /pnpm|node |--quick/)
  })
})

describe("tests with the real Vitest", () => {
  it("leave a local report, and never the one of the Product CI", () => {
    const [only = ""] = CI_ONLY_TESTS
    const units = [
      { project: "tooling", files: [only, "scripts/a.test.mts"] },
      { project: "other", files: [only] },
    ]
    const ci = { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "Product CI" }
    assert.deepEqual(reportUnits(units, ci), units)
    for (const env of [{}, { GITHUB_ACTIONS: "true" }, { ...ci, GITHUB_WORKFLOW: "Other" }]) {
      assert.deepEqual(reportUnits(units, env), [
        { project: "tooling", files: ["scripts/a.test.mts"] },
      ])
    }
    assert.deepEqual(CI_ONLY_TESTS, ["scripts/suite-push-run.test.mts"])
  })

  it("run only in the Product CI", () => {
    const ci = { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "Product CI" }
    assert.equal(inProductCi(ci), true)
    for (const env of [
      {},
      { CI: "true" },
      { GITHUB_ACTIONS: "true" },
      { ...ci, GITHUB_ACTIONS: "false" },
      { ...ci, GITHUB_WORKFLOW: "Other" },
    ]) {
      assert.equal(inProductCi(env), false, JSON.stringify(env))
    }
    const source = readFileSync(join(ROOT, "scripts/suite-push-run.test.mts"), "utf8")
    const starts = source.match(/^(?:describe|it|test|before)\b.*$/gm)
    assert.deepEqual(starts, ['describe("pre-push with the real Vitest", { skip: LOCAL }, () => {'])
  })
})

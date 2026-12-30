import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

const SCRIPTS = import.meta.dirname

// A copy, so a command that ignored its options could not change this checkout. Without PATH it
// finds neither pnpm nor Docker.
const copied = (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-release-options-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "scripts"))
  for (const name of readdirSync(SCRIPTS).filter((file) => /^(?!.*\.test\.).*\.mts$/.test(file))) {
    cpSync(join(SCRIPTS, name), join(root, "scripts", name))
  }
  for (const path of [
    "infra",
    "apps/web/package.json",
    "apps/web/measure",
    "apps/web/src",
    "apps/web/e2e",
  ]) {
    cpSync(join(SCRIPTS, "..", path), join(root, path), { recursive: true })
  }
  cpSync(join(SCRIPTS, "../package.json"), join(root, "package.json"))
  return (script: string, args: readonly string[]) =>
    spawnSync(process.execPath, [join(root, "scripts", script), ...args], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: "/nonexistent" },
    })
}

// One wrong and one repeated option of each command that takes arguments.
const COMMANDS: Record<string, readonly (readonly [readonly string[], RegExp])[]> = {
  "release-descriptor.mts": [
    [["generate", "--content", "test"], /unknown option --content/],
    [["generate", "--out", "a", "--out", "b"], /option --out is repeated/],
  ],
  "release-manifest.mts": [
    [["verify", "--content", "test"], /unknown option --content/],
    [["verify", "--manifest", "a", "--manifest", "b"], /option --manifest is repeated/],
  ],
  "release-oci.mts": [
    [["verify", "--content", "test"], /unknown option --content/],
    [["verify", "--layout", "a", "--layout", "b"], /option --layout is repeated/],
  ],
  "release-runtime.mts": [
    [["--package", "@portfolio/web", "--content", "test"], /unknown option --content/],
    [
      ["--package", "@portfolio/api", "--package", "@portfolio/web"],
      /option --package is repeated/,
    ],
  ],
  // The one that changes files unless it is told only to check.
  "release-version.mts": [
    [["--chek"], /unknown option --chek/],
    [["--check", "--check"], /option --check is repeated/],
    [["--check", "extra"], /unknown option extra/],
  ],
  "release-e2e.mts": [[["--mode", "production"], /unknown option --mode/]],
  "release-measure.mts": [
    [["real", "--content", "test"], /unknown option --content/],
    [["test", "--out", "a", "--out", "b"], /option --out is repeated/],
    [["production", "--out", "a"], /unknown option production/],
  ],
  "release-test-image.mts": [
    [["prepare", "--content", "test"], /unknown option --content/],
    [["prepare", "--state", "a", "--state", "b"], /option --state is repeated/],
    [["--mode"], /unknown option --mode/],
  ],
  "release-transfer.mts": [
    [["pack", "--content", "test"], /unknown option --content/],
    [["pack", "--out", "a", "--out", "b"], /option --out is repeated/],
  ],
}

describe("options of the release commands (CA-40)", () => {
  it("covers every release script that runs as a command", () => {
    const commands = readdirSync(SCRIPTS).filter(
      (name) =>
        /^release-(?!.*\.test\.).*\.mts$/.test(name) &&
        readFileSync(join(SCRIPTS, name), "utf8").includes("process.argv")
    )
    assert.deepEqual(commands.sort(), Object.keys(COMMANDS).sort())
  })

  // Each command with its options and its required first word.
  const VALUES: Record<string, readonly (readonly [readonly string[], readonly string[]])[]> = {
    "release-descriptor.mts": [
      [["generate"], ["out", "version", "commit", "created-at", "ci-run-ref"]],
      [["verify-build"], ["root", "descriptor", "version", "origin", "descriptor-sha256"]],
    ],
    "release-manifest.mts": [[["verify"], ["manifest", "descriptor", "intermediate"]]],
    "release-oci.mts": [[["verify"], ["layout", "manifest", "descriptor"]]],
    "release-runtime.mts": [[[], ["package", "target"]]],
    "release-measure.mts": [[["static"], ["out"]]],
    "release-test-image.mts": [[["prepare"], ["transfer", "sha256", "attempt", "state"]]],
    "release-transfer.mts": [[["pack"], ["measurement", "out"]]],
  }

  it("never take another option, or nothing, as a value", (t) => {
    const run = copied(t)
    for (const [script, commands] of Object.entries(VALUES)) {
      for (const [first, names] of commands) {
        for (const name of names) {
          const own = `--${name}`
          for (const [rest, refusal] of [
            [["--content"], `option ${own} needs a value`],
            [[own], `option ${own} needs a value`],
            [["--content", "test"], `option ${own} needs a value`],
            [[], `option ${own} needs a value`],
            [[""], `option ${own} needs a value`],
          ] as const) {
            const args = [...first, own, ...rest]
            const { status, stdout, stderr } = run(script, args)
            assert.notEqual(status, 0, `${script} ${args.join(" ")}`)
            assert.equal(stdout, "")
            assert.ok(stderr.includes(refusal), `${script} ${args.join(" ")}: ${stderr}`)
          }
        }
        const { status, stderr } = run(script, [...first, "value"])
        assert.notEqual(status, 0)
        assert.match(stderr, /unexpected argument value/)
      }
    }
  })

  it("are refused when unknown or repeated, before anything is done", (t) => {
    const run = copied(t)
    for (const [script, cases] of Object.entries(COMMANDS)) {
      for (const [args, refusal] of cases) {
        const { status, stdout, stderr } = run(script, args)
        assert.notEqual(status, 0, `${script} ${args.join(" ")}`)
        assert.equal(stdout, "", script)
        assert.match(stderr, refusal, `${script} ${args.join(" ")}`)
      }
    }
    // The command that the CI uses still works.
    assert.equal(run("release-version.mts", ["--check"]).status, 0)
  })
})

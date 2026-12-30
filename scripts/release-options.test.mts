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
  cpSync(join(SCRIPTS, "../infra"), join(root, "infra"), { recursive: true })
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

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { ConfigurationError, parseConfig, readConfig } from "../../config.mts"
import { composeSecrets, loadComposeModel, redact } from "../../release.mts"

const SENTINEL = "SENTINEL_RELEASE_123456"

const composeProject = (t: TestContext, env: string) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-release-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, "compose.json")
  const envFile = join(root, "portfolio.env")
  writeFileSync(
    file,
    JSON.stringify({
      services: {
        "web-a": { image: "x", profiles: ["slots"], environment: { VALUE: "${VALUE:?set it}" } },
      },
    })
  )
  writeFileSync(envFile, env)
  return parseConfig(
    JSON.stringify({
      dockerContext: "default",
      environmentId: "test",
      compose: {
        file,
        envFile,
        signozEnvFile: join(root, "signoz.env"),
        projectDirectory: root,
      },
    })
  )
}

describe("the rendered Compose file", () => {
  it("depends on the env-file and not on the shell of the operator, and includes every profile", async (t) => {
    const config = composeProject(t, "VALUE=from-file\n")
    process.env.VALUE = "from-shell"
    t.after(() => delete process.env.VALUE)
    const model = await loadComposeModel(config)
    assert.deepEqual(model.services["web-a"]?.environment, { VALUE: "from-file" })
  })

  it("names a missing variable, and never quotes a line that it could not read", async (t) => {
    await assert.rejects(
      () => loadComposeModel(composeProject(t, "OTHER=1\n")),
      /VALUE is not set in .*portfolio\.env/
    )
    await assert.rejects(
      () => loadComposeModel(composeProject(t, `A B=${SENTINEL}\n${SENTINEL} x\n`)),
      (error: unknown) =>
        !String(error).includes(SENTINEL) && /portfolio\.env, line 1: /.test(String(error))
    )
  })
})

describe("redaction of what the CLI prints", () => {
  const secrets = composeSecrets({
    services: {
      api: {
        environment: {
          DATABASE_URL: `postgres://api:${SENTINEL}@postgres:5432/app`,
          AUTH_SECRET: 'quo"ted$$secret',
          BETTER_AUTH_URL: "https://alfredopetri.dev.br",
          SERVICE_VERSION: "1.0.0",
        },
      },
    },
  })

  it("covers a value anywhere in an entry, also a password alone or one that JSON escapes", () => {
    const entry = {
      message: `password ${SENTINEL} refused`,
      details: { list: ['quo"ted$secret'], url: `postgres://api:${SENTINEL}@postgres:5432/app` },
      count: 1,
      none: null,
    }
    const printed = JSON.stringify(redact(entry, secrets))
    assert.equal(printed.includes(SENTINEL) || printed.includes("ted$secret"), false, printed)
    assert.match(printed, /"count":1,"none":null/)
  })

  it("covers a credential that the Compose file does not know, and keeps public values", () => {
    assert.equal(
      redact("redis://user:other@host GITHUB_TOKEN=abc https://alfredopetri.dev.br 1.0.0", secrets),
      "redis://[redacted]@host GITHUB_TOKEN=[redacted] https://alfredopetri.dev.br 1.0.0"
    )
  })
})

describe("the CLI as a program", () => {
  it("runs, and refuses a wrong call, also through a symbolic link to its directory", (t) => {
    const root = mkdtempSync(join(tmpdir(), "portfolio-cli-link-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const directory = join(import.meta.dirname, "../..")
    symlinkSync(directory, join(root, "current"))
    for (const path of [directory, join(root, "current")]) {
      const { status, stdout } = spawnSync(process.execPath, [join(path, "cli.mts"), "deploy"], {
        encoding: "utf8",
      })
      assert.deepEqual([status, JSON.parse(stdout || "{}").outcome], [2, "usage"], path)
    }
  })
})

describe("configuration of the CLI", () => {
  const minimal = { dockerContext: "default", environmentId: "production" }

  it("needs only the context and the environment, and keeps the other defaults of a group", () => {
    const config = parseConfig(
      JSON.stringify({ ...minimal, nginx: { pidFile: "/x.pid" }, timing: { alertAfterMs: 5 } })
    )
    assert.deepEqual(
      [config.nginx.pidFile, config.nginx.binary, config.nginx.cgroup, config.timing.alertAfterMs],
      ["/x.pid", "/usr/sbin/nginx", "/system.slice/nginx.service", 5]
    )
    assert.ok(config.timing.retireTimeoutMs > 0)
  })

  it("refuses anything that it would have to guess", () => {
    for (const content of [
      "{",
      "[]",
      JSON.stringify({ environmentId: "x" }),
      JSON.stringify({ ...minimal, dockerContext: "" }),
      JSON.stringify({ ...minimal, statedirectory: "/x" }),
      JSON.stringify({ ...minimal, nginx: { stagedDirs: "/x" } }),
      JSON.stringify({ ...minimal, nginx: null }),
      JSON.stringify({ ...minimal, timing: { alertAfterMs: "5" } }),
      // Names that every object inherits are not options.
      ...["toString", "constructor", "__proto__"].flatMap((name) => [
        `{"dockerContext":"default","environmentId":"x","${name}":{}}`,
        `{"dockerContext":"default","environmentId":"x","nginx":{"${name}":"/x"}}`,
      ]),
    ]) {
      assert.throws(() => parseConfig(content), ConfigurationError, content)
    }
  })

  it("refuses an empty, blank or relative value in every field, except where empty has a meaning", () => {
    const defaults = parseConfig(JSON.stringify(minimal))
    const refusal = (path: readonly string[], value: unknown) => {
      const [first = "", second] = path
      const change = second ? { [first]: { [second]: value } } : { [first]: value }
      try {
        parseConfig(JSON.stringify({ ...minimal, ...change }))
        return undefined
      } catch (error) {
        assert.ok(error instanceof ConfigurationError)
        assert.ok(error.message.startsWith(path.join(".")), error.message)
        return error.message
      }
    }
    const fields = Object.entries(defaults).flatMap(([name, value]) =>
      typeof value === "string"
        ? [[name]]
        : Object.entries(value).flatMap(([inner, entry]) =>
            typeof entry === "string" ? [[name, inner]] : []
          )
    )
    assert.ok(fields.length >= 15)
    const optional = ["cgroup", "configFile", "portfolioVirtualDir", "candidateVirtualDir"]
    for (const path of fields) {
      const name = path.at(-1) ?? ""
      assert.equal(refusal(path, "") === undefined, optional.includes(name), name)
      for (const blank of [" ", " x", "x ", "/x\n", "\t"]) assert.ok(refusal(path, blank), name)
      for (const relative of ["./x", "../x", "a/b"]) assert.ok(refusal(path, relative), name)
    }
    for (const path of [
      ["nginx", "command"],
      ["nginx", "stagedDirs"],
    ]) {
      for (const value of [[""], [" "], ["./x"]]) assert.ok(refusal(path, value), path.join("."))
    }
    assert.ok(refusal(["nginx", "stagedDirs"], ["sites"]))
    for (const name of ["dockerContext", "environmentId"]) {
      for (const value of ["a b", "-x", "a,b", "a=b"]) assert.ok(refusal([name], value), value)
      assert.equal(refusal([name], "root-less_1.x"), undefined)
    }
    // Found in PATH, and never in the current directory.
    assert.equal(refusal(["nginx", "binary"], "nginx"), undefined)
    assert.equal(refusal(["nginx", "command"], ["docker", "exec", "a/b"]), undefined)
  })

  it("refuses a main configuration path that the title of the Nginx master cannot show", () => {
    for (const configPath of ["/etc/my nginx/nginx.conf", "/etc/nginx/a\u00a0b.conf"]) {
      const content = JSON.stringify({ ...minimal, nginx: { configPath } })
      assert.throws(() => parseConfig(content), /nginx.configPath must not contain spaces/)
    }
  })

  it("refuses candidateDir as a removed option and explains where candidates live now", () => {
    for (const value of ["/var/lib/portfolio/deploy/candidate", "/"]) {
      assert.throws(
        () => parseConfig(JSON.stringify({ ...minimal, nginx: { candidateDir: value } })),
        /candidateDir.*stateDirectory/
      )
    }
  })

  it("refuses a state directory that nobody owns safely, or a file where a directory belongs", (t) => {
    const root = mkdtempSync(join(tmpdir(), "portfolio-config-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const open = join(root, "open")
    mkdirSync(join(open, "deploy", "state"), { recursive: true })
    chmodSync(open, 0o777)
    const sticky = join(root, "sticky")
    mkdirSync(join(sticky, "deploy", "state"), { recursive: true })
    chmodSync(join(sticky, "deploy"), 0o755)
    chmodSync(join(sticky, "deploy", "state"), 0o700)
    chmodSync(sticky, 0o1777)
    const loose = join(root, "loose", "state")
    mkdirSync(loose, { recursive: true })
    chmodSync(loose, 0o770)
    const common = join(root, "common")
    writeFileSync(common, "")
    const portfolio = join(root, "portfolio")
    mkdirSync(portfolio)
    chmodSync(portfolio, 0o700)
    const fine = join(root, "fine")
    mkdirSync(fine, { mode: 0o700 })
    // The default paths belong to the machine that runs the test: a CI runner has an open /opt.
    const compose = {
      file: join(root, "compose.yml"),
      envFile: join(root, "portfolio.env"),
      signozEnvFile: join(root, "signoz.env"),
      projectDirectory: portfolio,
    }
    const write = (stateDirectory: string, nginx: object = {}) => {
      const file = join(root, "deploy.json")
      writeFileSync(
        file,
        JSON.stringify({
          ...minimal,
          stateDirectory,
          compose,
          nginx: { portfolioDir: portfolio, ...nginx },
        }),
        { mode: 0o600 }
      )
      return readConfig(file)
    }
    for (const stateDirectory of [
      open,
      join(open, "deploy", "state"),
      join(common, "state"),
      loose,
      join(loose, "child"),
    ]) {
      assert.throws(
        () => write(stateDirectory),
        (error: unknown) =>
          error instanceof ConfigurationError && /stateDirectory/.test(error.message),
        stateDirectory
      )
    }
    for (const nginx of [
      { portfolioDir: common },
      { stagedDirs: [common] },
      { configPath: portfolio },
    ]) {
      assert.throws(
        () => write(join(fine, "state"), nginx),
        (error: unknown) =>
          error instanceof ConfigurationError &&
          /must be a directory|must be a file/.test(error.message),
        JSON.stringify(nginx)
      )
    }
    assert.equal(write(join(fine, "state")).stateDirectory, join(fine, "state"))
    assert.equal(
      write(join(sticky, "deploy", "state")).stateDirectory,
      join(sticky, "deploy", "state")
    )
    // The CLI answers 2 for a file where it expects its state directory, without touching it.
    const cliConfig = join(root, "cli.json")
    writeFileSync(
      cliConfig,
      JSON.stringify({ ...minimal, stateDirectory: common, nginx: { portfolioDir: portfolio } }),
      { mode: 0o600 }
    )
    const cli = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "../..", "cli.mts"), "--config", cliConfig, "status"],
      { encoding: "utf8" }
    )
    assert.equal(cli.status, 2, cli.stderr)
    assert.equal(readFileSync(common, "utf8"), "")
  })
})

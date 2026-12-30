import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import {
  FIXTURE_ENV,
  PRODUCTION_COMPOSE,
  ROOT,
  productionReferences,
} from "../../../compose/test/helpers/compose.mts"
import { COMPOSE_SERVICES } from "../../compose-spec.mts"
import { parseConfig } from "../../config.mts"
import { parseEnvFile } from "../../env-files.mts"
import {
  composeSecrets,
  envFileSecrets,
  loadComposeModel,
  redact,
  releaseSpec,
} from "../../release.mts"
import { SERVICES, StateStore } from "../../state.mts"

process.umask(0o022)

const SENTINEL = "SENTINEL_SIGNOZ_123456"
const DIGEST = `sha256:${"1".repeat(64)}`
// What the operator copies from signoz.env.example; the images stay in portfolio.env.
const IN_SIGNOZ_ENV = /^SIGNOZ_(METADATA|CLICKHOUSE)_(USER|PASSWORD)$/
const lines = (values: Readonly<Record<string, string>>): string =>
  Object.entries(values)
    .map(([key, value]) => `${key}=${value}\n`)
    .join("")
const portfolioEnv = Object.fromEntries(
  Object.entries(FIXTURE_ENV).filter(([key]) => !IN_SIGNOZ_ENV.test(key))
)
const signozEnv = Object.fromEntries(
  Object.keys(FIXTURE_ENV)
    .filter((key) => IN_SIGNOZ_ENV.test(key))
    .map((key) => [key, `${SENTINEL}_${key}`])
)

// The real Compose file of production with the two files of the host. Null leaves a file out.
const host = (
  t: TestContext,
  portfolio: string | Buffer | null = lines(portfolioEnv),
  signoz: string | Buffer | null = lines(signozEnv),
  file = PRODUCTION_COMPOSE
) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-env-files-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const envFile = join(root, "portfolio.env")
  const signozEnvFile = join(root, "signoz.env")
  if (portfolio !== null) writeFileSync(envFile, portfolio, { mode: 0o600 })
  if (signoz !== null) writeFileSync(signozEnvFile, signoz, { mode: 0o600 })
  const given = {
    dockerContext: "none",
    environmentId: "test",
    compose: { file, projectDirectory: root, envFile, signozEnvFile },
  }
  return { root, envFile, signozEnvFile, given, config: parseConfig(JSON.stringify(given)) }
}

const small = (t: TestContext, portfolio: string | Buffer, signoz: string | Buffer | null) => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-env-compose-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, "compose.json")
  const environment = { X: "${X-unset}", Y: "${Y-unset}" }
  writeFileSync(file, JSON.stringify({ services: { s: { image: "x", environment } } }))
  return host(t, portfolio, signoz, file).config
}
const environmentOf = async (config: ReturnType<typeof small>) =>
  (await loadComposeModel(config)).services.s?.environment

// The whole CLI. Its Docker client only renders the Compose file, which needs no daemon.
const run = (t: TestContext, h: ReturnType<typeof host>, args: readonly string[]) => {
  const programs = join(h.root, "programs")
  const real = (process.env.PATH ?? "")
    .split(delimiter)
    .map((entry) => join(entry, "docker"))
    .find((path) => spawnSync(path, ["compose", "version"]).status === 0)
  assert.ok(real)
  mkdirSync(programs)
  mkdirSync(join(h.root, "nginx"))
  writeFileSync(
    join(programs, "docker"),
    `#!/bin/sh\ncase "$*" in *' config --format json') exec ${real} "$@";; esac\necho "the daemon quotes ${signozEnv.SIGNOZ_METADATA_PASSWORD}" >&2\nexit 1\n`,
    { mode: 0o755 }
  )
  const file = join(h.root, "deploy.json")
  const own = join(h.root, "compose.yml")
  writeFileSync(own, readFileSync(PRODUCTION_COMPOSE), { mode: 0o644 })
  writeFileSync(
    file,
    JSON.stringify({
      ...h.given,
      stateDirectory: join(h.root, "state"),
      compose: { ...h.given.compose, file: own },
      nginx: {
        portfolioDir: join(h.root, "nginx"),
        configPath: join(h.root, "nginx.conf"),
        pidFile: join(h.root, "nginx.pid"),
        stagedDirs: [],
      },
    }),
    { mode: 0o600 }
  )
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../../cli.mts"), "--config", file, ...args],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${programs}${delimiter}${process.env.PATH ?? ""}` },
    }
  )
  const state = join(h.root, "state")
  const written = existsSync(state)
    ? readdirSync(state, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
        .join("\n")
    : ""
  assert.equal(`${stdout}${stderr}${written}`.includes(SENTINEL), false, "a secret was written")
  const out = JSON.parse(stdout) as { error?: { code: string; message: string } }
  return { status, error: out.error, stdout, stderr }
}

describe("the variables of the production Compose file", () => {
  for (const [args, reached] of [
    [["init"], "nginx_unobservable"],
    [["promote", "web", DIGEST], "state_missing"],
    [["rollback", "web"], "state_missing"],
  ] as const) {
    it(`${args[0]} renders it with the SigNoz ones only in signoz.env`, (t) => {
      const { status, error, stderr } = run(t, host(t), args)
      // It stops later, because there is no state, no Nginx and no daemon here.
      assert.deepEqual([status, error?.code], [1, reached], `${JSON.stringify(error)}${stderr}`)
      assert.doesNotMatch(stderr, /compose-unavailable/)
    })
  }

  it("names what is missing and where it was looked for, and lets a repair go on", (t) => {
    const missing = Object.keys(signozEnv).join("|")
    const without = host(t, undefined, null)
    const { status, error } = run(t, without, ["promote", "web", DIGEST])
    assert.deepEqual([status, error?.code], [2, "compose_unavailable"])
    assert.match(
      error?.message ?? "",
      new RegExp(
        `: (${missing}) is not set in ${without.envFile} nor in ${without.signozEnvFile}, which does not exist$`
      )
    )
    const partial = host(
      t,
      undefined,
      lines(signozEnv).replace(/^SIGNOZ_METADATA_PASSWORD=.*\n/m, "")
    )
    const refused = run(t, partial, ["rollback", "web"])
    assert.match(
      refused.error?.message ?? "",
      new RegExp(
        `: SIGNOZ_METADATA_PASSWORD is not set in ${partial.envFile} nor in ${partial.signozEnvFile}$`
      )
    )
    const status3 = run(t, host(t, undefined, null), ["status"])
    assert.equal(status3.status, 3, status3.stderr)
    assert.match(status3.stderr, /compose-unavailable/)
  })

  it("does not need signoz.env when portfolio.env has everything, and always needs portfolio.env", async (t) => {
    const complete = host(t, lines({ ...portfolioEnv, ...signozEnv }), null)
    assert.ok((await loadComposeModel(complete.config)).services["web-a"])
    const absent = host(t, null)
    await assert.rejects(
      () => loadComposeModel(absent.config),
      new RegExp(`${absent.envFile} does not exist`)
    )
  })

  it("gives no variable of SigNoz to a slot or to the worker, and knows its secrets", async (t) => {
    const { config } = host(t)
    const model = await loadComposeModel(config)
    assert.ok(JSON.stringify(model).includes(SENTINEL), "the SigNoz services have them")
    for (const service of SERVICES) {
      for (const slot of ["a", "b"] as const) {
        const spec = releaseSpec(model, { service, slot, digest: DIGEST }, undefined)
        assert.equal(JSON.stringify(spec).includes(SENTINEL), false, `${service} ${slot}`)
        const names = Object.keys(spec.env ?? {})
        assert.deepEqual(
          names.filter((name) => /SIGNOZ|CLICKHOUSE/.test(name)),
          [],
          `${service} ${slot}`
        )
      }
    }
    const password = signozEnv.SIGNOZ_METADATA_PASSWORD ?? ""
    const secrets = envFileSecrets(config)
    assert.equal(redact(`x ${password} y`, secrets), "x [redacted] y")
    assert.deepEqual(composeSecrets({ services: {} }, secrets), secrets)
  })

  it("does not print a secret that Docker quotes while the Compose file cannot be rendered", async (t) => {
    const h = host(t, undefined, lines(signozEnv).replace(/^SIGNOZ_CLICKHOUSE_USER=.*\n/m, ""))
    const store = new StateStore({ directory: join(h.root, "state") })
    await store.ensureService("worker", {
      activeSlot: "a",
      activeDigest: DIGEST,
      activeContainerId: "worker-container",
    })
    const { status, stdout, stderr } = run(t, h, ["status"])
    assert.equal(status, 3, stderr)
    assert.match(stderr, /compose-unavailable/)
    assert.match(stdout, /the daemon quotes \[redacted\]/)
  })
})

describe("the host files are read as the units read them", () => {
  it("lets signoz.env win, also with an empty value, whatever the shell of the operator says", async (t) => {
    process.env.X = "shell"
    t.after(() => delete process.env.X)
    for (const [portfolio, signoz, expected] of [
      ["X=1\nY=1\n", "X=2\n", { X: "2", Y: "1" }],
      ["X=1\nY=1\n", "X=\n", { X: "", Y: "1" }],
      ["X=1\nX=3\n", null, { X: "3", Y: "unset" }],
    ] as const) {
      assert.deepEqual(await environmentOf(small(t, portfolio, signoz)), expected)
    }
  })

  // Values compared with load_env_file() of systemd 259 and with Compose 5.8.
  const ACCEPTED: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
    ["X=a", { X: "a" }],
    ["X=", { X: "" }],
    [" X = a \r", { X: "a" }],
    ["# X=$b\n\n  \n  # c\nX=a", { X: "a" }],
    ["X=a#b", { X: "a#b" }],
    ["X=#b", { X: "#b" }],
    ["X=a b  c", { X: "a b  c" }],
    ["X=a\"b'c", { X: "a\"b'c" }],
    ['X="a #b\'c"', { X: "a #b'c" }],
    ["X='a #b$Y\"c\\d' ", { X: 'a #b$Y"c\\d' }],
    ["X='${Y}'", { X: "${Y}" }],
    [
      "X=postgres://u:p@h:5432/d?a=b&c=%20;`~!*(){}[]<>|^",
      {
        X: "postgres://u:p@h:5432/d?a=b&c=%20;`~!*(){}[]<>|^",
      },
    ],
    ["X=é", { X: "é" }],
    ["X=a\nX=b", { X: "b" }],
    ["exportX=a\nX=b", { exportX: "a", X: "b" }],
  ]
  for (const [content, values] of ACCEPTED) {
    it(`accepts ${JSON.stringify(content)}, and Compose reads the same`, async (t) => {
      assert.deepEqual({ ...parseEnvFile(Buffer.from(content)).values }, values)
      assert.equal(parseEnvFile(Buffer.from(content)).refusedLine, undefined)
      const rendered = (await environmentOf(small(t, content, null))) as Record<string, string>
      assert.equal(rendered.X?.replaceAll("$$", "$"), values.X)
    })
  }

  const REFUSED: readonly (readonly [string, string])[] = [
    ["a variable that Compose would expand", "X=a$Y"],
    ["one in braces inside double quotes", 'X="a${Y}"'],
    ["$$, which Compose shortens", "X=a$$b"],
    ["a comment after a value", "X=a #b"],
    ["a comment in place of a value", "X= #b"],
    ["a comment after a quoted value", 'X="a" #b'],
    ["a backslash that systemd drops", "X=a\\b"],
    ["a backslash that Compose expands", 'X="a\\n"'],
    ["a backslash before the last quote", "X='a\\'"],
    ["a line that continues on the next one", "X=a\\\nY=b"],
    ["a value over two lines", 'X="a\nb"'],
    ["a quote that does not end", "X='a"],
    ["text after a quoted value", 'X="a"b'],
    ["an export", "export X=a"],
    ["a variable named export", "export =a"],
    ["a comment of systemd only", ";X=a"],
    ["a name without a value", "X"],
    ["a name that systemd ignores", "X.Y=a"],
    ["a separator of Compose only", "X: a"],
    ["a byte order mark", "\uFEFFX=a"],
    ["a space that is not ASCII", "X=a\u00A0"],
    ["a control character", "X=a\u0001"],
    ["a character that systemd refuses with the whole file", "X=a\uFFFE"],
    ["a carriage return inside a line", "X=a\rY=b"],
  ]
  for (const [name, content] of REFUSED) {
    it(`refuses ${name}, with the file and the line and without quoting it`, async (t) => {
      const secret = `# ok\nFIRST=1\n${content}\nPASSWORD=${SENTINEL}\n`
      assert.equal(parseEnvFile(Buffer.from(secret)).refusedLine, 3)
      for (const [config, file] of [
        [small(t, secret, null), "envFile"],
        [small(t, "Y=1\n", secret), "signozEnvFile"],
      ] as const) {
        await assert.rejects(() => loadComposeModel(config), {
          message: `${config.compose[file]}, line 3: systemd and Compose may read it differently. Use NAME=value on one line, in single quotes when the value has $, \\ or a # after a space`,
        })
        assert.deepEqual(envFileSecrets(config), [SENTINEL], "the other lines are still known")
      }
    })
  }

  it("refuses bytes that are not UTF-8, and a byte order mark that hides the first name", () => {
    assert.equal(parseEnvFile(Buffer.from([0x58, 0x3d, 0xff, 0x0a])).refusedLine, 1)
    assert.equal(parseEnvFile(Buffer.from("\uFEFFX=a\n")).refusedLine, 1)
  })
})

describe("the files that the CLI and the units read", () => {
  const units = join(ROOT, "infra/systemd")
  const unitsWithCompose = readdirSync(units)
    .filter((name) => name.endsWith(".service"))
    .map((name) => ({ name, text: readFileSync(join(units, name), "utf8") }))
    .filter(({ text }) => /^Exec\w+=.*\bcompose /m.test(text))
  const environmentFiles = (text: string) =>
    [...text.matchAll(/^EnvironmentFile=(.*)$/gm)].map(([, path]) => path)
  const { compose } = parseConfig('{"dockerContext":"default","environmentId":"x"}')
  const ofTheCli = [`-${compose.envFile}`, `-${compose.signozEnvFile}`]

  it("are the same, in the same order, as those of portfolio.service, which starts the slots", () => {
    const stack = unitsWithCompose.find(({ name }) => name === "portfolio.service")?.text ?? ""
    assert.deepEqual(environmentFiles(stack), ofTheCli)
    const commands = [...stack.matchAll(/^Exec\w+=.*\bcompose .*$/gm)].map(([line]) => line)
    // The start, the reload and the stop, and the check of the images before the first two.
    assert.equal(commands.length, 5)
    for (const command of commands) {
      assert.deepEqual(
        [...command.matchAll(/--env-file (\S+)/g)].map(([, path]) => path),
        [compose.envFile]
      )
      assert.ok(command.includes(`--project-directory ${compose.projectDirectory} `))
      assert.ok(command.includes(` -f ${compose.file} `))
    }
  })

  it("leave out only alerts.env, which no slot uses and nothing requires", () => {
    assert.ok(unitsWithCompose.length >= 8)
    const extra = new Set<string | undefined>()
    for (const { name, text } of unitsWithCompose) {
      const files = environmentFiles(text)
      assert.deepEqual(files.slice(0, 2), ofTheCli, name)
      for (const path of files.slice(2)) extra.add(path)
    }
    assert.deepEqual([...extra], ["-/etc/portfolio/alerts.env"])
    const names = [
      ...readFileSync(join(ROOT, "infra/env/alerts.env.example"), "utf8").matchAll(/^(\w+)=/gm),
    ].map(([, name]) => name ?? "")
    assert.ok(names.length > 5)
    const { services } = productionReferences()
    const slots = JSON.stringify(COMPOSE_SERVICES.map((name) => services[name]))
    for (const name of names) {
      assert.doesNotMatch(JSON.stringify(services), new RegExp(`\\$\\{${name}:?\\?`), name)
      assert.doesNotMatch(slots, new RegExp(`\\$\\{?${name}\\b`), name)
    }
  })

  it("have every variable that the Compose file requires, and no env_file of a service is required", () => {
    const { services } = productionReferences()
    const text = JSON.stringify(services)
    const required = new Set([...text.matchAll(/\$\{(\w+):?\?/g)].map(([, name]) => name ?? ""))
    assert.deepEqual([...required].sort(), Object.keys({ ...portfolioEnv, ...signozEnv }).sort())
    const example = readFileSync(join(ROOT, "infra/env/signoz.env.example"), "utf8")
    for (const name of Object.keys(signozEnv)) assert.match(example, new RegExp(`^${name}=`, "m"))
    for (const [name, service] of Object.entries(services)) {
      for (const entry of (service.env_file ?? []) as { required?: boolean }[]) {
        assert.equal(entry.required, false, name)
      }
    }
  })
})

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { describe, it } from "node:test"

import { withIsolatedImage } from "../apps/web/e2e-content/isolated-image.ts"
import {
  createReleaseDescriptor,
  serializeReleaseDescriptor,
  sha256Digest,
} from "./release-descriptor.mts"
import { prepare } from "./release-test-image.mts"

const GIVEN = {
  PORTFOLIO_E2E_MODE: "isolated",
  PORTFOLIO_E2E_NGINX_PORT: "45123",
  PORTFOLIO_E2E_BASE_URL: "https://127.0.0.1:45123",
}

// What Playwright does with the fixture of an option: the context and the page come only after it
// gives the address. Here they are a list, and nothing is opened.
const openWith = async (env: Readonly<Record<string, string | undefined>>) => {
  const opened: string[] = []
  const error = await withIsolatedImage(env)({}, (address) => {
    opened.push(address)
    return Promise.resolve()
  }).then(
    () => undefined,
    (reason: unknown) => reason
  )
  return { opened, error }
}

describe("address of the image with test content (CA-40)", () => {
  it("is the one of the harness, with any port that a server can have", async () => {
    for (const port of ["1", "443", "8443", "45123", "65535"]) {
      const address = `https://127.0.0.1:${port}`
      const { opened, error } = await openWith({
        ...GIVEN,
        PORTFOLIO_E2E_NGINX_PORT: port,
        PORTFOLIO_E2E_BASE_URL: address,
      })
      assert.equal(error, undefined, port)
      assert.deepEqual(opened, [address])
    }
  })

  it("opens nothing without the whole context, or with any other", async () => {
    const at = (address: string) => ({ PORTFOLIO_E2E_BASE_URL: address })
    const onPort = (port: string) => ({
      PORTFOLIO_E2E_NGINX_PORT: port,
      PORTFOLIO_E2E_BASE_URL: `https://127.0.0.1:${port}`,
    })
    const cases: Record<string, Readonly<Record<string, string | undefined>>> = {
      ...Object.fromEntries(
        Object.keys(GIVEN).flatMap((name) => [
          [`no ${name}`, { [name]: undefined }],
          [`empty ${name}`, { [name]: "" }],
        ])
      ),
      "the mode of the release": { PORTFOLIO_E2E_MODE: "production" },
      "another mode": { PORTFOLIO_E2E_MODE: "preview" },
      "a mode with a space": { PORTFOLIO_E2E_MODE: "isolated " },
      "another port": at("https://127.0.0.1:8443"),
      "no port": at("https://127.0.0.1"),
      "no encryption": at("http://127.0.0.1:45123"),
      "a name of this machine": at("https://localhost:45123"),
      "another address of this machine": at("https://127.0.0.2:45123"),
      "the short form of the address": at("https://127.1:45123"),
      "a host that starts alike": at("https://127.0.0.1.example.com:45123"),
      "another host": at("https://example.com:45123"),
      credentials: at("https://user:secret@127.0.0.1:45123"),
      "a host as credentials": at("https://127.0.0.1:45123@example.com"),
      "a final slash": at("https://127.0.0.1:45123/"),
      "a path": at("https://127.0.0.1:45123/admin"),
      "a query": at("https://127.0.0.1:45123?a=1"),
      "a fragment": at("https://127.0.0.1:45123#a"),
      "a space": at(" https://127.0.0.1:45123"),
      "a line break": at("https://127.0.0.1:45123\n"),
      "port 0": onPort("0"),
      "a port with a zero before": onPort("08443"),
      "a port above the last": onPort("65536"),
      "a negative port": onPort("-1"),
      "a port that is not a number": onPort("https"),
      "a port with a path": onPort("45123/admin"),
      "a port with a line break": onPort("45123\n"),
    }
    assert.deepEqual((await openWith({})).opened, [])
    for (const [name, change] of Object.entries(cases)) {
      const { opened, error } = await openWith({ ...GIVEN, ...change })
      assert.deepEqual(opened, [], name)
      assert.ok(error instanceof Error, name)
      assert.match(error.message, /pnpm test:test-image/, name)
      // What was given may have a password.
      assert.doesNotMatch(error.message, /secret|example\.com|45123/, name)
    }
  })
})

describe("preparation of the image with test content (CA-40)", () => {
  const ALL = { transfer: "/transfer", sha256: "sha256:a", attempt: "1", state: "/state.json" }
  const prepareWith = async (args: Partial<Record<keyof typeof ALL, string>>) => {
    const done: string[] = []
    const does =
      <T,>(name: string, value: T) =>
      () => {
        done.push(name)
        return value
      }
    const given = new Map(Object.entries(args).filter(([, value]) => value !== undefined))
    const error = await prepare(given, {
      producer: does("producer", {} as never),
      receive: does(
        "receive",
        Promise.resolve({ state: { images: {} }, descriptorText: "{}", realSha256: "b" } as never)
      ),
      build: does("build", "sha256:c"),
      write: does("write", undefined),
    }).then(
      () => undefined,
      (reason: unknown) => reason
    )
    return { done, error }
  }

  it("loads and builds nothing before every option is there", async () => {
    for (const name of ["state", "transfer", "sha256", "attempt"] as const) {
      for (const value of [undefined, ""]) {
        const { done, error } = await prepareWith({ ...ALL, [name]: value })
        assert.deepEqual(done, [], `${name} ${JSON.stringify(value)}`)
        assert.ok(error instanceof Error)
        assert.equal(error.message, `--${name} is required`)
      }
    }
  })

  it("receives, builds and only then writes, with all of them", async () => {
    const { done, error } = await prepareWith(ALL)
    assert.equal(error, undefined)
    assert.deepEqual(done, ["producer", "receive", "build", "write"])
  })

  it("does not take the failure of the build for one of the transfer", async () => {
    const failure = new Error("the build failed at its own step")
    const error: unknown = await prepare(new Map(Object.entries(ALL)), {
      producer: () => ({}) as never,
      receive: () => Promise.resolve({ state: { images: {} }, descriptorText: "{}" } as never),
      build: () => {
        throw failure
      },
      write: () => {},
    }).then(
      () => undefined,
      (reason: unknown) => reason
    )
    assert.equal(error, failure)
  })

  // The real command, in a copy without packages. Git is two answers, and anything else that it would start
  // or connect is refused and written down. Node refuses it too, as well as any file out of the folder of the
  // test, so nothing starts even if the first refusal fails.
  it("ends with one fixed line when it refuses a transfer, and never reaches Docker", (t) => {
    const secret = "SENTINEL-b05c3e"
    const root = realpathSync(mkdtempSync(join(tmpdir(), "portfolio-prepare-")))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const repository = join(root, "repository")
    // Only what Node loads as code, and the manifests: no link, and nothing else that the folders may have.
    const isSource = (path: string) => {
      const found = lstatSync(path)
      if (found.isDirectory()) return basename(path) !== "node_modules"
      return found.isFile() && /^(?:package\.json|.+\.(?:ts|mts|mjs))$/.test(basename(path))
    }
    for (const path of [
      "scripts",
      "infra",
      "apps/web/measure",
      "apps/web/src",
      "apps/web/package.json",
      "package.json",
    ]) {
      cpSync(resolve(import.meta.dirname, "..", path), join(repository, path), {
        ...{ recursive: true, filter: isSource },
      })
    }
    const [commit, tree] = ["a".repeat(40), "b".repeat(40)]
    const env = {
      // Without one, the system looks for a program in places of its own. This folder does not exist.
      PATH: join(root, "nowhere"),
      ...{ HOME: root, PORTFOLIO_DOCKER_CONTEXT: "stand-in" },
      ...{ GITHUB_REPOSITORY: "owner/project", GITHUB_SHA: commit },
      ...{ GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2" },
    }

    const [guard, breach] = [join(root, "guard.cjs"), join(root, "breach")]
    const revisions = { HEAD: commit, "HEAD^{tree}": tree }
    writeFileSync(
      guard,
      `const [cp, net, fs, path] = ["child_process", "net", "fs", "path"].map((name) => require("node:" + name))
const refuse = (what) => { fs.appendFileSync(${JSON.stringify(breach)}, what + "\\n"); throw new Error("not in this test") }
const revisions = new Map(Object.entries(${JSON.stringify(revisions)}))
const isGit = (name, file, args, options) =>
  name === "execFileSync" && file === "git" && options?.cwd === ${JSON.stringify(repository)} &&
  args.length === 2 && args[0] === "rev-parse" && revisions.has(args[1])
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  cp[name] = (file, args, options) => {
    if (!isGit(name, file, args, options)) return refuse(path.basename(String(file)))
    const answer = revisions.get(args[1])
    revisions.delete(args[1])
    return answer + "\\n"
  }
}
net.Server.prototype.listen = () => refuse("listen")
net.Socket.prototype.connect = () => refuse("connect")
require("node:module").syncBuiltinESMExports()
`
    )
    const start = (args: readonly string[], preload: readonly string[] = ["--require", guard]) => {
      const limits = ["--permission", `--allow-fs-read=${root}/*`, `--allow-fs-write=${root}/*`]
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [...limits, ...preload, ...args],
        { cwd: repository, env, encoding: "utf8", timeout: 60_000 }
      )
      const breached = existsSync(breach) ? readFileSync(breach, "utf8").trim() : ""
      rmSync(breach, { force: true })
      return { status, stdout, stderr, breached }
    }
    // Both refusals, each one by itself. Without any of them these would still start, make and reach nothing:
    // the folder of the program and of the socket does not exist, and a device has no files in it. From the
    // folder of the process, the path of the socket is short wherever the temporary folder is.
    const absent = JSON.stringify("absent/one")
    const outside = JSON.stringify("/dev/null/absent")
    for (const [action, what] of [
      [`end(cp.spawnSync(${absent}).error)`, "one"],
      [`cp.spawn(${absent}).once("error", end)`, "one"],
      [
        `net.createServer().once("error", end).listen(${absent}, () => end({ code: "listening" }))`,
        "listen",
      ],
      [`net.connect(${absent}).once("error", end)`, "connect"],
      // Only Node refuses this one.
      [`fs.readFileSync(${outside}); end({ code: "read" })`, undefined],
    ] as const) {
      const body = `import * as cp from "node:child_process"
import * as fs from "node:fs"
import * as net from "node:net"
const end = (error) => { process.stdout.write(error.code ?? error.message); process.exit() }
try { ${action} } catch (error) { end(error) }`
      const args = ["--input-type=module", "-e", body]
      const byNode = start(args, [])
      assert.deepEqual([byNode.stdout, byNode.breached], ["ERR_ACCESS_DENIED", ""], action)
      const { stdout, breached } = start(args)
      const expected = what ? ["not in this test", what] : ["ERR_ACCESS_DENIED", ""]
      assert.deepEqual([stdout, breached], expected, action)
      assert.equal(existsSync(join(repository, "absent")), false, action)
    }

    const directory = join(root, "transfer")
    mkdirSync(directory)
    const descriptor = serializeReleaseDescriptor(
      createReleaseDescriptor({
        ...{
          version: "0.4.2",
          commit: "c".repeat(40),
          publicOrigin: "https://alfredopetri.dev.br",
        },
        ...{ deploymentEnvironment: "production", createdAt: "2026-12-24T12:00:00Z" },
        ...{ migrationsHash: "d".repeat(32), ciRunRef: "github-actions:42:attempt-1" },
      })
    )
    /** The files of a transfer with the hash that its job would have published for the list. */
    const hand = (own: { list?: (list: object) => string; descriptor?: string } = {}) => {
      const texts = {
        "images.tar": "images",
        "real.json": "{}",
        "release-descriptor.json": own.descriptor ?? descriptor,
      }
      const files = Object.fromEntries(
        Object.entries(texts).map(([name, text]) => {
          writeFileSync(join(directory, name), text)
          return [name, { size: Buffer.byteLength(text), sha256: sha256Digest(text) }]
        })
      )
      const image = (fill: string) => ({ id: sha256Digest(fill), digest: sha256Digest(`${fill}!`) })
      const list = {
        version: 1,
        producer: { repository: "owner/project", runId: "42", attempt: 1, commit, tree },
        descriptorSha256: sha256Digest(texts["release-descriptor.json"]),
        webDigest: sha256Digest("web"),
        images: { api: image("a"), worker: image("w"), "rum-gateway": image("r") },
        files,
      }
      const text = own.list?.(list) ?? JSON.stringify(list)
      writeFileSync(join(directory, "transfer.json"), text)
      return sha256Digest(text)
    }
    const state = join(root, "state.json")
    const run = (sha256: string, from = directory, attempt = "1") =>
      start([
        ...["scripts/release-test-image.mts", "prepare", "--transfer", from, "--sha256", sha256],
        ...["--attempt", attempt, "--state", state],
      ])

    // A good one of an older attempt goes on until Docker, which is as far as this test lets it go.
    const good = run(hand())
    assert.deepEqual(good, {
      ...{ status: 1, stdout: "", breached: "docker" },
      stderr: "Docker could not run for the images of the transfer\n",
    })
    const form = "the transfer has a list of another form"
    const read = "the files of the transfer cannot be read"
    const cases: [name: string, () => ReturnType<typeof run>, said: string][] = [
      [
        "another token",
        () => run(hand({ list: () => `{ "${secret}": ${secret} }` })),
        "the transfer is not JSON",
      ],
      [
        "truncated with a command",
        () => run(hand({ list: () => `{ "${secret}\n::error::${secret}` })),
        "the transfer is not JSON",
      ],
      ["nothing", () => run(hand({ list: () => "null" })), form],
      [
        "an option in the place of an ID",
        () =>
          run(
            hand({
              list: (list) => JSON.stringify(list).replace(sha256Digest("a"), `--format=${secret}`),
            })
          ),
        form,
      ],
      ["another attempt", () => run(hand(), directory, "3"), "the transfer is of another attempt"],
      [
        "one more field of the descriptor",
        () => run(hand({ descriptor: descriptor.replace("{", `{ "${secret}": 1,`) })),
        "the transfer has a descriptor that is not one",
      ],
      [
        "another hash",
        () => run(sha256Digest(secret)),
        "the transfer is not the one that the images job made",
      ],
      ["no folder", () => run(hand(), join(root, secret)), read],
      [
        "a folder in the place of a file",
        () => {
          const sha256 = hand()
          rmSync(join(directory, "images.tar"))
          mkdirSync(join(directory, "images.tar"))
          return run(sha256)
        },
        read,
      ],
    ]
    for (const [name, refuse, said] of cases) {
      const { status, stdout, stderr, breached } = refuse()
      assert.deepEqual([status, stdout, breached], [1, "", ""], name)
      // Without writing here what it said, if it is not this.
      assert.ok(stderr === `${said}\n`, `${name}: another text`)
      assert.equal(existsSync(state), false, name)
    }
    // What is wrong with the command itself is still told as before.
    const { status, stderr } = start(["scripts/release-test-image.mts", "prepare"])
    assert.equal(status, 1)
    assert.match(stderr, /Error: --sha256 is required\n/)
  })
})

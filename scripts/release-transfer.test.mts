import assert from "node:assert/strict"
import childProcess, {
  spawnSync,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
} from "node:child_process"
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"
import { isDeepStrictEqual } from "node:util"

import type { Producer } from "./measurement.mts"
import { createReleaseDescriptor, sha256Digest } from "./release-descriptor.mts"
import type { ImageState } from "./release-e2e-stack.mts"
import { packTransfer, receiveTransfer, TransferError } from "./release-transfer.mts"

const digest = (fill: string) => `sha256:${fill.repeat(64)}`
const RUN: Producer = {
  repository: "owner/project",
  runId: "42",
  attempt: 1,
  commit: "a".repeat(40),
  tree: "b".repeat(40),
}
const STATE: ImageState = {
  descriptor: createReleaseDescriptor({
    version: "0.4.2",
    commit: "c".repeat(40),
    publicOrigin: "https://alfredopetri.dev.br",
    deploymentEnvironment: "production",
    createdAt: "2026-12-24T12:00:00Z",
    migrationsHash: "d".repeat(32),
    ciRunRef: "github-actions:owner/project:42:attempt-1",
  }),
  images: {
    web: digest("1"),
    api: digest("2"),
    worker: digest("3"),
    "rum-gateway": digest("4"),
    operations: digest("5"),
  },
  digests: {
    web: digest("a"),
    api: digest("b"),
    worker: digest("c"),
    "rum-gateway": digest("d"),
    operations: digest("e"),
  },
}

type Answer = Partial<SpawnSyncReturns<string>>
type Command = "save" | "load" | "inspect"

const LAUNCHERS = [
  ...(["spawn", "spawnSync", "exec", "execSync"] as const),
  ...(["execFile", "execFileSync", "fork"] as const),
]
/** The option and the limit of time that each command has. */
const COMMANDS: Record<Command, readonly [option: string, timeout: number | undefined]> = {
  save: ["--output", 300_000],
  load: ["--input", 300_000],
  inspect: ["--format", undefined],
}
/** The images that the second job needs, which are the only ones that a command may name. */
const IDS = [digest("2"), digest("3"), digest("4")]
const isCommand = (value: string): value is Command => Object.hasOwn(COMMANDS, value)

// Docker is a function of this process, and keeps the images as a list: the archive is that list, and
// loading reads it. No test here starts a program, not even one that stands for Docker.
const setup = (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-transfer-"))
  // There is no such folder, so nothing would be found there either.
  const nowhere = join(root, "nowhere")
  const out = join(root, "transfer")
  const archive = join(out, "images.tar")
  const images: string[] = []
  const calls: string[][] = []
  const unexpected: string[] = []
  const isExpected: Record<Command, (values: readonly string[]) => boolean> = {
    save: (values) => isDeepStrictEqual(values, [archive, ...IDS]),
    load: (values) => isDeepStrictEqual(values, [archive]),
    inspect: (values) => IDS.some((id) => isDeepStrictEqual(values, ["{{.Id}}", id])),
  }
  // Only after what is above, and never with a path that a call gave.
  const docker: Record<Command, (values: readonly string[]) => Answer> = {
    save: () => {
      writeFileSync(archive, IDS.map((id) => `${id}\n`).join(""))
      return {}
    },
    load: () => {
      images.push(...readFileSync(archive, "utf8").trim().split("\n"))
      return {}
    },
    inspect: ([, id = ""]) => (images.includes(id) ? { stdout: `${id}\n` } : { status: 1 }),
  }
  const refuse = (what: string): never => {
    unexpected.push(what)
    throw new Error("not in this test")
  }
  const answer = (
    file: string,
    args: readonly string[] = [],
    { env, timeout }: SpawnSyncOptions = {}
  ): SpawnSyncReturns<string> => {
    const [flag, context, group, command = "", option, ...values] = args
    const isKnown =
      isCommand(command) &&
      isDeepStrictEqual(
        [file, flag, context, group, option, timeout],
        ["docker", "--context", "stand-in", "image", ...COMMANDS[command]]
      ) &&
      env?.PATH === nowhere &&
      !("DOCKER_HOST" in env) &&
      !("DOCKER_CONTEXT" in env) &&
      isExpected[command](values)
    if (!isKnown) return refuse([file, ...args].join(" "))
    calls.push(args.slice(2))
    return {
      ...{ pid: 0, output: [], stdout: "", stderr: "", status: 0, signal: null },
      ...docker[command](values),
    }
  }

  const real = Object.fromEntries(LAUNCHERS.map((name) => [name, childProcess[name]]))
  const given = ["PATH", "PORTFOLIO_DOCKER_CONTEXT"].map(
    (name) => [name, process.env[name]] as const
  )
  t.after(() => {
    Object.assign(childProcess, real)
    syncBuiltinESMExports()
    for (const [name, value] of given) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
    // The code that is tested may catch the refusal, so it is told here too.
    assert.deepEqual(unexpected, [])
  })
  process.env.PATH = nowhere
  process.env.PORTFOLIO_DOCKER_CONTEXT = "stand-in"
  for (const name of LAUNCHERS) {
    Object.assign(childProcess, { [name]: (file: unknown) => refuse(`${name} ${String(file)}`) })
  }
  Object.assign(childProcess, { spawnSync: answer })
  syncBuiltinESMExports()
  // What an import of it calls, as the code that is tested has.
  assert.equal(spawnSync, answer)

  const measurement = join(root, "measurement.json")
  writeFileSync(measurement, '{"real":true}\n')
  return {
    ...{ root, out, docker, images, calls },
    pack: (state = STATE, producer = RUN) => packTransfer({ state, measurement, out, producer }),
    receive: (sha256: string, { directory = out, attempt = "1", current = RUN } = {}) =>
      receiveTransfer({ directory, sha256, attempt, current }),
  }
}

describe("images handed to the job of the test image (CA-40)", () => {
  it("arrive with their IDs, the descriptor and the measurement of the real web", async (t) => {
    const { out, pack, receive, images, calls } = setup(t)
    const { sha256 } = await pack()
    const { state, descriptorText, realSha256 } = await receive(sha256)
    assert.deepEqual(state, {
      descriptor: STATE.descriptor,
      // Neither the web of the release nor the jobs: this one builds its own web.
      images: { api: digest("2"), worker: digest("3"), "rum-gateway": digest("4") },
    })
    assert.deepEqual(JSON.parse(descriptorText), STATE.descriptor)
    assert.equal(realSha256, sha256Digest('{"real":true}\n'))
    assert.deepEqual(images, IDS)
    const archive = join(out, "images.tar")
    assert.deepEqual(calls, [
      ["image", "save", "--output", archive, ...IDS],
      ["image", "load", "--input", archive],
      ...IDS.map((id) => ["image", "inspect", "--format", "{{.Id}}", id]),
    ])
  })

  it("are taken from an older attempt when only this job runs again, and from no other", async (t) => {
    const { pack, receive } = setup(t)
    const { sha256 } = await pack()
    await receive(sha256, { current: { ...RUN, attempt: 3 } })
    await assert.rejects(
      receive(sha256, { attempt: "2", current: { ...RUN, attempt: 2 } }),
      /another attempt/
    )
  })

  it("are refused from another run, commit, tree, repository or a newer attempt", async (t) => {
    const { pack, receive, images } = setup(t)
    const { sha256 } = await pack(STATE, { ...RUN, attempt: 2 })
    await assert.rejects(receive(sha256, { attempt: "2" }), /another attempt/)
    for (const [key, value] of [
      ["repository", "other/project"],
      ["runId", "41"],
      ["commit", "e".repeat(40)],
      ["tree", "f".repeat(40)],
    ] as const) {
      const current = { ...RUN, attempt: 2, [key]: value }
      await assert.rejects(receive(sha256, { attempt: "2", current }), new RegExp(`another ${key}`))
    }
    assert.deepEqual(images, [], "nothing was loaded")
  })

  it("are refused when a file changed, is missing or is one more, before anything is loaded", async (t) => {
    const { root, out, pack, receive, images } = setup(t)
    const { sha256 } = await pack()
    const cases: [string, (directory: string) => void, RegExp][] = [
      [
        "images.tar",
        (path) => appendFileSync(join(path, "images.tar"), "x"),
        /images\.tar of the transfer changed/,
      ],
      [
        "real.json",
        (path) => writeFileSync(join(path, "real.json"), '{"real":null}\n'),
        /real\.json of the transfer changed/,
      ],
      [
        "the descriptor",
        (path) => appendFileSync(join(path, "release-descriptor.json"), " "),
        /release-descriptor\.json of the transfer changed/,
      ],
      [
        "the list",
        (path) => appendFileSync(join(path, "transfer.json"), " "),
        /not the one that the images job made/,
      ],
      ["one less", (path) => rmSync(join(path, "real.json")), /has other files/],
      ["one more", (path) => writeFileSync(join(path, "web.tar"), ""), /has other files/],
    ]
    for (const [name, change, problem] of cases) {
      const directory = join(root, `copy ${name}`)
      cpSync(out, directory, { recursive: true })
      change(directory)
      await assert.rejects(receive(sha256, { directory }), problem, name)
    }
    for (const wrong of ["", digest("0"), sha256.toUpperCase()]) {
      await assert.rejects(receive(wrong), /not the one that the images job made/)
    }
    assert.deepEqual(images, [])
  })

  it("say how many files are not theirs or are missing, and never the name of one", async (t) => {
    const secret = "SENTINEL-3e81d5"
    const { root, out, pack, receive, images } = setup(t)
    const { sha256 } = await pack()
    const one = join(root, "one")
    const messageOf = async (change: (directory: string) => void) => {
      rmSync(one, { recursive: true, force: true })
      cpSync(out, one, { recursive: true })
      change(one)
      const error: unknown = await receive(sha256, { directory: one }).then(
        () => undefined,
        (reason: unknown) => reason
      )
      assert.ok(error instanceof Error)
      assert.equal(error.cause, undefined)
      return error.message
    }
    const said = (more: number, missing: number) =>
      `the transfer has other files: ${more} more and ${missing} missing`
    const add = (name: string) => (directory: string) =>
      writeFileSync(join(directory, name), secret)
    for (const [change, message] of [
      [add(secret), said(1, 0)],
      // A name may have what a log or an annotation would obey.
      [add(`x\n::error::${secret}`), said(1, 0)],
      [(directory: string) => mkdirSync(join(directory, secret)), said(1, 0)],
      [(directory: string) => rmSync(join(directory, "real.json")), said(0, 1)],
      [
        (directory: string) => {
          for (const name of ["images.tar", "transfer.json"]) rmSync(join(directory, name))
          for (const name of [secret, `${secret}-2`, "Real.json"]) add(name)(directory)
        },
        said(3, 2),
      ],
    ] as const) {
      assert.equal(await messageOf(change), message)
    }
    assert.deepEqual(images, [], "nothing was loaded")
    await receive(sha256)
    assert.equal(images.length, 3)
  })

  // A list with the hash that its job would have published for it, whatever it says.
  const relisted = async (t: TestContext) => {
    const own = setup(t)
    await own.pack()
    type Values = Record<string, unknown>
    const list = JSON.parse(readFileSync(join(own.out, "transfer.json"), "utf8")) as Values
    own.calls.length = 0
    const receive = async (text: string, options: Parameters<typeof own.receive>[1] = {}) => {
      writeFileSync(join(own.out, "transfer.json"), text)
      return own.receive(sha256Digest(text), options)
    }
    return {
      ...{ ...own, list, receive, receiveOwn: own.receive },
      /** What it says when it refuses, and only then, before any command of Docker. */
      refusal: async (text: string, options: Parameters<typeof own.receive>[1] = {}) => {
        const error: unknown = await receive(text, options).then(
          () => undefined,
          (reason: unknown) => reason
        )
        assert.ok(error instanceof TransferError)
        assert.equal(error.cause, undefined)
        assert.deepEqual(own.calls, [], "Docker was called")
        return error.message
      },
      /** The list with another value at a place of it, or without it. */
      changed: (place: string, value?: unknown) => {
        const copy = structuredClone(list)
        const names = place.split("/")
        const last = names.pop() ?? ""
        const parent = names.reduce<Values>((values, name) => values[name] as Values, copy)
        if (value === undefined) Reflect.deleteProperty(parent, last)
        else parent[last] = value
        return JSON.stringify(copy)
      },
    }
  }
  const secret = "SENTINEL-6ad2f4"

  it("are refused by a list that is not one, before Docker and without a part of it", async (t) => {
    const { out, list, receive, receiveOwn, refusal, changed } = await relisted(t)
    for (const text of [
      `{ "${secret}": ${secret} }`,
      `{ "producer": "${secret}\n::error::${secret}`,
      secret,
      "",
    ]) {
      assert.equal(await refusal(text), "the transfer is not JSON")
    }
    // Nothing of it is read before its hash is the one that was published.
    writeFileSync(join(out, "transfer.json"), `{ ${secret}`)
    const unknown = "the transfer is not the one that the images job made"
    for (const sha256 of [digest("0"), "", secret]) {
      await assert.rejects(receiveOwn(sha256), { message: unknown })
    }
    const form = "the transfer has a list of another form"
    for (const text of ["null", "[]", "7", `"${secret}"`, "{}", JSON.stringify([list])]) {
      assert.equal(await refusal(text), form)
    }
    const [text, digests] = [
      [undefined, null, 7, "", {}, [secret]],
      [undefined, null, 7, "", secret, "a".repeat(64), `sha256:${"A".repeat(64)}`, [digest("1")]],
    ]
    const counts = [undefined, null, -1, 1.5, "1", 2 ** 53, {}]
    const records = [undefined, null, 7, secret, []]
    const places: [string, readonly unknown[]][] = [
      ["version", [undefined, null, 0, 2, "1", [1]]],
      ["producer", records],
      ...["repository", "runId", "commit", "tree"].map((name): [string, readonly unknown[]] => [
        `producer/${name}`,
        text ?? [],
      ]),
      ["producer/attempt", [...counts, 0]],
      ["descriptorSha256", digests ?? []],
      ["webDigest", digests ?? []],
      ["images", records],
      ...["api", "worker", "rum-gateway"].flatMap((name): [string, readonly unknown[]][] => [
        [`images/${name}`, records],
        // One that Docker would take for an option too.
        [`images/${name}/id`, [...(digests ?? []), `--format=${secret}`]],
        [`images/${name}/digest`, digests ?? []],
      ]),
      ["files", records],
      ...["images.tar", "real.json", "release-descriptor.json"].flatMap(
        (name): [string, readonly unknown[]][] => [
          [`files/${name}`, records],
          [`files/${name}/size`, counts],
          [`files/${name}/sha256`, digests ?? []],
        ]
      ),
      // Something more, wherever it is, is not of this form either.
      ...["", "producer/", "images/", "images/api/", "files/", "files/real.json/"].map(
        (place): [string, readonly unknown[]] => [`${place}${secret}`, [digest("1")]]
      ),
    ]
    for (const [place, values] of places) {
      for (const value of values) {
        const label = `${place} ${JSON.stringify(value)}`
        assert.equal(await refusal(changed(place, value)), form, label)
      }
    }
    // The one that was written is good all the same.
    await receive(JSON.stringify(list))
  })

  it("are only of this run, and of an attempt that there was by now", async (t) => {
    const { images, receive, refusal, changed } = await relisted(t)
    for (const key of ["repository", "runId", "commit", "tree"]) {
      assert.equal(
        await refusal(changed(`producer/${key}`, secret)),
        `the transfer is of another ${key}`
      )
    }
    const another = "the transfer is of another attempt"
    assert.equal(await refusal(changed("producer/attempt", 2), { attempt: "2" }), another)
    for (const attempt of ["2", "01", "1.0", " 1", "0", "", secret]) {
      assert.equal(await refusal(changed("producer/attempt", 1), { attempt }), another)
    }
    const current = { ...RUN, attempt: 4 }
    for (const attempt of [1, 2, 4]) {
      images.length = 0
      await receive(changed("producer/attempt", attempt), { attempt: String(attempt), current })
    }
  })

  it("are refused by a descriptor that is not one, and by a file that cannot be read", async (t) => {
    const { out, list, refusal } = await relisted(t)
    const path = join(out, "release-descriptor.json")
    const good = readFileSync(path, "utf8")
    // With its own hashes in the list, so that only what it says is wrong.
    const withDescriptor = (text: string) => {
      writeFileSync(path, text)
      const sha256 = sha256Digest(text)
      const files = {
        ...(list.files as object),
        "release-descriptor.json": { size: Buffer.byteLength(text), sha256 },
      }
      return JSON.stringify({ ...list, descriptorSha256: sha256, files })
    }
    for (const text of [
      `{ "${secret}": ${secret} }`,
      "null",
      JSON.stringify({ ...STATE.descriptor, [secret]: secret }),
      JSON.stringify({ ...STATE.descriptor, commit: secret }),
      JSON.stringify({ ...STATE.descriptor, version: undefined }),
    ]) {
      assert.equal(
        await refusal(withDescriptor(text)),
        "the transfer has a descriptor that is not one"
      )
    }
    const other = { ...list, descriptorSha256: digest("9") }
    withDescriptor(good)
    assert.equal(await refusal(JSON.stringify(other)), "the transfer has another descriptor")

    const unread = "the files of the transfer cannot be read"
    rmSync(path)
    mkdirSync(path)
    assert.equal(await refusal(JSON.stringify(list)), unread)
    const missing = { directory: join(out, secret) }
    assert.equal(await refusal(JSON.stringify(list), missing), unread)
  })

  it("say that Docker did not take them, and not what Docker said", async (t) => {
    const { list, receive, docker, images, calls } = await relisted(t)
    const text = JSON.stringify(list)
    const withDocker = async (command: "load" | "inspect", answer: Answer) => {
      const own = docker[command]
      docker[command] = () => answer
      const error: unknown = await receive(text).then(
        () => undefined,
        (reason: unknown) => reason
      )
      docker[command] = own
      assert.ok(error instanceof TransferError)
      assert.equal(error.cause, undefined)
      return error.message
    }
    const said = { status: 3, stdout: `${secret}\n`, stderr: `${secret}\n` }
    assert.equal(await withDocker("load", said), "Docker did not load the images of the transfer")
    assert.equal(
      await withDocker("inspect", said),
      "the api image is not the one that the images job built"
    )
    // One that never starts has an error and no status.
    const error = Object.assign(new Error(`spawnSync ${secret} ENOENT`), { code: "ENOENT" })
    for (const command of ["load", "inspect"] as const) {
      assert.equal(
        await withDocker(command, { error, status: null }),
        "Docker could not run for the images of the transfer"
      )
    }
    // What this job itself has wrong is still said as it is.
    images.length = 0
    await receive(text)
    process.env.PORTFOLIO_DOCKER_CONTEXT = ""
    calls.length = 0
    await assert.rejects(receive(text), /^Error: Set PORTFOLIO_DOCKER_CONTEXT to /)
    assert.deepEqual(calls, [])
  })

  it("are told in the guide in the order in which they are checked", () => {
    const guide = readFileSync(resolve(import.meta.dirname, "../aicontext/testes.md"), "utf8")
    const line = guide.split("\n").find((one) => one.includes("(../scripts/release-transfer.mts)"))
    assert.match(line ?? "", /hashes[^.]*\*\*antes\*\* do `docker load`[^.]*IDs[^.]*\*\*depois\*\*/)
  })

  it("are refused when Docker does not end with the same IDs", async (t) => {
    const { pack, receive, docker, images } = setup(t)
    const { sha256 } = await pack()
    // As a Docker that gives another ID to what it loads.
    const { load } = docker
    docker.load = (values) => {
      const answer = load(values)
      images.splice(0, images.length, ...images.map((id) => id.replaceAll("3", "9")))
      return answer
    }
    await assert.rejects(receive(sha256), /worker image is not the one that the images job built/)
    // Nor is another image that answers in its place.
    docker.load = load
    docker.inspect = () => ({ stdout: `${digest("9")}\n` })
    await assert.rejects(receive(sha256), /api image is not the one that the images job built/)
  })

  it("are not packed without a digest, or over another transfer", async (t) => {
    const { pack } = setup(t)
    const { digests, ...without } = STATE
    await assert.rejects(pack(without), /no digest of the web image/)
    await assert.rejects(
      pack({ ...STATE, digests: { ...digests, worker: undefined } }),
      /no worker image/
    )
    await pack()
    await assert.rejects(pack(), /is not empty/)
  })
})

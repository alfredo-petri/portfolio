import assert from "node:assert/strict"
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"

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

// Docker keeps the images as lines of a file: the archive is that list, and loading reads it.
const setup = (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-transfer-"))
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
PATH=/usr/bin:/bin
shift 2
echo "$*" >> ${root}/calls
case "$1 $2" in
  "image save") out=$4; shift 4; printf '%s\\n' "$@" > "$out" ;;
  "image load") cat "$4" >> ${root}/loaded ;;
  "image inspect") grep -xF "$5" ${root}/loaded ;;
esac
`
  )
  chmodSync(join(bin, "docker"), 0o755)
  writeFileSync(join(root, "loaded"), "")
  const before = { PATH: process.env.PATH, context: process.env.PORTFOLIO_DOCKER_CONTEXT }
  // Nothing else is there, so that a stand-in that does not start is not replaced by the real one.
  process.env.PATH = bin
  process.env.PORTFOLIO_DOCKER_CONTEXT = "stand-in"
  t.after(() => {
    process.env.PATH = before.PATH
    if (before.context === undefined) delete process.env.PORTFOLIO_DOCKER_CONTEXT
    else process.env.PORTFOLIO_DOCKER_CONTEXT = before.context
    rmSync(root, { recursive: true, force: true })
  })
  const measurement = join(root, "measurement.json")
  writeFileSync(measurement, '{"real":true}\n')
  const out = join(root, "transfer")
  return {
    root,
    out,
    pack: (state = STATE, producer = RUN) => packTransfer({ state, measurement, out, producer }),
    receive: (sha256: string, { directory = out, attempt = "1", current = RUN } = {}) =>
      receiveTransfer({ directory, sha256, attempt, current }),
    loaded: () => readFileSync(join(root, "loaded"), "utf8"),
  }
}

describe("images handed to the job of the test image (CA-40)", () => {
  it("arrive with their IDs, the descriptor and the measurement of the real web", async (t) => {
    const { pack, receive, loaded } = setup(t)
    const { sha256 } = await pack()
    const { state, descriptorText, realSha256 } = await receive(sha256)
    assert.deepEqual(state, {
      descriptor: STATE.descriptor,
      // Neither the web of the release nor the jobs: this one builds its own web.
      images: { api: digest("2"), worker: digest("3"), "rum-gateway": digest("4") },
    })
    assert.deepEqual(JSON.parse(descriptorText), STATE.descriptor)
    assert.equal(realSha256, sha256Digest('{"real":true}\n'))
    assert.doesNotMatch(loaded(), new RegExp(`${digest("1")}|${digest("5")}`))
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
    const { pack, receive, loaded } = setup(t)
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
    assert.equal(loaded(), "", "nothing was loaded")
  })

  it("are refused when a file changed, is missing or is one more, before anything is loaded", async (t) => {
    const { root, out, pack, receive, loaded } = setup(t)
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
    assert.equal(loaded(), "")
  })

  it("say how many files are not theirs or are missing, and never the name of one", async (t) => {
    const secret = "SENTINEL-3e81d5"
    const { root, out, pack, receive, loaded } = setup(t)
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
    assert.equal(loaded(), "", "nothing was loaded")
    await receive(sha256)
    assert.notEqual(loaded(), "")
  })

  // A list with the hash that its job would have published for it, whatever it says.
  const relisted = async (t: TestContext) => {
    const own = setup(t)
    await own.pack()
    type Values = Record<string, unknown>
    const list = JSON.parse(readFileSync(join(own.out, "transfer.json"), "utf8")) as Values
    const calls = join(own.root, "calls")
    rmSync(calls)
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
        assert.equal(existsSync(calls), false, "Docker was called")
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
    const { root, receive, refusal, changed } = await relisted(t)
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
      writeFileSync(join(root, "loaded"), "")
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
    const { root, list, receive } = await relisted(t)
    const text = JSON.stringify(list)
    const program = readFileSync(join(root, "bin/docker"), "utf8")
    const withDocker = async (body: string) => {
      writeFileSync(join(root, "bin/docker"), body)
      const error: unknown = await receive(text).then(
        () => undefined,
        (reason: unknown) => reason
      )
      assert.ok(error instanceof TransferError)
      assert.equal(error.cause, undefined)
      return error.message
    }
    const says = `echo ${secret}; echo ${secret} >&2; exit 3`
    assert.equal(
      await withDocker(`#!/bin/sh\n${says}\n`),
      "Docker did not load the images of the transfer"
    )
    assert.equal(
      await withDocker(program.replace(/grep -xF .*loaded/, says)),
      "the api image is not the one that the images job built"
    )
    // Not a program that the system has, so it never starts.
    assert.equal(process.env.PATH, join(root, "bin"))
    assert.equal(
      await withDocker(`#!/nonexistent/${secret}\n`),
      "Docker could not run for the images of the transfer"
    )
    // What this job itself has wrong is still said as it is.
    writeFileSync(join(root, "bin/docker"), program)
    writeFileSync(join(root, "loaded"), "")
    await receive(text)
    process.env.PORTFOLIO_DOCKER_CONTEXT = ""
    await assert.rejects(receive(text), /^Error: Set PORTFOLIO_DOCKER_CONTEXT to /)
  })

  it("are told in the guide in the order in which they are checked", () => {
    const guide = readFileSync(resolve(import.meta.dirname, "../aicontext/testes.md"), "utf8")
    const line = guide.split("\n").find((one) => one.includes("(../scripts/release-transfer.mts)"))
    assert.match(line ?? "", /hashes[^.]*\*\*antes\*\* do `docker load`[^.]*IDs[^.]*\*\*depois\*\*/)
  })

  it("are refused when Docker does not end with the same IDs", async (t) => {
    const { root, pack, receive } = setup(t)
    const { sha256 } = await pack()
    // As a Docker that gives another ID to what it loads.
    const program = readFileSync(join(root, "bin/docker"), "utf8")
    writeFileSync(join(root, "bin/docker"), program.replace('cat "$4"', 'sed s/3/9/g "$4"'))
    await assert.rejects(receive(sha256), /worker image is not the one that the images job built/)
    // Nor is another image that answers in its place.
    writeFileSync(
      join(root, "bin/docker"),
      program.replace(/grep -xF .*loaded/, `echo ${digest("9")}`)
    )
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

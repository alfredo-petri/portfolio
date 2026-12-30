import assert from "node:assert/strict"
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import type { Producer } from "./measurement.mts"
import { createReleaseDescriptor, sha256Digest } from "./release-descriptor.mts"
import type { ImageState } from "./release-e2e-stack.mts"
import { packTransfer, receiveTransfer } from "./release-transfer.mts"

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
  process.env.PATH = `${bin}${delimiter}${before.PATH ?? ""}`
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

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"
import { gzipSync, zstdCompressSync } from "node:zlib"

import { SavedImageError, searchSavedImage } from "../helpers/saved-image.mts"

const sha256 = (bytes: Buffer): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const blobName = (digest: string): string => `blobs/sha256/${digest.slice(7)}`

// Enough of a tar: what matters here is its bytes, which the configuration names.
const tar = (name: string, content: string): Buffer => {
  const block = (text: string) => {
    const bytes = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512)
    bytes.write(text)
    return bytes
  }
  return Buffer.concat([block(name), block(content), Buffer.alloc(1024)])
}

type Layer = { tar: Buffer; blob: Buffer }
const plain = (bytes: Buffer): Layer => ({ tar: bytes, blob: bytes })
const gzip = (bytes: Buffer): Layer => ({ tar: bytes, blob: gzipSync(bytes) })
const zstd = (bytes: Buffer): Layer => ({ tar: bytes, blob: zstdCompressSync(bytes) })

const SENTINEL = "invented-sentinel-ação"
const MARKUP = '<invented & "quoted">'
const ABSENT = "invented-absent"

const SAMPLE: Layer[] = [
  gzip(tar("app/hidden.html", `before ${SENTINEL} after`)),
  plain(tar("app/.wh.hidden.html", "")),
  zstd(tar("app/page.html", "only-in-zstd")),
  // A valid tar with no file, as a step that changes nothing leaves.
  plain(Buffer.alloc(1024)),
  gzip(tar("app/last.html", "only-in-last")),
]

const directory = (t: TestContext): string => {
  const path = mkdtempSync(join(tmpdir(), "portfolio-saved-image-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  mkdirSync(join(path, "blobs/sha256"), { recursive: true })
  return path
}

const put = (root: string, bytes: Buffer): string => {
  const digest = sha256(bytes)
  writeFileSync(join(root, blobName(digest)), bytes)
  return digest
}
const putJson = (root: string, value: unknown): string =>
  put(root, Buffer.from(JSON.stringify(value)))

// The form of `docker image save` since Docker 25, extracted.
const save = (
  t: TestContext,
  { layers = SAMPLE, labels = {} }: { layers?: Layer[]; labels?: Record<string, string> } = {}
) => {
  const root = directory(t)
  // As Docker writes it: Go escapes these three in every string.
  const config = Buffer.from(
    JSON.stringify({
      config: { Labels: labels },
      rootfs: { type: "layers", diff_ids: layers.map((layer) => sha256(layer.tar)) },
    }).replace(/[<>&]/g, (found) => `\\u00${found.charCodeAt(0).toString(16)}`)
  )
  const id = put(root, config)
  const names = layers.map((layer) => blobName(put(root, layer.blob)))
  const list = (entry: object = {}) =>
    writeFileSync(
      join(root, "manifest.json"),
      JSON.stringify([{ Config: blobName(id), RepoTags: null, Layers: names, ...entry }])
    )
  list()
  return { root, id, names, list }
}

const NOWHERE = { config: false, layers: [] }

// The whole message: no term, path, digest or content fits beside it, and nothing is behind it.
const refuses = (reason: string, root: string, id: string, patterns = [SENTINEL]) =>
  assert.throws(
    () => searchSavedImage(root, id, patterns),
    (error: unknown) => {
      assert.ok(error instanceof SavedImageError)
      assert.equal(error.message, `saved image: ${reason}`)
      assert.equal(error.cause, undefined)
      return true
    }
  )

describe("search in every layer of a saved image (CA-48)", () => {
  it("finds what each layer and the configuration have, also what a later layer deletes", (t) => {
    const { root, id } = save(t, { labels: { "invented.label": MARKUP } })
    const patterns = [SENTINEL, "only-in-zstd", "only-in-last", MARKUP, ABSENT, "app/"]
    assert.deepEqual(searchSavedImage(root, id, patterns), {
      layers: 5,
      found: [
        { config: false, layers: [0] },
        { config: false, layers: [2] },
        { config: false, layers: [4] },
        { config: true, layers: [] },
        NOWHERE,
        { config: false, layers: [0, 1, 2, 4] },
      ],
    })
  })

  it("takes the ID of the containerd store, of the manifest or of its index", (t) => {
    const { root, id: config } = save(t)
    const manifest = putJson(root, { schemaVersion: 2, config: { digest: config }, layers: [] })
    const attestation = {
      digest: sha256(Buffer.from("not saved")),
      annotations: { "vnd.docker.reference.type": "attestation-manifest" },
    }
    const index = putJson(root, { manifests: [{ digest: manifest }, attestation] })
    for (const id of [config, manifest, index]) {
      assert.deepEqual(searchSavedImage(root, id, [SENTINEL]).found, [
        { config: false, layers: [0] },
      ])
    }
  })

  it("refuses the files of another image", (t) => {
    const { root } = save(t)
    const other = save(t, { layers: [plain(tar("other", "other"))] })
    refuses("the expected image cannot be read", root, other.id)

    const foreign = putJson(root, { config: { digest: other.id } })
    refuses("the configuration is not of the expected image", root, foreign)

    const own = putJson(root, { config: { digest: sha256(Buffer.from("x")) } })
    const two = putJson(root, { manifests: [{ digest: own }, { digest: foreign }] })
    refuses("the expected image has not exactly one executable manifest", root, two)

    refuses("the expected ID is not a digest", root, "portfolio-web:latest")
  })

  it("refuses a layer that is absent, truncated, altered or left out", (t) => {
    for (const index of SAMPLE.keys()) {
      const { root, id, names } = save(t)
      unlinkSync(join(root, names[index] ?? ""))
      refuses(`layer ${index} cannot be read`, root, id)
    }

    const altered = save(t)
    writeFileSync(join(altered.root, altered.names[1] ?? ""), "other bytes")
    refuses("layer 1 does not match its digest", altered.root, altered.id)

    // Truncated before it got its name, which only the configuration can tell.
    const truncated = [
      "cannot be decompressed",
      "is altered or in an unsupported format",
      "cannot be decompressed",
      "is altered or in an unsupported format",
      "cannot be decompressed",
    ]
    assert.equal(truncated.length, SAMPLE.length)
    for (const [index, layer] of SAMPLE.entries()) {
      const { root, id, names, list } = save(t)
      const cut = put(root, layer.blob.subarray(0, layer.blob.length - 9))
      list({ Layers: names.with(index, blobName(cut)) })
      refuses(`layer ${index} ${truncated[index]}`, root, id)
    }

    for (const [from, to] of [
      [1, SAMPLE.length],
      [0, SAMPLE.length - 1],
    ]) {
      const short = save(t)
      short.list({ Layers: short.names.slice(from, to) })
      refuses("the configuration names other layers than the manifest", short.root, short.id)
    }

    const swapped = save(t)
    swapped.list({ Layers: swapped.names.toReversed() })
    refuses("layer 0 is not the one of the configuration", swapped.root, swapped.id)
  })

  it("refuses an empty layer and a format that it does not read", (t) => {
    const nothing = Buffer.alloc(0)
    for (const layer of [plain(nothing), gzip(nothing)]) {
      const { root, id } = save(t, { layers: [layer] })
      refuses("layer 0 is empty", root, id)
    }

    const xz = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 1, 2])
    const unknown = save(t, { layers: [{ tar: tar("a", SENTINEL), blob: xz }] })
    refuses("layer 0 is altered or in an unsupported format", unknown.root, unknown.id)

    const broken = save(t, {
      layers: [{ tar: tar("a", "a"), blob: Buffer.from([0x1f, 0x8b, 8, 0, 1]) }],
    })
    refuses("layer 0 cannot be decompressed", broken.root, broken.id)
  })

  it("refuses a list that is not of one image, or that leaves its directory", (t) => {
    const { root, id, names, list } = save(t)
    const entry = { Config: blobName(id), Layers: names }
    for (const [text, reason] of [
      ["invented text", "the manifest is not JSON"],
      ["[]", "the manifest does not have exactly one image"],
      [JSON.stringify([entry, entry]), "the manifest does not have exactly one image"],
      ["[null]", "the manifest has another form"],
    ] as const) {
      writeFileSync(join(root, "manifest.json"), text)
      refuses(reason, root, id)
    }
    for (const other of [
      { Layers: [] },
      { Layers: [`../${names[0]}`] },
      { Layers: [join(root, names[0] ?? "")] },
      { Config: "../config.json" },
    ]) {
      list(other)
      refuses("the manifest has another form", root, id)
    }

    list()
    const layer = join(root, names[1] ?? "")
    const outside = join(root, "elsewhere")
    writeFileSync(outside, SAMPLE[1]?.blob ?? "")
    unlinkSync(layer)
    symlinkSync(outside, layer)
    refuses("layer 1 cannot be read", root, id)

    unlinkSync(join(root, "manifest.json"))
    refuses("the manifest cannot be read", root, id)
  })

  it("refuses to search for nothing", (t) => {
    const { root, id } = save(t)
    for (const patterns of [[], [""], [SENTINEL, ""], ["\ud800"]]) {
      refuses("the patterns are not texts to search", root, id, patterns)
    }
  })
})

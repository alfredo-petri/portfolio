// Which texts one image has in its configuration and in each layer, also in what a later layer hides or
// deletes (Spec 005, CA-48). It reads a `docker image save` of that single image, already extracted.
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync, zstdDecompressSync } from "node:zlib"

// Only fixed words and positions: a term, a path or what a file says would end up in the log.
export class SavedImageError extends Error {}

export type Found = { config: boolean; layers: number[] }

const DIGEST = /^sha256:[0-9a-f]{64}$/
const BLOB = /^blobs\/sha256\/[0-9a-f]{64}$/
const GZIP = Buffer.from([0x1f, 0x8b])
const ZSTD = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const refuse: (reason: string) => never = (reason) => {
  throw new SavedImageError(`saved image: ${reason}`)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isBlobPath = (value: unknown): value is string =>
  typeof value === "string" && BLOB.test(value)
const digestOf = (path: string): string => `sha256:${path.slice(-64)}`
const sha256 = (bytes: Buffer): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`

const readRegular = (path: string, what: string): Buffer => {
  try {
    if (lstatSync(path).isFile()) return readFileSync(path)
  } catch {
    // The system would say the path.
  }
  return refuse(`${what} cannot be read`)
}

const readBlob = (directory: string, digest: unknown, what: string): Buffer => {
  if (typeof digest !== "string" || !DIGEST.test(digest)) refuse(`${what} has no digest`)
  const bytes = readRegular(join(directory, "blobs/sha256", digest.slice(7)), what)
  if (sha256(bytes) !== digest) refuse(`${what} does not match its digest`)
  return bytes
}

const parseJson = (bytes: Buffer, what: string): unknown => {
  try {
    return JSON.parse(bytes.toString("utf8"))
  } catch {
    // The parser quotes what it read.
    return refuse(`${what} is not JSON`)
  }
}

// The classic store of Docker names an image by its configuration, the containerd one by its manifest
// or by the index that has it.
const checkIdentity = (directory: string, id: string, configDigest: string): void => {
  if (id === configDigest) return
  const what = "the expected image"
  let manifest = parseJson(readBlob(directory, id, what), what)
  if (isRecord(manifest) && Array.isArray(manifest.manifests)) {
    const executable = manifest.manifests.filter(
      (entry: unknown) =>
        !isRecord(entry) ||
        !isRecord(entry.annotations) ||
        entry.annotations["vnd.docker.reference.type"] !== "attestation-manifest"
    )
    const [only] = executable
    if (executable.length !== 1 || !isRecord(only)) {
      refuse(`${what} has not exactly one executable manifest`)
    }
    manifest = parseJson(readBlob(directory, only.digest, what), what)
  }
  if (
    !isRecord(manifest) ||
    !isRecord(manifest.config) ||
    manifest.config.digest !== configDigest
  ) {
    refuse("the configuration is not of the expected image")
  }
}

// The configuration names each layer by the digest of its uncompressed bytes, so a match proves that
// the layer is whole and is the one of the image.
const readLayer = (directory: string, path: string, diffId: unknown, index: number): Buffer => {
  const what = `layer ${index}`
  const digest = digestOf(path)
  const blob = readBlob(directory, digest, what)
  if (blob.length === 0) refuse(`${what} is empty`)
  // Saved as it is.
  if (digest === diffId) return blob
  const starts = (magic: Buffer) => blob.subarray(0, magic.length).equals(magic)
  const expand = starts(GZIP) ? gunzipSync : starts(ZSTD) ? zstdDecompressSync : undefined
  if (!expand) refuse(`${what} is altered or in an unsupported format`)
  let bytes: Buffer
  try {
    bytes = expand(blob)
  } catch {
    refuse(`${what} cannot be decompressed`)
  }
  if (bytes.length === 0) refuse(`${what} is empty`)
  if (sha256(bytes) !== diffId) refuse(`${what} is not the one of the configuration`)
  return bytes
}

// Also as they are read: JSON may write a character of a text as an escape.
const textsOf = (value: unknown): string[] => {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(textsOf)
  if (!isRecord(value)) return []
  return Object.entries(value).flatMap(([key, item]) => [key, ...textsOf(item)])
}

// `id` is what `docker image inspect` says of the image that was saved, and `found` follows the order
// of `patterns`. Text that a file of a layer holds compressed or escaped is not seen.
export const searchSavedImage = (
  directory: string,
  id: string,
  patterns: readonly string[]
): { layers: number; found: Found[] } => {
  if (!DIGEST.test(id)) refuse("the expected ID is not a digest")
  if (patterns.length === 0 || !patterns.every((text) => text !== "" && text.isWellFormed())) {
    refuse("the patterns are not texts to search")
  }

  const list = parseJson(
    readRegular(join(directory, "manifest.json"), "the manifest"),
    "the manifest"
  )
  if (!Array.isArray(list) || list.length !== 1) {
    refuse("the manifest does not have exactly one image")
  }
  const [image] = list as unknown[]
  if (!isRecord(image)) refuse("the manifest has another form")
  const { Config: configPath, Layers: layerPaths } = image
  if (
    !isBlobPath(configPath) ||
    !Array.isArray(layerPaths) ||
    layerPaths.length === 0 ||
    !layerPaths.every(isBlobPath)
  ) {
    refuse("the manifest has another form")
  }

  const configBytes = readBlob(directory, digestOf(configPath), "the configuration")
  const config = parseJson(configBytes, "the configuration")
  checkIdentity(directory, id, digestOf(configPath))
  const rootfs = isRecord(config) && isRecord(config.rootfs) ? config.rootfs : {}
  const diffIds: unknown = rootfs.type === "layers" ? rootfs.diff_ids : undefined
  if (!Array.isArray(diffIds) || diffIds.length !== layerPaths.length) {
    refuse("the configuration names other layers than the manifest")
  }

  const texts = textsOf(config)
  const found: Found[] = patterns.map((pattern) => ({
    config: configBytes.includes(pattern) || texts.some((text) => text.includes(pattern)),
    layers: [],
  }))
  // One at a time: together they are too big.
  for (const [index, path] of layerPaths.entries()) {
    const bytes = readLayer(directory, path, diffIds[index], index)
    for (const [position, pattern] of patterns.entries()) {
      if (bytes.includes(pattern)) found[position]?.layers.push(index)
    }
  }
  return { layers: layerPaths.length, found }
}

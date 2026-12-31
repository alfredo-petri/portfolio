// Hands the images that the stack needs, and the measurement of the real web, from the job that built
// them to the one of the image with test content. Never part of a release: the files live as long as
// the run, and the second job takes them by the ID of the artifact and by the hash of their list,
// which the first one publishes as an output (Spec 005, CA-40).
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { docker, dockerContext } from "../infra/docker/test/helpers/containers.mts"
import { type Producer, readProducer } from "./measurement.mts"
import {
  parseOptions,
  parseReleaseDescriptor,
  serializeReleaseDescriptor,
  sha256Digest,
  SHA256_PATTERN,
} from "./release-descriptor.mts"
import { type ImageState, readImageState } from "./release-e2e-stack.mts"

// What the stack runs beside the web.
const AUXILIARIES = ["api", "worker", "rum-gateway"] as const
const LIST = "transfer.json"
const FILES = ["images.tar", "real.json", "release-descriptor.json"] as const

type Transfer = {
  version: 1
  producer: Producer
  descriptorSha256: string
  webDigest: string
  images: Record<string, { id: string; digest: string }>
  files: Record<string, { size: number; sha256: string }>
}

// The images are too big to be read at once.
const describeFile = async (path: string): Promise<{ size: number; sha256: string }> => {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return { size: statSync(path).size, sha256: `sha256:${hash.digest("hex")}` }
}

export const packTransfer = async ({
  state,
  measurement,
  out,
  producer,
}: {
  state: ImageState
  measurement: string
  out: string
  producer: Producer
}): Promise<{ sha256: string }> => {
  mkdirSync(out, { recursive: true })
  if (readdirSync(out).length > 0) throw new Error(`${out} is not empty`)
  const webDigest = state.digests?.web
  if (!webDigest) throw new Error("the state has no digest of the web image")
  const images: Transfer["images"] = {}
  for (const service of AUXILIARIES) {
    const id = state.images[service]
    const digest = state.digests?.[service]
    if (!id || !digest) throw new Error(`the state has no ${service} image`)
    images[service] = { id, digest }
  }
  const descriptorText = serializeReleaseDescriptor(state.descriptor)
  writeFileSync(join(out, "release-descriptor.json"), descriptorText)
  copyFileSync(measurement, join(out, "real.json"))
  // Together, the layers that they share are there once.
  const ids = [...new Set(Object.values(images).map(({ id }) => id))]
  docker(["image", "save", "--output", join(out, "images.tar"), ...ids], { timeout: 300_000 })
  const files: Transfer["files"] = {}
  for (const name of FILES) files[name] = await describeFile(join(out, name))
  const transfer: Transfer = {
    version: 1,
    producer,
    descriptorSha256: sha256Digest(descriptorText),
    webDigest,
    images,
    files,
  }
  const text = `${JSON.stringify(transfer, null, 2)}\n`
  writeFileSync(join(out, LIST), text)
  return { sha256: sha256Digest(text) }
}

export type Received = { state: ImageState; descriptorText: string; realSha256: string }

// A transfer that is refused, told by a text that is all written here. What another job wrote, the system
// or Docker says never is: the log of this job would repeat it.
export class TransferError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const hasOnly = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  isRecord(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())
const isText = (value: unknown): value is string => typeof value === "string" && value !== ""
const isDigest = (value: unknown): value is string =>
  typeof value === "string" && SHA256_PATTERN.test(value)
const isCount = (value: unknown, least: number): value is number =>
  Number.isSafeInteger(value) && Number(value) >= least

// Only what `packTransfer` writes, whole.
const isTransfer = (value: unknown): value is Transfer => {
  const keys = ["version", "producer", "descriptorSha256", "webDigest", "images", "files"]
  if (!hasOnly(value, keys)) return false
  const { version, producer, descriptorSha256, webDigest, images, files } = value
  return (
    version === 1 &&
    hasOnly(producer, ["repository", "runId", "attempt", "commit", "tree"]) &&
    [producer.repository, producer.runId, producer.commit, producer.tree].every(isText) &&
    isCount(producer.attempt, 1) &&
    isDigest(descriptorSha256) &&
    isDigest(webDigest) &&
    hasOnly(images, AUXILIARIES) &&
    Object.values(images).every(
      (image) => hasOnly(image, ["id", "digest"]) && isDigest(image.id) && isDigest(image.digest)
    ) &&
    hasOnly(files, FILES) &&
    Object.values(files).every(
      (file) => hasOnly(file, ["size", "sha256"]) && isCount(file.size, 0) && isDigest(file.sha256)
    )
  )
}

const parseTransfer = (text: string): Transfer => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new TransferError("the transfer is not JSON")
  }
  if (!isTransfer(value)) throw new TransferError("the transfer has a list of another form")
  return value
}

const parseDescriptor = (text: string): ImageState["descriptor"] => {
  try {
    return parseReleaseDescriptor(text)
  } catch {
    // It would name a field that is not one of its own.
    throw new TransferError("the transfer has a descriptor that is not one")
  }
}

type Receiving = {
  directory: string
  // What the job that made it published.
  sha256: string
  attempt: string
  current: Producer
}

// Everything that can be known of a transfer without Docker.
const checkTransfer = async ({ directory, sha256, attempt, current }: Receiving) => {
  const names = readdirSync(directory)
  const own: readonly string[] = [...FILES, LIST]
  const more = names.filter((name) => !own.includes(name)).length
  const missing = own.filter((name) => !names.includes(name)).length
  // Only how many: a name may be anything, and the job writes this error in its log.
  if (more > 0 || missing > 0) {
    throw new TransferError(`the transfer has other files: ${more} more and ${missing} missing`)
  }
  const text = readFileSync(join(directory, LIST), "utf8")
  if (!SHA256_PATTERN.test(sha256) || sha256Digest(text) !== sha256) {
    throw new TransferError("the transfer is not the one that the images job made")
  }
  const { producer, descriptorSha256, images, files } = parseTransfer(text)
  for (const key of ["repository", "runId", "commit", "tree"] as const) {
    if (producer[key] !== current[key]) {
      throw new TransferError(`the transfer is of another ${key}`)
    }
  }
  // This job may run again alone, and then the images are of an older attempt, never of a newer one.
  if (String(producer.attempt) !== attempt || producer.attempt > current.attempt) {
    throw new TransferError("the transfer is of another attempt")
  }
  for (const name of FILES) {
    const found = await describeFile(join(directory, name))
    if (found.size !== files[name]?.size || found.sha256 !== files[name]?.sha256) {
      throw new TransferError(`the file ${name} of the transfer changed`)
    }
  }
  const descriptorText = readFileSync(join(directory, "release-descriptor.json"), "utf8")
  if (sha256Digest(descriptorText) !== descriptorSha256) {
    throw new TransferError("the transfer has another descriptor")
  }
  return {
    descriptor: parseDescriptor(descriptorText),
    descriptorText,
    images,
    realSha256: files["real.json"]?.sha256 ?? "",
  }
}

const runDocker = (args: readonly string[], timeout?: number) => {
  try {
    return docker(args, { allowFailure: true, ...(timeout ? { timeout } : {}) })
  } catch {
    throw new TransferError("Docker could not run for the images of the transfer")
  }
}

export const receiveTransfer = async (given: Receiving): Promise<Received> => {
  const { descriptor, descriptorText, images, realSha256 } = await checkTransfer(given).catch(
    (error: unknown) => {
      if (error instanceof TransferError) throw error
      // The system would say its path.
      throw new TransferError("the files of the transfer cannot be read")
    }
  )
  // This one is about the job itself, and says what it needs.
  dockerContext()
  const archive = join(given.directory, "images.tar")
  if (runDocker(["image", "load", "--input", archive], 300_000).status !== 0) {
    throw new TransferError("Docker did not load the images of the transfer")
  }
  const ids: ImageState["images"] = {}
  for (const service of AUXILIARIES) {
    const id = images[service]?.id ?? ""
    // Loading does not bring the reference back, so the ID is what ties it to the producer.
    const loaded = runDocker(["image", "inspect", "--format", "{{.Id}}", id])
    if (loaded.status !== 0 || loaded.stdout.trim() !== id) {
      throw new TransferError(`the ${service} image is not the one that the images job built`)
    }
    ids[service] = id
  }
  return { state: { descriptor, images: ids }, descriptorText, realSha256 }
}

const CLI = async () => {
  const [command, ...rest] = process.argv.slice(2)
  if (command !== "pack") {
    throw new Error("usage: release-transfer.mts pack --measurement <file> --out <directory>")
  }
  const args = parseOptions(rest, ["measurement", "out"])
  const required = (name: string): string => {
    const value = args.get(name)
    if (value === undefined) throw new Error(`--${name} is required`)
    return value
  }
  const { sha256 } = await packTransfer({
    state: readImageState(),
    measurement: resolve(required("measurement")),
    out: resolve(required("out")),
    producer: readProducer(),
  })
  process.stdout.write(`transfer-sha256=${sha256}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await CLI()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

import { createHash, createHmac, randomBytes } from "node:crypto"

const SHA256_EMPTY = createHash("sha256").update("").digest("hex")

export type S3ChecksumMode = "content-md5" | "sha256" | "crc32"

export type S3StorageOptions = {
  endpoint: string
  bucket: string
  region?: string
  accessKeyId: string
  secretAccessKey: string
  checksum?: S3ChecksumMode
}

export type S3PutOptions = {
  condition?: boolean
  checksum?: S3ChecksumMode
  // User metadata stored with the object (x-amz-meta-*).
  metadata?: Readonly<Record<string, string>>
}

export type S3ListedObject = { key: string; modifiedAt: Date | null }

export type S3ObjectStorage = {
  putObject(key: string, data: Uint8Array, options?: S3PutOptions): Promise<void>
  getObject(key: string): Promise<Uint8Array>
  listKeys(prefix: string): Promise<string[]>
  // Listing with the creation time of each object, which survives the object itself: lifecycle may
  // remove it between the listing and the next request.
  listObjects?(prefix: string): Promise<S3ListedObject[]>
  // Clock of the storage at its last listing. The creation times of the objects come from it too.
  listedAt?(): Date | null
  // Creation time of the stored object (S3 Last-Modified), used to measure prefix lock expiry from
  // the actual copy creation instead of the original snapshot date.
  objectModifiedAt?(key: string): Promise<Date>
  objectMetadata?(key: string): Promise<Record<string, string>>
}

const KEY_PATTERN = /^[A-Za-z0-9._/-]+$/
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const METADATA_PREFIX = "x-amz-meta-"
const SAFE_CODE_PATTERN = /^[A-Za-z0-9._-]{1,80}$/

const encodeComponent = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )

const encodePath = (value: string): string =>
  value
    .split("/")
    .map((segment) => encodeComponent(segment))
    .join("/")

const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex")

const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac("sha256", key).update(data).digest()

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

const crc32 = (data: Uint8Array): Buffer => {
  let value = 0xffffffff
  for (const byte of data) value = (CRC32_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8)) >>> 0
  const output = Buffer.alloc(4)
  output.writeUInt32BE((value ^ 0xffffffff) >>> 0)
  return output
}

export class ObjectStorageError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(status: number, code?: string) {
    const safeCode = code && SAFE_CODE_PATTERN.test(code) ? code : undefined
    let message = `object storage request failed (${status})`
    if (status === 404) message = "object storage object not found"
    else if (status === 412) message = "object storage precondition failed"
    else if (status === 409) message = "object storage object is locked or already exists"
    else if (safeCode) message = `object storage request failed (${status} ${safeCode})`
    super(message)
    this.name = "ObjectStorageError"
    this.status = status
    this.code = safeCode
  }
}

export const isObjectConflictError = (error: unknown): boolean =>
  error instanceof ObjectStorageError && (error.status === 412 || error.status === 409)

export const isObjectNotFoundError = (error: unknown): boolean =>
  error instanceof ObjectStorageError && error.status === 404

export class StorageUnavailableError extends Error {
  readonly key: string

  constructor(key: string) {
    super("object storage is unavailable")
    this.name = "StorageUnavailableError"
    this.key = key
  }
}

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
])

export const isTransientObjectStorageError = (error: unknown): boolean => {
  if (error instanceof ObjectStorageError) {
    return (
      error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500
    )
  }
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) return true
    if (error instanceof TypeError && /fetch failed/i.test(error.message)) return true
    const cause = (error as { cause?: unknown }).cause
    if (cause !== undefined && cause !== error && isTransientObjectStorageError(cause)) return true
  }
  return false
}

export const DEFAULT_RETRY = { attempts: 3, delayMs: 100 } as const

// Repeats an idempotent request while the failure is transient; the last failure is thrown as is.
export const retryTransient = async <T>(
  operation: () => Promise<T>,
  { attempts, delayMs }: { attempts: number; delayMs: number } = DEFAULT_RETRY
): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (!isTransientObjectStorageError(error) || attempt >= attempts) throw error
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs * attempt))
    }
  }
}

const parseErrorCode = (body: Uint8Array): string | undefined => {
  const text = new TextDecoder().decode(body)
  const match = /<Code>([^<]+)<\/Code>/.exec(text)
  return match?.[1]
}

const decodeXml = (value: string): string =>
  value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")

type SignedRequestOptions = {
  method: string
  path: string
  query?: Record<string, string>
  body?: Uint8Array
  headers?: Record<string, string>
  signal?: AbortSignal
}

const validateBase = (options: S3StorageOptions) => {
  let endpoint: URL
  try {
    endpoint = new URL(options.endpoint)
  } catch {
    throw new Error("S3 endpoint is invalid")
  }
  if (
    (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (endpoint.pathname !== "/" && endpoint.pathname !== "")
  ) {
    throw new Error("S3 endpoint is invalid")
  }
  if (!BUCKET_PATTERN.test(options.bucket)) throw new Error("S3 bucket is invalid")
  if (!options.accessKeyId || !options.secretAccessKey)
    throw new Error("S3 credentials are missing")
  const region = options.region ?? "auto"
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(region)) throw new Error("S3 region is invalid")
  const checksum = options.checksum ?? "content-md5"
  if (checksum !== "content-md5" && checksum !== "sha256" && checksum !== "crc32") {
    throw new Error("S3 checksum mode is invalid")
  }
  return { endpoint, region, checksum, bucket: options.bucket }
}

// Minimal SigV4 signer for the S3 operations used by the operations jobs. No SDK or network
// dependency is added; request bodies are hashed and the configured checksum header is signed.
export const sendSignedS3Request = async (
  options: S3StorageOptions,
  request: SignedRequestOptions
): Promise<{ status: number; body: Uint8Array; headers: Headers }> => {
  const { endpoint, region } = validateBase(options)
  const body = request.body ?? new Uint8Array()
  const payloadHash = body.byteLength === 0 ? SHA256_EMPTY : sha256Hex(body)
  const now = new Date()
  const amzDate = `${now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z")}`
  const date = amzDate.slice(0, 8)
  const headers: Record<string, string> = {
    ...request.headers,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  }
  const host = endpoint.host
  const query = new URLSearchParams(
    Object.entries(request.query ?? {}).sort(([left], [right]) => left.localeCompare(right))
  ).toString()
  const canonicalHeaders = Object.entries({ host, ...headers })
    .map(([key, value]): [string, string] => [key.toLowerCase(), value.trim().replace(/\s+/g, " ")])
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}:${value}\n`)
    .join("")
  const signedHeaders = Object.entries({ host, ...headers })
    .map(([key]) => key.toLowerCase())
    .sort()
    .join(";")
  const canonicalRequest = [
    request.method.toUpperCase(),
    request.path,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n")
  const scope = `${date}/${region}/s3/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n")
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${options.secretAccessKey}`, date), region), "s3"),
    "aws4_request"
  )
  const signature = hmac(signingKey, stringToSign).toString("hex")
  const authorization = `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  const url = `${endpoint.origin}${request.path}${query ? `?${query}` : ""}`
  const response = await fetch(url, {
    method: request.method,
    headers: { ...headers, authorization },
    body: request.method === "GET" || request.method === "HEAD" ? undefined : body,
    signal: request.signal,
  })
  const responseBody = new Uint8Array(await response.arrayBuffer())
  if (!response.ok) {
    throw new ObjectStorageError(response.status, parseErrorCode(responseBody))
  }
  return { status: response.status, body: responseBody, headers: response.headers }
}

export class S3Storage implements S3ObjectStorage {
  private readonly options: S3StorageOptions
  private readonly base: ReturnType<typeof validateBase>
  private lastListing: Date | null = null

  constructor(options: S3StorageOptions) {
    this.options = options
    this.base = validateBase(options)
  }

  private objectPath(key: string): string {
    if (!key || !KEY_PATTERN.test(key) || key.includes("..") || key.startsWith("/")) {
      throw new Error("object storage key is invalid")
    }
    return `/${this.base.bucket}/${encodePath(key)}`
  }

  async putObject(key: string, data: Uint8Array, options: S3PutOptions = {}): Promise<void> {
    const mode = options.checksum ?? this.base.checksum
    const headers: Record<string, string> = {}
    if (mode === "content-md5") {
      headers["content-md5"] = createHash("md5").update(data).digest("base64")
    } else if (mode === "sha256") {
      headers["x-amz-checksum-sha256"] = createHash("sha256").update(data).digest("base64")
      headers["x-amz-sdk-checksum-algorithm"] = "SHA256"
    } else {
      headers["x-amz-checksum-crc32"] = crc32(data).toString("base64")
      headers["x-amz-sdk-checksum-algorithm"] = "CRC32"
    }
    if (options.condition === true) headers["if-none-match"] = "*"
    for (const [name, value] of Object.entries(options.metadata ?? {})) {
      headers[`${METADATA_PREFIX}${name}`] = value
    }
    await sendSignedS3Request(this.options, {
      method: "PUT",
      path: this.objectPath(key),
      body: data,
      headers,
    })
  }

  async getObject(key: string): Promise<Uint8Array> {
    const response = await sendSignedS3Request(this.options, {
      method: "GET",
      path: this.objectPath(key),
    })
    return response.body
  }

  async objectModifiedAt(key: string): Promise<Date> {
    const response = await sendSignedS3Request(this.options, {
      method: "HEAD",
      path: this.objectPath(key),
    })
    const raw = response.headers.get("last-modified")
    const date = raw ? new Date(raw) : new Date(Number.NaN)
    if (Number.isNaN(date.getTime())) throw new Error("object storage last-modified is invalid")
    return date
  }

  async objectMetadata(key: string): Promise<Record<string, string>> {
    const response = await sendSignedS3Request(this.options, {
      method: "HEAD",
      path: this.objectPath(key),
    })
    const metadata: Record<string, string> = {}
    response.headers.forEach((value, name) => {
      if (name.startsWith(METADATA_PREFIX)) metadata[name.slice(METADATA_PREFIX.length)] = value
    })
    return metadata
  }

  listedAt(): Date | null {
    return this.lastListing
  }

  async listKeys(prefix: string): Promise<string[]> {
    return (await this.listObjects(prefix)).map(({ key }) => key)
  }

  async listObjects(prefix: string): Promise<S3ListedObject[]> {
    const objects: S3ListedObject[] = []
    let continuationToken: string | undefined
    for (;;) {
      const query: Record<string, string> = { "list-type": "2", prefix }
      if (continuationToken) query["continuation-token"] = continuationToken
      const response = await sendSignedS3Request(this.options, {
        method: "GET",
        path: `/${this.base.bucket}`,
        query,
      })
      const listedAt = new Date(response.headers.get("date") ?? Number.NaN)
      this.lastListing = Number.isNaN(listedAt.getTime()) ? null : listedAt
      const text = new TextDecoder().decode(response.body)
      for (const [, content = ""] of text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = /<Key>([\s\S]*?)<\/Key>/.exec(content)?.[1]
        if (key === undefined) continue
        const modified = /<LastModified>([^<]*)<\/LastModified>/.exec(content)?.[1]
        const modifiedAt = new Date(modified ?? Number.NaN)
        objects.push({
          key: decodeXml(key),
          modifiedAt: Number.isNaN(modifiedAt.getTime()) ? null : modifiedAt,
        })
      }
      if (!/<IsTruncated>true<\/IsTruncated>/.test(text)) break
      const token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(text)?.[1]
      if (!token) throw new Error("object storage listing is truncated without a token")
      continuationToken = decodeXml(token)
    }
    return objects.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
  }
}

export const randomObjectKey = (timestamp: string): string => {
  const compact = timestamp.replace(/[^A-Za-z0-9]/g, "")
  return `${compact}-${randomBytes(8).toString("hex")}`
}

export const s3StorageFromEnv = (env: NodeJS.ProcessEnv, prefix = "PORTFOLIO_R2_"): S3Storage => {
  const endpoint = env[`${prefix}ENDPOINT`]
  const bucket = env[`${prefix}BUCKET`]
  const accessKeyId = env[`${prefix}ACCESS_KEY_ID`]
  const secretAccessKey = env[`${prefix}SECRET_ACCESS_KEY`]
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error("S3 configuration is incomplete")
  }
  const checksum = env[`${prefix}CHECKSUM`] ?? "content-md5"
  if (checksum !== "content-md5" && checksum !== "sha256" && checksum !== "crc32") {
    throw new Error("S3 checksum mode is invalid")
  }
  return new S3Storage({
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region: env[`${prefix}REGION`] ?? "auto",
    checksum,
  })
}

import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto"
import { gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib"

const REFUSED = "config payload must not contain a signing private key or unidentified key material"
const TOO_LARGE = "config payload is too large to inspect for private keys"

// The config-upload job runs with 256 MB. A payload of this size, whatever its content, is inspected
// within that memory; decoded or compressed content that exceeds it is stopped by MAX_WINDOWS.
export const MAX_CONFIG_PAYLOAD_BYTES = 48 * 1024
export const CONFIG_PAYLOAD_TOO_LARGE = `${TOO_LARGE} (limit: ${MAX_CONFIG_PAYLOAD_BYTES} bytes)`

// Nested encodings are followed this deep; anything deeper is refused instead of ignored.
const MAX_DEPTH = 8
const MAX_EXPANDED_BYTES = 1024 * 1024
// Each 32-byte window costs one key derivation (about 60 microseconds).
// The largest accepted payload needs up to about 320,000, depending on its content.
const MAX_WINDOWS = 450_000

const SEED_BYTES = 32
// Enough of a private key header to recognize it even when the rest is stored elsewhere.
const MIN_HEADER_BYTES = 8
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex")
// 1.3.101.110 to 1.3.101.113: X25519, X448, Ed25519 and Ed448.
const EDWARDS_OID_PREFIX = Buffer.from("06032b65", "hex")
// Password-based encryption of PKCS#5 and PKCS#12: an encrypted key cannot be identified.
const ENCRYPTED_KEY_OIDS = [
  Buffer.from("2a864886f70d0105", "hex"),
  Buffer.from("2a864886f70d010c", "hex"),
]
const OPENSSH_MAGIC = Buffer.from("openssh-key-v1")

const PRIVATE_LABEL =
  /BEGIN[^A-Za-z0-9]{0,8}(?:[A-Z0-9]+[^A-Za-z0-9]{1,4}){0,4}?PRIVATE[^A-Za-z0-9]{0,4}KEY/g
const PRIVATE_BLOCK =
  /-----BEGIN ((?:RSA |EC )?PRIVATE KEY)-----([A-Za-z0-9+/=\s]*)-----END \1-----/g
// Base64 of text that starts with "-----BEGIN ", up to its padding, even broken into lines.
const ENCODED_PEM = /LS0tLS1CRUdJTi[A-Za-z0-9+/\s]*={0,2}/g
const THROUGH_LAST_PRIVATE_KEY = /^[\s\S]*-----END (?:RSA |EC )?PRIVATE KEY-----/
const FOREIGN_KEY_FORMATS =
  /AGE-SECRET-KEY-|PuTTY-User-Key-File|Private-Lines:|Private-key-format:|(?:minisign|signify)[^\n]{0,60}secret key/i
const PRIVATE_NAME = /private[\s_.-]*key$/i
// Header of a YAML block scalar; the value is in the lines below it.
const BLOCK_SCALAR = /^[|>][-+0-9]{0,2}[ \t]*(?:#[^\n]*)?(?=\n|$)/
const PRIVATE_ASSIGNMENT = /[A-Za-z0-9_.-]*private[_.-]?key["']?[ \t]*[:=][ \t]*(["']?)([^\n]*)/gi

class ForbiddenKeyError extends Error {}

const refuse = (): never => {
  throw new ForbiddenKeyError(REFUSED)
}

const derLength = (bytes: Buffer): number => {
  const first = bytes[1]
  if (bytes[0] !== 0x30 || first === undefined) return Number.POSITIVE_INFINITY
  if (first < 0x80) return 2 + first
  const size = first & 0x7f
  if (size === 0 || size > 4 || bytes.length < 2 + size) return Number.POSITIVE_INFINITY
  return 2 + size + bytes.readUIntBE(2, size)
}

const isPermittedKey = (key: KeyObject): boolean =>
  key.asymmetricKeyType === "rsa" ||
  key.asymmetricKeyType === "rsa-pss" ||
  key.asymmetricKeyType === "ec"

// Positive identification: the whole DER is one readable RSA or EC private key.
const isPermittedDer = (der: Buffer): boolean => {
  if (derLength(der) !== der.length) return false
  for (const type of ["pkcs8", "pkcs1", "sec1"] as const) {
    try {
      return isPermittedKey(createPrivateKey({ key: der, format: "der", type }))
    } catch {
      // Try the next private key structure.
    }
  }
  return false
}

// PEM text whose private keys are all permitted; the other blocks are inspected like any text.
const isPermittedPem = (text: string): boolean => {
  const blocks = [...text.matchAll(PRIVATE_BLOCK)]
  return (
    text.startsWith("-----BEGIN ") &&
    blocks.length > 0 &&
    blocks.every((block) => isPermittedDer(Buffer.from(block[2]!, "base64")))
  )
}

const indentationOf = (line: string): number => /^[ \t]*/.exec(line)![0].length

// The lines of a block scalar: every following line that is blank or deeper than its key.
const blockScalarAt = (text: string, keyStart: number, headerEnd: number): string => {
  const keyLine = text.slice(text.lastIndexOf("\n", keyStart) + 1)
  const lines: string[] = []
  for (const line of text.slice(headerEnd).split("\n").slice(1)) {
    if (line.trim() !== "" && indentationOf(line) <= indentationOf(keyLine)) break
    lines.push(line)
  }
  return lines.join("\n")
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

const isPermittedJwk = (jwk: Record<string, unknown>): boolean => {
  try {
    return isPermittedKey(createPrivateKey({ key: jwk, format: "jwk" }))
  } catch {
    return false
  }
}

// SEQUENCE { INTEGER 0..1, SEQUENCE | OCTET STRING | INTEGER ... }: PKCS#8, SEC1 or PKCS#1.
const looksLikePrivateDer = (bytes: Buffer): boolean => {
  const length = derLength(bytes)
  if (length > bytes.length) return false
  const header = bytes[1]! < 0x80 ? 2 : 2 + (bytes[1]! & 0x7f)
  return (
    bytes[header] === 0x02 &&
    bytes[header + 1] === 0x01 &&
    bytes[header + 2]! <= 1 &&
    [0x30, 0x04, 0x02].includes(bytes[header + 3]!)
  )
}

const publicFromSeed = (seed: Buffer): string =>
  createPublicKey(
    createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
      format: "der",
      type: "pkcs8",
    })
  )
    .export({ format: "der", type: "spki" })
    .subarray(SPKI_ED25519_PREFIX.length)
    .toString("latin1")

const COMPRESSED_FORMATS = [
  [(bytes: Buffer) => bytes[0] === 0x1f && bytes[1] === 0x8b, gunzipSync],
  [(bytes: Buffer) => (bytes[0]! & 0x0f) === 8 && bytes.readUInt16BE(0) % 31 === 0, inflateSync],
  [
    // A frame, or a skippable frame before it.
    (bytes: Buffer) =>
      bytes.readUInt32LE(0) === 0xfd2fb528 || bytes.readUInt32LE(0) >>> 4 === 0x184d2a5,
    zstdDecompressSync,
  ],
] as const

const unescapeText = (text: string): string =>
  text
    .replaceAll("\0", "")
    .replace(/\\+(?:u([0-9a-f]{4})|x([0-9a-f]{2}))/gi, (_match, unicode?: string, hex?: string) =>
      String.fromCharCode(parseInt(unicode ?? hex!, 16))
    )
    .replace(/\\+([0-3][0-7]{2})/g, (_match, octal: string) =>
      String.fromCharCode(parseInt(octal, 8))
    )
    .replace(/\\+[rnt]/g, "\n")
    .replace(/\\+/g, "")

const decodePercent = (text: string): string => {
  if (!/%[0-9a-f]{2}/i.test(text)) return text
  try {
    return decodeURIComponent(text.replace(/%(?![0-9a-f]{2})/gi, "%25"))
  } catch {
    return text.replace(/%([0-9a-f]{2})/gi, (_match, code: string) =>
      String.fromCharCode(parseInt(code, 16))
    )
  }
}

const decodeBase32 = (text: string): Buffer => {
  const bytes: number[] = []
  let value = 0
  let bits = 0
  for (const character of text.toUpperCase()) {
    value = (value << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(character)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((value >>> bits) & 0xff)
      value &= (1 << bits) - 1
    }
  }
  return Buffer.from(bytes)
}

// Readable runs inside any bytes, so text wrapped in binary (or in UTF-16) is still inspected.
const readableText = (bytes: Buffer): string | null => {
  const text = bytes
    .toString("latin1")
    .replaceAll("\0", "")
    .replace(/[^\n\r\t -~]+/g, "\n")
  return /[ -~]{12}/.test(text) ? text : null
}

// Looks for signing key material in every decoding of every value. Structures of private keys are
// refused unless the whole key reads as RSA or EC. A raw seed has no structure and looks like any
// random token, so the public key of each 32-byte window is derived and searched in the payload,
// which carries the public history: a seed next to its public key, anywhere, is a signing key.
class PrivateKeyInspector {
  private readonly texts = new Set<string>()
  private readonly byteViews = new Set<string>()
  // Every 32-byte window and the public key derived from it.
  private readonly derived = new Map<string, string>()

  inspect(payload: unknown): void {
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_CONFIG_PAYLOAD_BYTES) {
      throw new ForbiddenKeyError(CONFIG_PAYLOAD_TOO_LARGE)
    }
    this.value(payload)
    for (const publicKey of this.derived.values()) if (this.derived.has(publicKey)) refuse()
  }

  private value(value: unknown, depth = 0): void {
    if (typeof value === "string") this.text(value, depth)
    else if (Array.isArray(value)) for (const item of value) this.value(item, depth)
    else if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>
      if (typeof record.d === "string" && ["kty", "crv", "x"].some((name) => name in record)) {
        if (!isPermittedJwk(record)) refuse()
      }
      for (const [name, nested] of Object.entries(record)) {
        this.text(name, depth)
        if (PRIVATE_NAME.test(name) && typeof nested === "string") this.named(nested)
        this.value(nested, depth)
      }
    }
  }

  // A value that calls itself a private key must be one of the permitted ones.
  private named(value: string): void {
    const text = unescapeText(value).trim().replace(BLOCK_SCALAR, "").trim()
    if (text === "" || /^["']?-----BEGIN /.test(text)) return
    const parsed = parseJson(value)
    if (typeof parsed === "object" && parsed !== null) {
      if (isPermittedJwk(parsed as Record<string, unknown>)) return
    }
    const decoded = Buffer.from(text.replace(/["'\s]/g, ""), "base64")
    if (!isPermittedDer(decoded) && !isPermittedPem(decoded.toString("latin1").trim())) refuse()
  }

  private text(text: string, depth: number): void {
    if (text === "" || this.texts.has(text)) return
    this.texts.add(text)
    if (depth > MAX_DEPTH) refuse()
    this.seeds(Buffer.from(text, "utf8"))
    // Raw bytes written as characters.
    if (/[^\n\r\t -~]/.test(text) && /^[\0-\u00ff]*$/.test(text)) {
      this.bytes(Buffer.from(text, "latin1"), depth + 1)
    }

    const plain = unescapeText(text)
    if (FOREIGN_KEY_FORMATS.test(plain)) refuse()
    const withoutPermitted = plain
      .replace(PRIVATE_BLOCK, (_block, _label, body: string) => {
        const der = Buffer.from(body, "base64")
        if (!isPermittedDer(der)) refuse()
        this.bytes(der, depth + 1)
        return "\n"
      })
      .replace(ENCODED_PEM, (run) => this.withoutEncodedPem(run, depth))
    if (withoutPermitted.match(PRIVATE_LABEL)) refuse()
    const fields = plain.replace(/["']/g, "").replace(/\s+/g, ",")
    if (
      /(?:^|[^A-Za-z0-9_])kty[:=,]+OKP(?![A-Za-z0-9])/i.test(fields) &&
      /(?:^|[^A-Za-z0-9_])d[:=,]+[A-Za-z0-9+/_-]{40,}/.test(fields)
    ) {
      refuse()
    }
    for (const match of withoutPermitted.matchAll(PRIVATE_ASSIGNMENT)) {
      const assigned = match[1] ? match[2]!.split(match[1])[0]! : match[2]!.trim()
      if (BLOCK_SCALAR.test(assigned)) {
        this.named(blockScalarAt(withoutPermitted, match.index, match.index + match[0].length))
      } else if (!/^[{["']/.test(assigned)) this.named(assigned)
    }

    if (/^\s*["[{]/.test(text)) {
      this.value(parseJson(text), depth + 1)
    }
    // Removing escapes only shortens the same text, so it does not spend a level: random data would
    // otherwise reach the limit by chance.
    if (plain !== text) this.text(plain, depth)
    const decoded = decodePercent(plain)
    if (decoded !== plain) this.text(decoded, depth)
    this.tokens(withoutPermitted, depth)
    this.tokens(withoutPermitted.replace(/[\s"',]+/g, ""), depth)
    this.tokens(withoutPermitted.replace(/[^A-Za-z0-9+/=]+/g, ""), depth)
  }

  // Drops the characters that encode permitted keys, whose lines would look like a cut PEM when read
  // one by one. The decoded text is inspected, and whatever follows it stays in place.
  private withoutEncodedPem(run: string, depth: number): string {
    const pem = THROUGH_LAST_PRIVATE_KEY.exec(Buffer.from(run, "base64").toString("latin1"))?.[0]
    if (pem === undefined || !isPermittedPem(pem)) return run
    this.text(pem, depth + 1)
    let remaining = Math.ceil(pem.length / 3) * 4
    let index = 0
    for (; remaining > 0 && index < run.length; index += 1) {
      if (/\S/.test(run[index]!)) remaining -= 1
    }
    return `\n${run.slice(index)}`
  }

  private tokens(text: string, depth: number): void {
    for (const [token] of text.matchAll(/[A-Za-z0-9+/_-]{12,}/g)) {
      // Characters glued before the encoded value shift its alignment.
      for (let offset = 0; offset < 4; offset += 1) {
        this.bytes(Buffer.from(token.slice(offset), "base64"), depth + 1)
      }
    }
    const digits = text.replace(/0?x(?=[0-9a-f]{2})/gi, "").replace(/[^0-9A-Za-z=]+/g, "")
    for (const [token] of digits.matchAll(/[0-9a-f]{16,}/gi)) {
      for (let offset = 0; offset < 2; offset += 1) {
        this.bytes(Buffer.from(token.slice(offset), "hex"), depth + 1)
      }
    }
    for (const [token] of text.matchAll(/[a-z2-7]{16,}/gi)) {
      this.bytes(decodeBase32(token), depth + 1)
    }
    for (const [list] of text.matchAll(/(?:\d{1,3}[\s,;]+){9,}\d{1,3}/g)) {
      const numbers = list.split(/[\s,;]+/).map(Number)
      if (numbers.every((number) => number <= 255)) this.bytes(Buffer.from(numbers), depth + 1)
    }
  }

  private bytes(bytes: Buffer, depth: number): void {
    if (bytes.length < MIN_HEADER_BYTES) return
    const view = bytes.toString("latin1")
    if (this.byteViews.has(view)) return
    this.byteViews.add(view)
    if (bytes.includes(OPENSSH_MAGIC)) refuse()
    if (ENCRYPTED_KEY_OIDS.some((oid) => bytes.includes(oid))) refuse()
    for (
      let index = bytes.indexOf(EDWARDS_OID_PREFIX);
      index >= 0;
      index = bytes.indexOf(EDWARDS_OID_PREFIX, index + 1)
    ) {
      const curve = bytes[index + 4]!
      const next = bytes.readUInt16BE(Math.min(index + 5, bytes.length - 2)) === 0x0500 ? 7 : 5
      // An OCTET STRING after the algorithm is a private key; public keys use a BIT STRING.
      if (curve >= 0x6e && curve <= 0x71 && bytes[index + next] === 0x04) refuse()
    }
    if (looksLikePrivateDer(bytes) && !isPermittedDer(bytes.subarray(0, derLength(bytes)))) refuse()
    this.seeds(bytes)
    for (const [matches, expand] of COMPRESSED_FORMATS) {
      // Each attempt allocates native buffers, so only a possible header is tried.
      if (!matches(bytes)) continue
      let expanded: Buffer
      try {
        expanded = expand(bytes, { maxOutputLength: MAX_EXPANDED_BYTES })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
          throw new ForbiddenKeyError(TOO_LARGE)
        }
        continue
      }
      this.bytes(expanded, depth + 1)
    }
    const text = readableText(bytes)
    if (text !== null) this.text(text, depth + 1)
  }

  private seeds(bytes: Buffer): void {
    for (let index = 0; index + SEED_BYTES <= bytes.length; index += 1) {
      const seed = bytes.subarray(index, index + SEED_BYTES)
      const key = seed.toString("latin1")
      if (this.derived.has(key)) continue
      if (this.derived.size >= MAX_WINDOWS) throw new ForbiddenKeyError(TOO_LARGE)
      this.derived.set(key, publicFromSeed(seed))
    }
  }
}

const readPublicKey = (value: string): Buffer | null => {
  const text = value.trim()
  const pem = /^-----BEGIN PUBLIC KEY-----([A-Za-z0-9+/=\s]+)-----END PUBLIC KEY-----$/.exec(text)
  const body = pem ? pem[1]!.replace(/\s+/g, "") : text
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(body)) return null
  const der = Buffer.from(body, "base64")
  if (
    der.length !== SPKI_ED25519_PREFIX.length + SEED_BYTES ||
    !der.subarray(0, SPKI_ED25519_PREFIX.length).equals(SPKI_ED25519_PREFIX)
  ) {
    return null
  }
  return der
}

// Accepts only an Ed25519 public key, as base64 SPKI or PEM, and returns it re-encoded: the bytes
// received never reach the package. Node would silently derive a public key from a private PEM,
// so the structure is checked here instead of trusting createPublicKey.
export const canonicalSigningPublicKey = (value: string): string => {
  const der = readPublicKey(value)
  if (der === null) {
    throw new Error("config payload signing public keys must be Ed25519 public keys")
  }
  return createPublicKey({ key: der, format: "der", type: "spki" })
    .export({ format: "der", type: "spki" })
    .toString("base64")
}

export const assertNoSigningPrivateKey = (payload: unknown): void => {
  try {
    new PrivateKeyInspector().inspect(payload)
  } catch (error) {
    // Only fixed messages leave the guard: a parser error could quote the value.
    throw new Error(error instanceof ForbiddenKeyError ? error.message : REFUSED)
  }
}

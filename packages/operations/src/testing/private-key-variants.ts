import { createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto"
import { gzipSync } from "node:zlib"

import { generateEd25519KeyPair } from "../crypto.ts"

export type PayloadCase = readonly [
  label: string,
  payload: {
    version: number
    secrets: Record<string, string>
    signingPublicKeys?: Record<string, unknown>
  },
]

const sshString = (value: Buffer | string): Buffer => {
  const bytes = Buffer.from(value as string)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}

const openSshPrivateKey = (seed: Buffer, publicKey: Buffer): { binary: Buffer; text: string } => {
  const one = Buffer.from([0, 0, 0, 1])
  const publicBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(publicKey)])
  const check = randomBytes(4)
  const section = Buffer.concat([
    check,
    check,
    sshString("ssh-ed25519"),
    sshString(publicKey),
    sshString(Buffer.concat([seed, publicKey])),
    sshString("synthetic"),
  ])
  const padding = Buffer.from(
    Array.from({ length: (8 - (section.length % 8)) % 8 }, (_value, index) => index + 1)
  )
  const binary = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    sshString("none"),
    sshString("none"),
    sshString(""),
    one,
    sshString(publicBlob),
    sshString(Buffer.concat([section, padding])),
  ])
  const body = binary.toString("base64").replace(/.{70}/g, "$&\n")
  return {
    binary,
    text: `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`,
  }
}

const base32 = (bytes: Buffer): string => {
  const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, "0")).join("")
  return (bits.match(/.{1,5}/g) ?? [])
    .map((chunk) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(chunk.padEnd(5, "0"), 2)])
    .join("")
}

// The value of a YAML mapping written as a block scalar.
const yamlBlock = (name: string, value: string, style = "|", indent = "  "): string =>
  `app:\n  other: value\n  ${name}: ${style}\n${value
    .trimEnd()
    .split("\n")
    .map((line) => `  ${indent}${line}`)
    .join("\n")}\n  next: value\n`

const pemOf = (key: KeyObject, type: "pkcs8" | "pkcs1" | "sec1" = "pkcs8"): string =>
  key.export({ format: "pem", type: type as "pkcs8" }).toString()

// Every representation of a signing private key that must never reach config/. `known` keys have
// their public half in the payload history; the others are recognized by their own structure.
export const refusedPayloads = (): PayloadCase[] => {
  const signing = generateEd25519KeyPair()
  const der = Buffer.from(signing.privateKey, "base64")
  const seed = der.subarray(der.length - 32)
  const publicKey = Buffer.from(signing.publicKey, "base64").subarray(12)
  const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" })
  const pem = pemOf(key)
  const jwk = key.export({ format: "jwk" })
  const ssh = openSshPrivateKey(seed, publicKey)
  const encrypted = key
    .export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase: "synthetic" })
    .toString()
  const encryptedDer = key.export({
    format: "der",
    type: "pkcs8",
    cipher: "aes-256-cbc",
    passphrase: "synthetic",
  })
  const rsaPem = pemOf(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey)
  const x25519Der = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), seed])
  const history = { "host-ed25519:test-1": signing.publicKey }
  const secret = (label: string, value: string, name = "RUNTIME_VALUE"): PayloadCase => [
    label,
    { version: 3, secrets: { [name]: value }, signingPublicKeys: history },
  ]
  const unknown = (label: string, value: string, name = "RUNTIME_VALUE"): PayloadCase => [
    label,
    { version: 3, secrets: { [name]: value } },
  ]
  const asPublic = (label: string, value: unknown): PayloadCase => [
    label,
    { version: 3, secrets: {}, signingPublicKeys: { "host-ed25519:test-1": value } },
  ]
  return [
    secret("OpenSSH in secrets", ssh.text),
    unknown("OpenSSH without history", ssh.text),
    unknown(
      "encrypted OpenSSH body without armor",
      Buffer.concat([
        Buffer.from("openssh-key-v1\0"),
        sshString("aes256-ctr"),
        sshString("bcrypt"),
        randomBytes(180),
      ]).toString("base64")
    ),
    unknown(
      "PGP private key block",
      `-----BEGIN PGP PRIVATE KEY BLOCK-----\n\n${randomBytes(90).toString("base64")}\n-----END PGP PRIVATE KEY BLOCK-----`
    ),
    unknown("OpenSSH body without armor", ssh.binary.toString("base64")),
    asPublic("OpenSSH in signingPublicKeys", ssh.text),
    asPublic("OpenSSH in a signingPublicKeys object", { publicKey: ssh.text }),
    unknown("PEM", pem),
    asPublic("PEM in signingPublicKeys", pem),
    asPublic("PEM in a signingPublicKeys object", { publicKey: pem }),
    asPublic("PKCS8 DER in signingPublicKeys", signing.privateKey),
    asPublic("seed in signingPublicKeys", seed.toString("base64")),
    unknown("PEM with literal \\n", pem.replaceAll("\n", "\\n")),
    unknown("PEM with doubly escaped \\n", pem.replaceAll("\n", "\\\\n")),
    unknown("PEM in one line", pem.replaceAll("\n", "")),
    unknown("PEM in one line with spaces", pem.replaceAll("\n", " ")),
    unknown("indented PEM", pem.replaceAll("\n", "\n    ")),
    unknown("quoted PEM", `"${pem}"`),
    unknown("PEM with CRLF", pem.replaceAll("\n", "\r\n")),
    unknown("percent-encoded PEM", encodeURIComponent(pem)),
    unknown("encrypted PEM", encrypted),
    unknown("encrypted PKCS8 DER", encryptedDer.toString("base64")),
    unknown("PEM in .env text", `A=1\nSIGNER="${pem.replaceAll("\n", "\\n")}"\nB=2\n`),
    unknown("PEM in JSON", JSON.stringify({ a: [{ signer: pem }] })),
    unknown("PEM in JSON inside JSON", JSON.stringify({ a: JSON.stringify({ signer: pem }) })),
    unknown("base64 of PEM", Buffer.from(pem).toString("base64")),
    unknown("base64 of base64 of PEM", Buffer.from(btoa(pem)).toString("base64")),
    unknown(
      "PEM under more encodings than the guard follows",
      Array.from({ length: 12 }).reduce<string>((text) => btoa(text), pem)
    ),
    unknown("base64 of UTF-16 PEM", Buffer.from(pem, "utf16le").toString("base64")),
    unknown("base64 of gzip of PEM", gzipSync(pem).toString("base64")),
    unknown("PEM beside a permitted RSA PEM", `${rsaPem}\n${pem}`),
    unknown("Ed25519 body under an RSA label", pem.replaceAll("PRIVATE KEY", "RSA PRIVATE KEY")),
    unknown("JWK", JSON.stringify(jwk)),
    unknown("JWK without x", JSON.stringify({ kty: "OKP", crv: "Ed25519", d: jwk.d })),
    unknown("JWKS", JSON.stringify({ keys: [jwk] })),
    unknown("JWK in an array", JSON.stringify([jwk])),
    unknown("JWK in .env text", `A=1\nJWK=${JSON.stringify(jwk)}\n`),
    unknown("JWK as YAML", `kty: OKP\ncrv: Ed25519\nd: ${jwk.d}\n`),
    unknown("PKCS8 DER base64", signing.privateKey),
    unknown("PKCS8 DER base64url", der.toString("base64url")),
    unknown("PKCS8 DER base64 with line breaks", signing.privateKey.replace(/.{16}/g, "$&\n")),
    unknown("PKCS8 DER base64 in .env text", `A=1\nSIGNER=${signing.privateKey}\nB=2`),
    unknown("PKCS8 DER base64 after other characters", `xyz${signing.privateKey}`),
    unknown("PKCS8 DER base64 in nested JSON", JSON.stringify({ a: { b: [signing.privateKey] } })),
    unknown("PKCS8 DER hex", der.toString("hex")),
    unknown("PKCS8 DER hex with line breaks", der.toString("hex").replace(/.{32}/g, "$&\n")),
    unknown("PKCS8 DER hex with colons", der.toString("hex").replace(/..(?=.)/g, "$&:")),
    unknown("PKCS8 DER hex escapes", der.toString("hex").replace(/../g, "\\x$&")),
    unknown("PKCS8 DER as C bytes", der.toString("hex").replace(/../g, "0x$&, ")),
    unknown("PKCS8 DER as decimal bytes", JSON.stringify([...der])),
    unknown("PKCS8 DER base32", base32(der)),
    secret("seed as raw characters", seed.toString("latin1")),
    secret("seed base64", seed.toString("base64")),
    secret("seed hex", seed.toString("hex")),
    secret("seed base64 in .env text", `A=1\nSEED=${seed.toString("base64url")}\n`),
    secret("seed after a prefix", Buffer.concat([Buffer.from("v1"), seed]).toString("base64")),
    secret("seed inside an X25519 key", x25519Der.toString("base64")),
    [
      "seed disguised as a public key",
      {
        version: 3,
        secrets: {},
        signingPublicKeys: {
          ...history,
          "host-ed25519:test-2": Buffer.concat([
            Buffer.from("302a300506032b6570032100", "hex"),
            seed,
          ]).toString("base64"),
        },
      },
    ],
    unknown(
      "PEM inside binary data",
      Buffer.concat([Buffer.from([0xff, 0x80, 0x01]), Buffer.from(pem)]).toString("base64")
    ),
    unknown("PKCS8 DER base64 with dots", signing.privateKey.replace(/.{8}/g, "$&.")),
    unknown(
      "PKCS8 DER octal escapes",
      [...der].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")
    ),
    [
      "PKCS8 DER split between two secrets",
      {
        version: 3,
        secrets: {
          PART_1: der.subarray(0, 24).toString("base64"),
          PART_2: der.subarray(24).toString("base64"),
        },
      },
    ],
    [
      "seed and its public key in separate secrets",
      {
        version: 3,
        secrets: { FIRST: seed.toString("hex"), SECOND: publicKey.toString("base64url") },
      },
    ],
    unknown("PKCS8 DER as raw characters", der.toString("latin1")),
    unknown("PKCS8 DER as unicode escapes", der.toString("hex").replace(/../g, "\\u00$&")),
    unknown("seed followed by its public key", Buffer.concat([seed, publicKey]).toString("base64")),
    unknown("value named as the signing private key", "zzz", "PORTFOLIO_SIGNING_PRIVATE_KEY"),
    unknown("signing private key assigned in .env text", "PORTFOLIO_SIGNING_PRIVATE_KEY='zzz'"),
    unknown(
      "PuTTY key",
      `PuTTY-User-Key-File-3: ssh-ed25519\nPrivate-Lines: 1\n${seed.toString("base64")}`
    ),
    unknown(
      "age recovery identity",
      `AGE-SECRET-KEY-1${"QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L".repeat(2).slice(0, 58)}`
    ),
    unknown("base64 of PEM in a private key field", btoa(pem), "APP_PRIVATE_KEY"),
    unknown(
      "base64 of PEM with line breaks in a private key field",
      btoa(pem).replace(/.{64}/g, "$&\n"),
      "APP_PRIVATE_KEY"
    ),
    unknown("base64 of PEM in .env text", `A=1\nAPP_PRIVATE_KEY=${btoa(pem)}\n`),
    unknown("base64 of RSA and Ed25519 PEM", btoa(`${rsaPem}${pem}`), "APP_PRIVATE_KEY"),
    unknown(
      "PKCS8 DER base64 after the base64 of a permitted PEM",
      `${btoa(rsaPem)}\n${signing.privateKey}`,
      "APP_PRIVATE_KEYS"
    ),
    unknown(
      "OpenSSH between two permitted PEM in base64",
      btoa(`${rsaPem}${ssh.text}${rsaPem}`),
      "APP_PRIVATE_KEY"
    ),
    unknown("base64 of other text in a private key field", btoa("synthetic"), "APP_PRIVATE_KEY"),
    unknown("PEM in a YAML block scalar", yamlBlock("APP_PRIVATE_KEY", pem)),
    unknown("PEM in a YAML block scalar of a private key field", `|\n  ${pem}`, "APP_PRIVATE_KEY"),
    unknown("base64 of PEM in a YAML block scalar", yamlBlock("app_private_key", btoa(pem), ">-")),
    unknown(
      "PKCS8 DER base64 in a YAML block scalar",
      yamlBlock("app_private_key", signing.privateKey, "|-")
    ),
    unknown("other text in a YAML block scalar", yamlBlock("app_private_key", "zzz")),
    unknown(
      "other text after a permitted PEM in a YAML block scalar",
      yamlBlock("app_private_key", `${rsaPem}zzz`)
    ),
    [
      "PEM as a secret name",
      { version: 3, secrets: { [pem]: "value" }, signingPublicKeys: history },
    ],
    [
      "seed as a public key reference",
      {
        version: 3,
        secrets: {},
        signingPublicKeys: { ...history, [seed.toString("hex")]: signing.publicKey },
      },
    ],
  ]
}

// Contents that belong in the package and must keep being accepted.
export const acceptedPayloads = (): PayloadCase[] => {
  const signing = generateEd25519KeyPair()
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const publicPem = createPublicPem(signing.privateKey)
  const history = { "host-ed25519:test-1": signing.publicKey }
  const secret = (label: string, secrets: Record<string, string>): PayloadCase => [
    label,
    { version: 4, secrets, signingPublicKeys: history },
  ]
  const rsaPem = pemOf(rsa.privateKey)
  const ecPem = pemOf(ec.privateKey, "sec1")
  return [
    ["public key", { version: 4, secrets: {}, signingPublicKeys: history }],
    [
      "public key PEM with validity",
      {
        version: 4,
        secrets: {},
        signingPublicKeys: {
          "host-ed25519:test-1": { publicKey: publicPem, validFrom: "2026-01-01T00:00:00Z" },
        },
      },
    ],
    secret("RSA PKCS8 PEM", { GITHUB_APP_PRIVATE_KEY: rsaPem }),
    secret("RSA PEM with literal \\n", { GITHUB_APP_PRIVATE_KEY: rsaPem.replaceAll("\n", "\\n") }),
    secret("RSA PKCS1 PEM in .env text", {
      API_ENV: `A=1\nAPP_PRIVATE_KEY="${pemOf(rsa.privateKey, "pkcs1").replaceAll("\n", "\\n")}"\n`,
    }),
    secret("RSA DER base64 with line breaks", {
      APP_KEY: rsa.privateKey
        .export({ format: "der", type: "pkcs8" })
        .toString("base64")
        .replace(/.{64}/g, "$&\n"),
    }),
    secret("RSA JWK", { APP_JWK: JSON.stringify(rsa.privateKey.export({ format: "jwk" })) }),
    secret("base64 of RSA PKCS8 PEM", { APP_PRIVATE_KEY: btoa(rsaPem) }),
    secret("base64 of RSA PKCS1 PEM with line breaks", {
      APP_PRIVATE_KEY: btoa(pemOf(rsa.privateKey, "pkcs1")).replace(/.{64}/g, "$&\n"),
    }),
    secret("base64 of EC SEC1 PEM in .env text", {
      API_ENV: `A=1\nTLS_PRIVATE_KEY="${btoa(pemOf(ec.privateKey, "sec1"))}"\nB=2\n`,
    }),
    secret("RSA and EC PEM in YAML block scalars", {
      CONFIG_YAML: yamlBlock("app_private_key", rsaPem) + yamlBlock("tls-private-key", ecPem, "|-"),
    }),
    secret("RSA PEM in a deeply indented YAML block scalar with a comment", {
      CONFIG_YAML: yamlBlock("app_private_key", rsaPem, "|4+ # synthetic", "    "),
    }),
    secret("base64 of RSA PEM in a folded YAML block scalar", {
      CONFIG_YAML: yamlBlock("app_private_key", btoa(rsaPem).replace(/.{64}/g, "$&\n"), ">-"),
    }),
    secret("YAML block scalar as the value of a private key field", {
      APP_PRIVATE_KEY: `|\n${rsaPem.replace(/^/gm, "  ")}`,
    }),
    secret("EC PEM of a TLS certificate", { TLS_PRIVATE_KEY: pemOf(ec.privateKey, "sec1") }),
    secret("public PEM and JWK in secrets", {
      VERIFIER: publicPem,
      VERIFIER_JWK: JSON.stringify(rsa.publicKey.export({ format: "jwk" })),
    }),
    secret("ordinary runtime secrets", {
      BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
      OPERATION_HASH_SECRET: randomBytes(32).toString("hex"),
      CONTACT_RATE_LIMIT_SECRET: "correct horse battery staple 0123456789",
      DATABASE_URL: `postgres://portfolio_api:${randomBytes(24).toString("base64url")}@postgres:5432/portfolio`,
      PORTFOLIO_BACKUP_PASSWORD: 'p@$$ "w0rd" \\n with \\ and % and 100%25',
      GITHUB_CLIENT_ID: "Iv1.0123456789abcdef",
      GITHUB_CLIENT_SECRET: randomBytes(20).toString("hex"),
      R2_SECRET_ACCESS_KEY: randomBytes(32).toString("hex"),
      HEARTBEAT_URL: "https://hc-ping.com/00000000-0000-4000-8000-000000000000",
      PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
      PORTFOLIO_SIGNING_PRIVATE_KEY: "",
      ALERTS: JSON.stringify({ host: "smtp.example.com", port: 465, password: "synthetic" }),
      SHORT: "short",
      EMPTY: "",
    }),
  ]
}

const createPublicPem = (privateKey: string): string => {
  const der = Buffer.from(privateKey, "base64")
  const jwk = createPrivateKey({ key: der, format: "der", type: "pkcs8" }).export({ format: "jwk" })
  const spki = Buffer.concat([
    Buffer.from("302a300506032b6570032100", "hex"),
    Buffer.from(jwk.x!, "base64url"),
  ])
  return `-----BEGIN PUBLIC KEY-----\n${spki.toString("base64")}\n-----END PUBLIC KEY-----\n`
}

import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { MAX_CONFIG_PAYLOAD_BYTES } from "./private-key-guard.ts"
import { S3Storage } from "./s3.ts"
import { DOCKER_DEADLINE, removeContainers } from "./testing/processes.ts"
import { startTestS3, type TestS3 } from "./testing/s3.ts"

const IMAGE =
  "postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774"
const ROOT = fileURLToPath(new URL("../../../", import.meta.url))
const LIBATOMIC = "/usr/lib/x86_64-linux-gnu/libatomic.so.1"
const TEST = `portfolio.test=config-limit-${randomUUID()}`

type Payload = { version: number; secrets: Record<string, string>; signingPublicKeys: object }

// Fixed content: the cost of the inspection varies with the bytes, and a random payload would only
// sometimes be the expensive one.
const contentBytes = (seed: string, size: number): Buffer =>
  Buffer.concat(
    Array.from({ length: Math.ceil(size / 32) }, (_value, index) =>
      createHash("sha256").update(`${seed}:${index}`).digest()
    )
  ).subarray(0, size)

const signingPublicKeys = { "host-ed25519:test-1": generateEd25519KeyPair().publicKey }

// Contents that cost the guard the most memory or time for their size.
const contents: Record<string, (size: number) => Record<string, string>> = {
  tokens: (size) =>
    Object.fromEntries(
      Array.from({ length: Math.floor(size / 70) }, (_value, index) => [
        `SECRET_${index}`,
        contentBytes(`token-${index}`, 32).toString("base64url"),
      ])
    ),
  hexadecimal: (size) => ({ VALUE: contentBytes("0", Math.floor(size / 2)).toString("hex") }),
  base64: (size) => ({ VALUE: contentBytes("56", Math.floor((size * 3) / 4)).toString("base64") }),
}

const payloadOf = (content: string, version: number, bytes: number): Payload => {
  const payload: Payload = {
    version,
    secrets: { ...contents[content]!(bytes - 1_000), PADDING: "" },
    signingPublicKeys,
  }
  const missing = bytes - Buffer.byteLength(JSON.stringify(payload))
  payload.secrets.PADDING = "x".repeat(missing)
  expect(Buffer.byteLength(JSON.stringify(payload))).toBe(bytes)
  return payload
}

// The real CLI with the memory of the config-upload job in Compose, against MinIO.
describe("payload limit of the config-upload job (256 MB)", () => {
  let s3: TestS3
  let root: string
  let recipient: string
  beforeAll(async () => {
    s3 = await startTestS3()
    root = mkdtempSync(join(tmpdir(), "portfolio-config-limit-"))
    recipient = (await generateAgeIdentity()).recipient
  })
  afterAll(() => {
    removeContainers(TEST)
    s3?.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  const upload = (payload: Payload) => {
    const file = join(root, `${randomUUID()}.json`)
    writeFileSync(file, JSON.stringify(payload), { mode: 0o600 })
    const env = {
      PORTFOLIO_CONFIG_PAYLOAD_FILE: "/payload.json",
      PORTFOLIO_AGE_RECIPIENT: recipient,
      PORTFOLIO_R2_ENDPOINT: "http://127.0.0.1:9000",
      PORTFOLIO_R2_BUCKET: s3.bucket,
      PORTFOLIO_R2_REGION: s3.region,
      PORTFOLIO_R2_ACCESS_KEY_ID: s3.accessKeyId,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: s3.secretAccessKey,
    }
    const user = `${process.getuid!()}:${process.getgid!()}`
    const rootless = process.env.PORTFOLIO_DOCKER_CONTEXT === "rootless"
    return spawnSync(
      "docker",
      [
        ...["--context", process.env.PORTFOLIO_DOCKER_CONTEXT!, "run", "--rm", "--label", TEST],
        ...["--memory", "256m", "--memory-swap", "256m", "--user", rootless ? "0:0" : user],
        ...["--network", `container:${s3.containerName}`],
        ...Object.keys(env).flatMap((name) => ["-e", name]),
        ...["-v", `${ROOT}:/work:ro`, "-v", `${file}:/payload.json:ro`],
        ...["-v", `${process.execPath}:/usr/local/bin/node:ro`],
        ...["-v", `${LIBATOMIC}:${LIBATOMIC}:ro`],
        ...[IMAGE, "node", "--conditions=development"],
        "/work/packages/operations/src/cli/upload-config.ts",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, DOCKER_HOST: undefined, ...env },
        ...DOCKER_DEADLINE,
      }
    )
  }

  it.each(Object.keys(contents).map((content, index) => [content, index + 1] as const))(
    "publishes the largest accepted payload of %s and names the limit for the next one",
    async (content, version) => {
      const accepted = upload(payloadOf(content, version, MAX_CONFIG_PAYLOAD_BYTES))
      expect({ status: accepted.status, stderr: accepted.stderr }).toEqual({
        status: 0,
        stderr: "",
      })
      const key = `config/config-v${version}.json.enc`
      expect(await new S3Storage(s3).listKeys(key)).toEqual([key])
      const refused = upload(payloadOf(content, version + 100, MAX_CONFIG_PAYLOAD_BYTES + 1))
      expect({ status: refused.status, stderr: refused.stderr }).toEqual({
        status: 1,
        stderr: `config package failed: config payload is too large to inspect for private keys (limit: ${MAX_CONFIG_PAYLOAD_BYTES} bytes)\n`,
      })
    },
    180_000
  )
})

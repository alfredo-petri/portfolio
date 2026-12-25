import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { decryptAge, generateAgeIdentity, type AgeIdentity } from "./crypto.ts"
import {
  acceptedPayloads,
  refusedPayloads,
  type PayloadCase,
} from "./testing/private-key-variants.ts"

const CLI = fileURLToPath(new URL("./cli/upload-config.ts", import.meta.url))
const PARALLEL = 4

type Outcome = { code: number | null; output: string; puts: string[]; stored: Uint8Array | null }

// Runs the real CLI in a new process for each payload, against an S3 server of its own bucket.
describe("upload-config CLI never publishes a signing private key (Spec 004, 8.1)", () => {
  const objects = new Map<string, Buffer>()
  const puts: string[] = []
  const outcomes = new Map<string, Outcome>()
  const refused = refusedPayloads()
  const accepted = acceptedPayloads()
  let root: string
  let age: AgeIdentity
  let server: http.Server

  const upload = async ([label, payload]: PayloadCase, bucket: string): Promise<void> => {
    const file = join(root, `${bucket}.json`)
    writeFileSync(file, JSON.stringify(payload), { mode: 0o600 })
    const child = spawn(process.execPath, ["--conditions=development", CLI], {
      env: {
        PATH: process.env.PATH,
        PORTFOLIO_CONFIG_PAYLOAD_FILE: file,
        PORTFOLIO_AGE_RECIPIENT: age.recipient,
        PORTFOLIO_R2_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        PORTFOLIO_R2_BUCKET: bucket,
        PORTFOLIO_R2_ACCESS_KEY_ID: "synthetic",
        PORTFOLIO_R2_SECRET_ACCESS_KEY: "synthetic",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output += chunk))
    const [code] = (await once(child, "close")) as [number | null]
    outcomes.set(label, {
      code,
      output,
      puts: puts.filter((path) => path.startsWith(`/${bucket}/`)),
      stored: objects.get(`/${bucket}/config/config-v${payload.version}.json.enc`) ?? null,
    })
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "portfolio-config-cli-"))
    age = await generateAgeIdentity()
    server = http.createServer((request, response) => {
      const path = request.url ?? ""
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        if (request.method === "PUT") {
          puts.push(path)
          objects.set(path, Buffer.concat(chunks))
          response.writeHead(200).end()
          return
        }
        const stored = objects.get(path)
        response.writeHead(stored ? 200 : 404).end(stored)
      })
    })
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))
    const queue = [...refused, ...accepted].map((entry, index) => ({ entry, index }))
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          await upload(next.entry, `bucket-${next.index}`)
        }
      })
    )
  }, 240_000)
  afterAll(async () => {
    await new Promise<void>((closed) => server.close(() => closed()))
    rmSync(root, { recursive: true, force: true })
  })

  it.each(refused)("refuses %s without a PUT and without echoing it", (label, payload) => {
    const outcome = outcomes.get(label)!
    expect(outcome).toMatchObject({ code: 1, puts: [], stored: null })
    expect(outcome.output).toMatch(
      /^config package failed: config payload (must not contain a signing private key|signing public key)/
    )
    const values = [
      ...Object.entries(payload.secrets).flat(),
      ...Object.entries(payload.signingPublicKeys ?? {}).flatMap(([name, entry]) => [
        name,
        typeof entry === "string" ? entry : (entry as { publicKey: string }).publicKey,
      ]),
    ]
    for (const value of values) {
      for (const line of value.split("\n")) {
        if (line.length >= 16) expect(outcome.output).not.toContain(line)
      }
    }
  })

  it.each(accepted)("publishes %s", async (label, payload) => {
    const outcome = outcomes.get(label)!
    expect(outcome, outcome.output).toMatchObject({ code: 0 })
    expect(outcome.puts).toHaveLength(1)
    const clear = JSON.parse(
      new TextDecoder().decode(await decryptAge(outcome.stored!, age.identity))
    ) as { secrets: unknown; signingPublicKeys: Record<string, string | { publicKey: string }> }
    expect(clear.secrets).toEqual(payload.secrets)
    for (const entry of Object.values(clear.signingPublicKeys)) {
      // Public keys leave the guard re-encoded in the one format the verifiers read.
      expect(typeof entry === "string" ? entry : entry.publicKey).toMatch(
        /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/
      )
    }
  })
})

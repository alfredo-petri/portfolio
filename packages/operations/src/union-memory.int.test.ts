import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, describe, expect, it } from "vitest"

import { setupTestDatabase } from "../../db/src/testing/test-database.ts"
import { ManualClock } from "./clock.ts"
import { encryptAge, generateAgeIdentity, generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createLocalErasureDestination, createLocalBackup } from "./index.ts"
import { parseErasureEnvelope, type ErasureEntry } from "./formats.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"

const BATCHES = 9_700
const ENTRIES = 1_000
const HEAP_MB = 512
const KEY_REF = "host-ed25519:test-1"
const PACKAGE = fileURLToPath(new URL("..", import.meta.url))

// A worker process isolates the heap limit of the measurement from this test file.
const CHILD = `
const fixture = JSON.parse(process.env.FIXTURE)
const { createLocalErasureDestination, validateRestorationBundle } = await import("./src/index.ts")
const clock = { now: async () => new Date("2026-12-25T12:00:00.000Z") }
const started = Date.now()
const bundle = await validateRestorationBundle({
  backupDirectory: fixture.backup,
  signingPublicKeys: fixture.keys,
  ageIdentity: fixture.identity,
  clock,
  config: { directory: fixture.config, inventory: fixture.inventory },
  erasureSources: [{ kind: "erasures", destination: createLocalErasureDestination(fixture.erasures) }],
  maxCoverageGapMs: 8 * 24 * 3600 * 1000,
  source: { kind: "total-loss", lossAt: new Date("2026-12-25T12:00:00.000Z") },
  authorization: fixture.authorization,
})
console.log(JSON.stringify({
  batches: bundle.batches.length,
  entries: bundle.erasures.entries.length,
  maxSequence: bundle.erasures.maxSequence,
  seconds: Math.round((Date.now() - started) / 1000),
  peakMB: Math.round(process.resourceUsage().maxRSS / 1024),
}))
`

describe("cumulative erasure batches fold in a stream (Spec 004, 8.1, T31)", () => {
  const database = setupTestDatabase()
  const tools = createPgToolWrappers()
  const root = mkdtempSync(join(tmpdir(), "portfolio-union-memory-"))
  afterAll(() => {
    tools.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  it("unites 9,700 batches of 1,000 entries inside the documented memory", async () => {
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const keys = { [KEY_REF]: signing.publicKey }
    const organizationId = await database.createOrganization()
    // Every batch carries the same operations; the sequence and the date of each batch grow.
    const entries: ErasureEntry[] = Array.from({ length: ENTRIES }, (_value, index) => ({
      organizationId,
      operationId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      messageId: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      occurredAt: "2026-12-24T09:00:00.000Z",
      state: index % 10 === 0 ? "denied" : "done",
      stateVersion: 2 as const,
      reason: index % 10 === 0 ? ("failed" as const) : null,
      sequence: String(index + 1),
    }))
    const ciphertext = await encryptAge(
      new TextEncoder().encode(JSON.stringify({ version: 1, entries })),
      age.recipient
    )
    const sha256 = (data: Uint8Array | string): string =>
      createHash("sha256").update(data).digest("hex")
    const erasures = join(root, "erasures")
    // One ciphertext on disk: the batches share the same content and differ in their signed envelope.
    const shared = join(root, "shared.age")
    writeFileSync(shared, ciphertext, { mode: 0o600 })
    mkdirSync(erasures, { mode: 0o700 })
    const firstAt = Date.parse("2026-12-24T10:05:00.000Z")
    for (let index = 0; index < BATCHES; index += 1) {
      const coverageAt = new Date(firstAt + index).toISOString()
      const envelope = parseErasureEnvelope(
        signJson(
          {
            version: 1 as const,
            sequence: String(ENTRIES),
            coverageAt,
            ciphertextSha256: sha256(ciphertext),
            ciphertextSize: String(ciphertext.byteLength),
            keyRef: KEY_REF,
          },
          signing.privateKey
        ),
        signing.publicKey,
        ciphertext
      )
      const key = `${coverageAt.replace(/[-:.]/g, "")}-${String(index).padStart(4, "0")}`
      const directory = join(erasures, key)
      mkdirSync(directory, { mode: 0o700 })
      writeFileSync(join(directory, "envelope.json"), JSON.stringify(envelope), { mode: 0o600 })
      linkSync(shared, join(directory, "ciphertext.age"))
    }
    const config = join(root, "config")
    mkdirSync(config, { mode: 0o700 })
    const configCiphertext = await encryptAge(
      new TextEncoder().encode(
        JSON.stringify({ version: 4, secrets: {}, signingPublicKeys: keys })
      ),
      age.recipient
    )
    writeFileSync(join(config, "config-v4.json.enc"), configCiphertext, { mode: 0o600 })
    const backup = await createLocalBackup({
      connectionString: database.backupUrl,
      directory: join(root, "backups"),
      kind: "manual",
      configVersion: 4,
      configSha256: sha256(configCiphertext),
      configSize: String(configCiphertext.byteLength),
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: KEY_REF,
      clock: new ManualClock("2026-12-24T10:00:00.000Z"),
      erasureDestination: createLocalErasureDestination(join(root, "backup-erasures")),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    })
    const run = spawnSync(
      process.execPath,
      [
        `--max-old-space-size=${HEAP_MB}`,
        "--conditions=development",
        "--input-type=module",
        "-e",
        CHILD,
      ],
      {
        cwd: PACKAGE,
        encoding: "utf8",
        timeout: 900_000,
        env: {
          PATH: process.env.PATH,
          FIXTURE: JSON.stringify({
            backup: backup.backupDirectory,
            erasures,
            config,
            identity: age.identity,
            keys,
            inventory: {
              activeVersion: 4,
              minimumVersion: 4,
              packages: {
                "4": {
                  sha256: sha256(configCiphertext),
                  size: String(configCiphertext.byteLength),
                },
              },
            },
            authorization: {
              ownerConfirmation: {
                kind: "restoration",
                owner: "owner",
                backupId: backup.manifest.id,
                confirmedAt: "2026-12-25T11:00:00.000Z",
              },
              window: { from: "2026-12-24T00:00:00.000Z", to: "2026-12-26T00:00:00.000Z" },
            },
          }),
        },
      }
    )
    expect(run.stderr).not.toContain("heap")
    expect(run.status, run.stderr).toBe(0)
    const result = JSON.parse(run.stdout.trim()) as {
      batches: number
      entries: number
      maxSequence: string
      peakMB: number
    }
    expect(result).toMatchObject({
      batches: BATCHES,
      entries: ENTRIES,
      maxSequence: String(ENTRIES),
    })
    expect(result.peakMB).toBeLessThan(HEAP_MB)
  }, 950_000)
})

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, describe, expect, it } from "vitest"

import { setupTestDatabase } from "../../db/src/testing/test-database.ts"
import { ManualClock } from "./clock.ts"
import { encryptAge, generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { createLocalBackup, createLocalErasureDestination } from "./index.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"

// About 13 months of hourly exports.
const BATCHES = 9_700
const ENTRIES = 1_000
// Memory of the job in the operator guide, and a heap well below it.
const DOCUMENTED_MB = 1_024
const HEAP_MB = 512
const KEY_REF = "host-ed25519:test-1"
const PACKAGE = fileURLToPath(new URL("..", import.meta.url))

// A process of its own isolates the measurement. Each batch is encrypted and signed when it is read:
// no two ciphertexts are equal, as in real exports, and 2.6 GB never reach the disk of the runner.
const CHILD = `
const fixture = JSON.parse(process.env.FIXTURE)
const { createHash } = await import("node:crypto")
const { encryptAge, signJson, validateRestorationBundle } = await import("./src/index.ts")
const id = (prefix, index) => prefix + "0000000-0000-4000-8000-" + String(index + 1).padStart(12, "0")
const entries = Array.from({ length: fixture.entries }, (_value, index) => ({
  organizationId: fixture.organizationId,
  operationId: id("0", index),
  messageId: id("1", index),
  occurredAt: "2026-12-24T09:00:00.000Z",
  state: index % 10 === 0 ? "denied" : "done",
  stateVersion: 2,
  reason: index % 10 === 0 ? "failed" : null,
  sequence: String(index + 1),
}))
const clear = new TextEncoder().encode(JSON.stringify({ version: 1, entries }))
const firstAt = Date.parse("2026-12-24T10:05:00.000Z")
const destination = {
  list: async () => Array.from({ length: fixture.batches }, (_value, index) => String(index)),
  read: async (key) => {
    const ciphertext = await encryptAge(clear, fixture.recipient)
    return {
      ciphertext,
      envelope: signJson({
        version: 1,
        sequence: String(fixture.entries),
        coverageAt: new Date(firstAt + Number(key)).toISOString(),
        ciphertextSha256: createHash("sha256").update(ciphertext).digest("hex"),
        ciphertextSize: String(ciphertext.byteLength),
        keyRef: fixture.keyRef,
      }, fixture.privateKey),
    }
  },
}
const started = Date.now()
const bundle = await validateRestorationBundle({
  ...fixture.bundle,
  clock: { now: async () => new Date("2026-12-25T12:00:00.000Z") },
  erasureSources: [{ kind: "erasures", destination }],
  source: { kind: "total-loss", lossAt: new Date("2026-12-25T12:00:00.000Z") },
})
console.log(JSON.stringify({
  batches: bundle.batches.length,
  entries: bundle.erasures.entries.length,
  failed: bundle.erasures.failedRequests.length,
  maxSequence: bundle.erasures.maxSequence,
  seconds: Math.round((Date.now() - started) / 1000),
  peakMB: Math.round(process.resourceUsage().maxRSS / 1024),
}))
`

describe("union of a year of cumulative batches (Spec 004, 8.1, T31)", () => {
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
    const config = join(root, "config")
    mkdirSync(config, { mode: 0o700 })
    const ciphertext = await encryptAge(
      new TextEncoder().encode(
        JSON.stringify({ version: 4, secrets: {}, signingPublicKeys: keys })
      ),
      age.recipient
    )
    writeFileSync(join(config, "config-v4.json.enc"), ciphertext, { mode: 0o600 })
    const configPackage = {
      sha256: createHash("sha256").update(ciphertext).digest("hex"),
      size: String(ciphertext.byteLength),
    }
    const backup = await createLocalBackup({
      connectionString: database.backupUrl,
      directory: join(root, "backups"),
      kind: "manual",
      configVersion: 4,
      configSha256: configPackage.sha256,
      configSize: configPackage.size,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: KEY_REF,
      clock: new ManualClock("2026-12-24T10:00:00.000Z"),
      erasureDestination: createLocalErasureDestination(join(root, "erasures")),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    })
    const fixture = {
      batches: BATCHES,
      entries: ENTRIES,
      organizationId,
      recipient: age.recipient,
      privateKey: signing.privateKey,
      keyRef: KEY_REF,
      bundle: {
        backupDirectory: backup.backupDirectory,
        signingPublicKeys: keys,
        ageIdentity: age.identity,
        maxCoverageGapMs: 8 * 24 * 3_600_000,
        config: {
          directory: config,
          inventory: { activeVersion: 4, minimumVersion: 4, packages: { "4": configPackage } },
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
      },
    }
    const child = spawnSync(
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
        env: { PATH: process.env.PATH, FIXTURE: JSON.stringify(fixture) },
      }
    )
    expect(child.status, child.stderr).toBe(0)
    const { seconds, peakMB, ...union } = JSON.parse(child.stdout) as Record<string, number>
    expect(union).toEqual({
      batches: BATCHES,
      entries: ENTRIES,
      failed: ENTRIES / 10,
      maxSequence: String(ENTRIES),
    })
    process.stderr.write(`union: ${peakMB} MB, ${seconds} s\n`)
    expect(peakMB).toBeLessThan(DOCUMENTED_MB)
  }, 950_000)
})

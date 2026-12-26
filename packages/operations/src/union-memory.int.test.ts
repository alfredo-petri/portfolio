import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, describe, expect, inject, it } from "vitest"

import { runMigrations } from "@portfolio/db"
import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"

import { setupTestDatabase } from "../../db/src/testing/test-database.ts"
import { ManualClock } from "./clock.ts"
import { encryptAge, generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { createLocalBackup, createLocalErasureDestination } from "./index.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"

// About 13 months of hourly exports.
const BATCHES = 9_700
const ENTRIES = 1_000
const KEY_REF = "host-ed25519:test-1"
const GUIDE = fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url))
const PACKAGE = fileURLToPath(new URL("..", import.meta.url))

// The operator plans the memory of the job and the authorized window with these numbers.
const documentedLimits = (): { megabytes: number; seconds: number } => {
  const match =
    /Com 9\.700 lotes de mil pedidos, cada etapa usa no máximo (\d+) MB e (\d+) minutos/.exec(
      readFileSync(GUIDE, "utf8")
    )
  if (!match) throw new Error("the guide does not say the limits of a stage")
  return { megabytes: Number(match[1]), seconds: Number(match[2]) * 60 }
}

// A process of its own isolates the measurement of each stage. Each batch is encrypted and signed
// when it is read: no two ciphertexts are equal, as in real exports, and 2.6 GB never reach the disk.
const CHILD = `
const { batches, ...fixture } = JSON.parse(process.env.FIXTURE)
const { createHash } = await import("node:crypto")
const { encryptAge, signJson } = await import("./src/index.ts")
const { runRestorationStage } = await import("./src/staged-restoration.ts")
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
const kept = new Map()
const destination = {
  list: async () => Array.from({ length: batches }, (_value, index) => String(index)),
  read: async (key) => {
    // The execution reads the same batches as its simulation; nothing else needs them twice.
    const stored = kept.get(key) ?? (await encrypt(key))
    if (fixture.execute) kept.set(key, stored)
    return stored
  },
}
const encrypt = async (key) => {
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
}
const run = (confirmationCode) => runRestorationStage(fixture.stage, {
  ...fixture.options,
  confirmationCode,
  bundle: {
    ...fixture.bundle,
    clock: { now: async () => new Date("2026-12-25T12:00:00.000Z") },
    erasureSources: [{ kind: "erasures", destination }],
    source: { kind: "total-loss", lossAt: new Date("2026-12-25T12:00:00.000Z") },
  },
})
const started = Date.now()
const { preview } = await run()
if (fixture.execute) await run(preview.confirmationCode)
console.log(JSON.stringify({
  erasures: preview.erasures,
  sequence: preview.coverage.latestSequence,
  seconds: Math.round((Date.now() - started) / 1000),
  megabytes: Math.round(process.resourceUsage().maxRSS / 1024),
}))
`

describe("union of a year of cumulative batches (Spec 004, 8.1, T31)", () => {
  const database = setupTestDatabase()
  const tools = createPgToolWrappers()
  const root = mkdtempSync(join(tmpdir(), "portfolio-union-memory-"))
  const memory = mkdtempSync("/dev/shm/portfolio-union-memory-")
  const target = uniqueTestDatabaseName("portfolio_test_union")
  afterAll(async () => {
    tools.cleanup()
    for (const path of [root, memory]) rmSync(path, { recursive: true, force: true })
    await dropDatabase(inject("adminDatabaseUrl"), target)
  })

  it("plans the load and the merge inside the documented memory and time", async () => {
    const limits = documentedLimits()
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
    const url = await createEmptyDatabase(inject("adminDatabaseUrl"), target)
    const { rows } = await database.pool.query<{ hash: string }>(
      "select md5(string_agg(hash, ',' order by id)) as hash from drizzle.__drizzle_migrations"
    )
    const fixture = {
      entries: ENTRIES,
      organizationId,
      recipient: age.recipient,
      privateKey: signing.privateKey,
      keyRef: KEY_REF,
      options: {
        directory: root,
        connectionString: url,
        expectedMigrationsHash: rows[0]!.hash,
        incident: { noIncident: true },
        tempRoot: memory,
        pgRestoreBinary: tools.pgRestore,
      },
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
    const run = (stage: "load" | "merge", batches: number, execute = false) => {
      const child = spawnSync(
        process.execPath,
        ["--conditions=development", "--input-type=module", "-e", CHILD],
        {
          cwd: PACKAGE,
          encoding: "utf8",
          timeout: 900_000,
          env: { ...process.env, FIXTURE: JSON.stringify({ ...fixture, stage, batches, execute }) },
        }
      )
      expect(child.status, child.stderr).toBe(0)
      return JSON.parse(child.stdout) as {
        erasures: Record<string, number>
        sequence: string
        seconds: number
        megabytes: number
      }
    }
    const measure = (stage: "load" | "merge"): void => {
      const { seconds, megabytes, ...union } = run(stage, BATCHES)
      process.stderr.write(`plan of ${stage}: ${megabytes} MB, ${seconds} s\n`)
      expect(union).toEqual({
        erasures: {
          erase: ENTRIES * 0.9,
          keep: ENTRIES / 10,
          failed: ENTRIES / 10,
          conflicts: 0,
          pendingOperations: 0,
        },
        sequence: String(ENTRIES),
      })
      expect(megabytes, stage).toBeLessThanOrEqual(limits.megabytes)
      expect(seconds, stage).toBeLessThanOrEqual(limits.seconds)
    }
    measure("load")
    // The load itself does not depend on how many batches there are.
    run("load", 1, true)
    await runMigrations(url)
    measure("merge")
  }, 950_000)
})

import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  countRemoteBatches,
  describeStored,
  downloadRestoration,
  listRemoteBackupSets,
  type DownloadReport,
} from "./backup-download.ts"
import { inspectBatches, requireComparedBatches } from "./batch-acquisition.ts"
import { describeLoss } from "./cli/support.ts"
import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createLocalErasureDestination, verifyStoredErasureBatch } from "./erasure-destination.ts"
import { setAsideBatch } from "./rejected-batches.ts"
import { ObjectStorageError, type S3ObjectStorage } from "./s3.ts"
import { withFault } from "./testing/fs-faults.ts"

const KEY_REF = "host-ed25519:test-1"
const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse("2026-12-26T12:00:00.000Z")
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

// The storage dates its objects and its listings, and may lose an object after listing it.
type Stored = {
  bytes: Uint8Array
  modifiedAt: Date | null
  vanishes?: boolean
  // The storage answers 503 to each request, or the process dies at it.
  fails?: "unavailable" | "killed"
}

describe("batches that lost a part, in the download of a restoration (Spec 004, 8.1)", () => {
  const signing = generateEd25519KeyPair()
  const signingPublicKeys = { [KEY_REF]: signing.publicKey }
  const config = bytesOf("synthetic package")
  let objects: Map<string, Stored>
  let directory: string
  let listedAt: Date | null
  let requested: string[]

  const storage: S3ObjectStorage = {
    putObject: async () => undefined,
    getObject: async (key) => {
      requested.push(key)
      const found = objects.get(key)
      if (found?.fails === "unavailable") throw new ObjectStorageError(503)
      if (found?.fails === "killed") throw new Error("killed")
      if (!found || found.vanishes) throw new ObjectStorageError(404)
      return found.bytes
    },
    listKeys: async (prefix) => [...objects.keys()].filter((key) => key.startsWith(prefix)).sort(),
    listObjects: async (prefix) =>
      [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, { modifiedAt }]) => ({ key, modifiedAt })),
    listedAt: () => listedAt,
  }
  const put = (key: string, bytes: Uint8Array, modifiedAt: Date | null = new Date(NOW)): void => {
    objects.set(key, { bytes, modifiedAt })
  }
  const batch = (
    name: string,
    {
      age,
      sequence = "1",
      parts = ["envelope.json", "ciphertext.age"],
    }: {
      age: number
      sequence?: string
      parts?: string[]
    }
  ): void => {
    const createdAt = new Date(NOW - age)
    const ciphertext = bytesOf(`ciphertext ${sequence} of ${name.split("/").at(-1)}`)
    const envelope = signJson(
      {
        version: 1 as const,
        sequence,
        coverageAt: createdAt.toISOString(),
        ciphertextSha256: sha256(ciphertext),
        ciphertextSize: String(ciphertext.byteLength),
        keyRef: KEY_REF,
      },
      signing.privateKey
    )
    const files = {
      "envelope.json": bytesOf(JSON.stringify(envelope)),
      "ciphertext.age": ciphertext,
    }
    for (const part of parts) put(`${name}/${part}`, files[part as keyof typeof files], createdAt)
  }
  const keyOf = (age: number): string =>
    `${new Date(NOW - age).toISOString().replace(/[-:.]/g, "")}-0123456789abcdef`
  const download = (
    set = "daily/2026-12-26",
    options: { hostBatches?: string; offline?: boolean } = {}
  ): Promise<DownloadReport> =>
    downloadRestoration({
      ...{ storage, set, directory, signingPublicKeys, ...options },
      inventory: {
        activeVersion: 1,
        minimumVersion: 1,
        pendingPublication: false,
        packages: { "1": { sha256: sha256(config), size: String(config.byteLength) } },
      },
    })
  const isReadable = (name: string): Promise<boolean> => {
    const [kind, key] = name.split("/") as [string, string]
    return createLocalErasureDestination(join(directory, kind))
      .read(key)
      .then(
        () => true,
        () => false
      )
  }
  const snapshot = (name: string): Record<string, string> =>
    Object.fromEntries(
      readdirSync(join(directory, name))
        .sort()
        .map((file) => [file, readFileSync(join(directory, name, file), "utf8")])
    )

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "portfolio-download-"))
    listedAt = new Date(NOW)
    requested = []
    objects = new Map()
    const snapshotAt = new Date(NOW - 60_000).toISOString()
    const id = "20261226T115900Z-abcdef"
    const files = {
      dump: bytesOf("age-encryption.org/v1\nsynthetic dump"),
      baseline: bytesOf("age-encryption.org/v1\nsynthetic baseline"),
    }
    const described = (name: string, bytes: Uint8Array) => ({
      ...{ name, sha256: sha256(bytes), size: String(bytes.byteLength), encryptedAt: snapshotAt },
    })
    const manifest = signJson(
      {
        ...{ version: 1 as const, id, kind: "external" as const, snapshotAt, erasureSequence: "1" },
        ...{
          configVersion: 1,
          configSha256: sha256(config),
          configSize: String(config.byteLength),
        },
        keyRef: KEY_REF,
        files: {
          dump: described("database.dump.age", files.dump),
          baseline: described("baseline.json.age", files.baseline),
        },
      },
      signing.privateKey
    )
    put("daily/2026-12-26/backup-manifest.json", bytesOf(JSON.stringify(manifest)))
    put(`daily/2026-12-26/${id}/database.dump.age`, files.dump)
    put(`daily/2026-12-26/${id}/baseline.json.age`, files.baseline)
    put("config/config-v1.json.enc", config)
    // The newest complete batch, which may come from a registry that was damaged.
    batch(`erasures/${keyOf(60_000)}`, { age: 60_000, sequence: "9" })
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  const LOCK = 100 * DAY
  const ONLY = ["envelope.json"]
  it.each([
    ["just created", 2 * 60_000, "blocks"],
    ["one millisecond before the end of the lock", LOCK - 1, "blocks"],
    ["at the end of the lock", LOCK, "expired"],
    ["after the lock", LOCK + DAY, "expired"],
  ] as const)("an envelope without ciphertext, %s", async (_, age, outcome) => {
    const name = `erasures/${keyOf(age)}`
    batch(name, { age, parts: ONLY })
    const report = await download()
    const isExpired = outcome === "expired"
    expect(report.expired).toEqual(isExpired ? [name] : [])
    expect(report.incomplete).toEqual(
      isExpired ? [] : [{ key: name, blocking: true, reason: "lost" }]
    )
    // What blocks stays in the working directory, where the restoration cannot read it.
    expect(existsSync(join(directory, name))).toBe(!isExpired)
    expect(await isReadable(name)).toBe(false)
  })

  it.each([
    [
      "the storage does not date the object",
      () => (objects.get(`${old}/envelope.json`)!.modifiedAt = null),
    ],
    ["the storage does not date the listing", () => (listedAt = null)],
    [
      "the object is newer than what its name says",
      () => (objects.get(`${old}/envelope.json`)!.modifiedAt = new Date(NOW - DAY)),
    ],
    [
      "no complete batch replaces it",
      () => {
        for (const key of [...objects.keys()])
          if (key.startsWith(`erasures/${keyOf(60_000)}`)) objects.delete(key)
      },
    ],
    [
      "its envelope does not verify",
      () => put(`${old}/envelope.json`, bytesOf("{}"), new Date(NOW - LOCK - DAY)),
    ],
  ])("blocks an old envelope without ciphertext when %s", async (_, change) => {
    batch(old, { age: LOCK + DAY, parts: ONLY })
    change()
    const report = await download()
    expect(report.expired).toEqual([])
    expect(report.incomplete).toEqual([{ key: old, blocking: true, reason: "lost" }])
    expect(readdirSync(join(directory, old))).toEqual(ONLY)
  })
  const old = `erasures/${keyOf(LOCK + DAY)}`

  it("blocks an expired envelope that says more than the newest complete batch", async () => {
    batch(old, { age: LOCK + DAY, sequence: "10", parts: ONLY })
    const report = await download()
    expect(report.expired).toEqual([])
    expect(report.incomplete).toEqual([{ key: old, blocking: true, reason: "lost" }])
  })

  it("never takes a batch of hold/ for an expired one", async () => {
    const name = `hold/${keyOf(LOCK + DAY)}`
    batch(name, { age: LOCK + DAY, parts: ONLY })
    const report = await download()
    expect(report.expired).toEqual([])
    expect(report.incomplete).toEqual([{ key: name, blocking: true, reason: "lost" }])
  })

  it.each([
    // Only a verified envelope proves what the batch lost by the end of its lock.
    ["the ciphertext", ["ciphertext.age"], true],
    ["the envelope", ["envelope.json"], false],
    ["both files", ["envelope.json", "ciphertext.age"], false],
  ])(
    "blocks a batch that lost %s between the listing and the download",
    async (_, gone, oldExpires) => {
      const recent = `erasures/${keyOf(DAY)}`
      for (const [name, age] of [
        [recent, DAY],
        [old, LOCK + DAY],
      ] as const) {
        batch(name, { age })
        for (const file of gone) objects.get(`${name}/${file}`)!.vanishes = true
      }
      const report = await download()
      // The lifecycle removes the old one while the download runs, and nothing else may. Without its
      // envelope, the old one is damage even after the lock, not an expiration.
      const incomplete: DownloadReport["incomplete"] = [
        { key: recent, blocking: true, reason: "lost" as const },
        ...(oldExpires ? [] : [{ key: old, blocking: true, reason: "lost" as const }]),
      ]
      incomplete.sort((left, right) => (left.key < right.key ? -1 : 1))
      expect(report.expired).toEqual(oldExpires ? [old] : [])
      expect(report.incomplete).toEqual(incomplete)
      expect(await isReadable(recent)).toBe(false)
      // The next listing does not know it any more, and it still blocks: it is not a stopped upload.
      for (const key of [...objects.keys()]) if (key.startsWith(recent)) objects.delete(key)
      await download()
      const local = createLocalErasureDestination(join(directory, "erasures"))
      expect(await local.list!()).toContain(recent.split("/")[1])
      expect(await local.residues!()).toEqual([])
    }
  )

  it("keeps an old batch blocked when both parts vanish after the lock and the newer batch has a lower sequence", async () => {
    const name = `erasures/${keyOf(LOCK + DAY)}`
    // The newest complete batch has sequence 9; the name of this one is older than its lock.
    batch(name, { age: LOCK + DAY, sequence: "10" })
    for (const file of ["envelope.json", "ciphertext.age"]) {
      objects.get(`${name}/${file}`)!.vanishes = true
    }
    const first = await download()
    expect(first.expired).toEqual([])
    expect(first.incomplete).toEqual([{ key: name, blocking: true, reason: "lost" }])
    const evidence = snapshot(name)
    expect(existsSync(join(directory, name))).toBe(true)
    expect(await isReadable(name)).toBe(false)
    // The next listings do not know it any more; the key date proves nothing about its sequence.
    for (const file of ["envelope.json", "ciphertext.age"]) objects.delete(`${name}/${file}`)
    for (const repeat of ["first", "second"]) {
      const again = await download()
      expect(again.expired, repeat).toEqual([])
      expect(again.incomplete, repeat).toEqual([{ key: name, blocking: true, reason: "lost" }])
      expect(snapshot(name), repeat).toEqual(evidence)
      expect(existsSync(join(directory, name)), repeat).toBe(true)
    }
  })

  it("keeps blocking and the local evidence while only the ciphertext stays in the storage", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY })
    objects.get(`${name}/envelope.json`)!.vanishes = true
    const first = await download()
    const lost = [{ key: name, blocking: true, reason: "lost" as const }]
    expect(first.expired).toEqual([])
    expect(first.incomplete).toEqual(lost)
    const evidence = snapshot(name)
    expect(Object.keys(evidence).length).toBeGreaterThan(0)
    expect(await isReadable(name)).toBe(false)
    // The envelope that was listed is gone from the storage; only its ciphertext remains.
    objects.delete(`${name}/envelope.json`)
    for (const repeat of ["first", "second"]) {
      const again = await download()
      expect(again.expired, repeat).toEqual([])
      expect(again.incomplete, repeat).toEqual(lost)
      expect(snapshot(name), repeat).toEqual(evidence)
      expect(await isReadable(name), repeat).toBe(false)
    }
    // An intact pair repairs the evidence and stops blocking.
    batch(name, { age: DAY })
    const repaired = await download()
    expect(repaired).toMatchObject({ incomplete: [], expired: [], setAside: [] })
    expect(await isReadable(name)).toBe(true)
  })

  it("stops blocking the lost batch after the owner sets it aside", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY })
    objects.get(`${name}/envelope.json`)!.vanishes = true
    expect((await download()).incomplete).toEqual([{ key: name, blocking: true, reason: "lost" }])
    objects.delete(`${name}/envelope.json`)
    const aside = (confirmationCode?: string) =>
      setAsideBatch({
        ...{ storage, directory, name, signingPublicKeys, confirmationCode },
        target: { endpoint: "https://example.com", bucket: "backups" },
      })
    const { confirmationCode } = await aside()
    expect((await aside(confirmationCode)).executed).toBe(true)
    const report = await download()
    expect(report).toMatchObject({ incomplete: [], expired: [], setAside: [name] })
    expect(existsSync(join(directory, "rejected", name))).toBe(true)
    const again = await download()
    expect(again).toMatchObject({ incomplete: [], expired: [], setAside: [name] })
  })

  it("keeps a stopped upload as it was: reported, and refused only when nothing covers it", async () => {
    const [older, newer] = [keyOf(DAY), keyOf(-DAY)].map((key) => `erasures/${key}`)
    for (const name of [older!, newer!]) batch(name, { age: DAY, parts: ["ciphertext.age"] })
    const expected = [
      { key: older, blocking: false, reason: "interrupted" },
      { key: newer, blocking: true, reason: "interrupted" },
    ] as const
    expect((await download()).incomplete).toEqual(expected)
    // Repeated downloads keep it a stopped upload, not a damaged batch.
    expect((await download()).incomplete).toEqual(expected)
  })

  it("reports a stopped upload that disappears during the download", async () => {
    const name = `erasures/${keyOf(-DAY)}`
    batch(name, { age: DAY, parts: ["ciphertext.age"] })
    objects.get(`${name}/ciphertext.age`)!.vanishes = true
    expect((await download()).incomplete).toEqual([
      { key: name, blocking: true, reason: "interrupted" },
    ])
  })

  it("lets the owner set aside what is left under the lock, and does not bring it back", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ONLY })
    expect((await download()).incomplete).toHaveLength(1)
    const aside = (confirmationCode?: string) =>
      setAsideBatch({
        ...{ storage, directory, name, signingPublicKeys, confirmationCode },
        target: { endpoint: "https://example.com", bucket: "backups" },
      })
    const { confirmationCode, summary } = await aside()
    expect(summary.join("\n")).toContain("covered: ")
    expect((await aside(confirmationCode)).executed).toBe(true)
    expect(readFileSync(join(directory, "state/audit.jsonl"), "utf8")).toContain(name)
    const report = await download()
    expect(report).toMatchObject({ incomplete: [], expired: [], setAside: [name] })
    expect(existsSync(join(directory, name))).toBe(false)
    // Another envelope under the same name is something that the owner has not seen.
    batch(name, { age: DAY, sequence: "2", parts: ONLY })
    expect((await download()).incomplete).toHaveLength(1)
  })

  it("does not set aside a batch that the storage can complete", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ONLY })
    await download()
    batch(name, { age: DAY })
    await expect(
      setAsideBatch({
        ...{ storage, directory, name, signingPublicKeys },
        target: { endpoint: "https://example.com", bucket: "backups" },
      })
    ).rejects.toThrow("is still in the storage")
  })

  const FILES = ["envelope.json", "ciphertext.age"] as const
  const vanish = (name: string, ...files: readonly string[]): void => {
    for (const file of files) objects.get(`${name}/${file}`)!.vanishes = true
  }
  const lostOf = (...names: string[]) =>
    names.map((key) => ({ key, blocking: true, reason: "lost" as const }))

  it("records a loss before the download goes on, so that a failure does not forget it", async () => {
    const [name, broken] = [keyOf(DAY), keyOf(2 * DAY)].map((key) => `erasures/${key}`)
    batch(name!, { age: DAY })
    vanish(name!, "envelope.json")
    batch(broken!, { age: 2 * DAY })
    put(`${broken}/ciphertext.age`, bytesOf("not what was signed"))
    await expect(download()).rejects.toThrow("is invalid")
    objects.delete(`${name}/envelope.json`)
    batch(broken!, { age: 2 * DAY })
    expect((await download()).incomplete).toEqual(lostOf(name!))
  })

  it("does not turn a loss into a stopped upload when a repair is interrupted", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY })
    vanish(name, "envelope.json")
    await download()
    batch(name, { age: DAY })
    const target = `${name}/envelope.json`
    await expect(
      withFault({ method: "renameSync", code: "EIO", path: target }, download)
    ).rejects.toThrow("EIO")
    const local = createLocalErasureDestination(join(directory, "erasures"))
    expect(await local.residues!()).toEqual([])
    objects.delete(target)
    expect((await download()).batches.erasures).toBe(1)
    expect((await download()).incomplete).toEqual(lostOf(name))
  })

  it("does not turn a loss into a stopped upload when its record is interrupted", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ["ciphertext.age"] })
    expect((await download()).incomplete).toMatchObject([{ key: name, reason: "interrupted" }])
    // The upload goes on, and the storage loses its envelope and part of its ciphertext.
    batch(name, { age: DAY })
    vanish(name, "envelope.json")
    put(`${name}/ciphertext.age`, bytesOf(`ciphertext of another upload, ${"longer ".repeat(20)}`))
    const path = `${name}/ciphertext.age`
    await expect(withFault({ method: "renameSync", code: "EIO", path }, download)).rejects.toThrow(
      "EIO"
    )
    objects.delete(`${name}/envelope.json`)
    expect((await download()).incomplete).toEqual(lostOf(name))
  })

  it("puts together what is here and what the storage has, and never gives up better bytes", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ["envelope.json"] })
    expect((await download()).incomplete).toEqual(lostOf(name))
    const evidence = snapshot(name)
    // The envelope of the storage is damaged now, and its ciphertext is of something else.
    put(`${name}/envelope.json`, bytesOf("{"))
    vanish(name, "envelope.json")
    put(`${name}/ciphertext.age`, bytesOf("other"))
    expect((await download()).incomplete).toEqual(lostOf(name))
    expect(snapshot(name)).toMatchObject(evidence)
    for (const file of FILES) objects.delete(`${name}/${file}`)
    batch(name, { age: DAY, parts: ["ciphertext.age"] })
    expect(await download()).toMatchObject({ incomplete: [], batches: { erasures: 2 } })
    expect(await isReadable(name)).toBe(true)
  })

  it("does not let the end of the lock forget a loss that was seen before it", async () => {
    const name = `erasures/${keyOf(LOCK - DAY)}`
    batch(name, { age: LOCK - DAY, parts: ONLY })
    expect((await download()).incomplete).toEqual(lostOf(name))
    listedAt = new Date(NOW + 2 * DAY)
    expect(await download()).toMatchObject({ expired: [], incomplete: lostOf(name) })
  })

  it("does not take for expired an envelope that reaches further than the newest batch", async () => {
    // Its sequence is lower, and its coverage is later: the newest one was read before it.
    batch(old, { age: 1_000, parts: ONLY })
    objects.get(`${old}/envelope.json`)!.modifiedAt = new Date(NOW - LOCK - DAY)
    expect(await download()).toMatchObject({ expired: [], incomplete: lostOf(old) })
  })

  it("reports a damaged batch that the storage never lists", async () => {
    const name = `hold/${keyOf(DAY)}`
    batch(name, { age: DAY })
    await download()
    for (const file of FILES) objects.delete(`${name}/${file}`)
    // Complete here, so nothing is lost with the storage.
    expect((await download()).incomplete).toEqual([])
    writeFileSync(join(directory, name, "ciphertext.age"), "truncated")
    for (const _ of ["first", "second"]) {
      expect((await download()).incomplete).toEqual(lostOf(name))
    }
  })

  it("refuses two signed versions of a batch instead of choosing one", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ONLY })
    await download()
    const evidence = snapshot(name)
    batch(name, { age: DAY, sequence: "2" })
    await expect(download()).rejects.toThrow("has two signed versions")
    expect(snapshot(name)).toEqual(evidence)
  })

  it("asks the owner again about another version of a batch that was set aside", async () => {
    const name = `erasures/${keyOf(DAY)}`
    const aside = (confirmationCode?: string) =>
      setAsideBatch({
        ...{ storage, directory, name, signingPublicKeys, confirmationCode },
        target: { endpoint: "https://example.com", bucket: "backups" },
      })
    batch(name, { age: DAY, parts: ONLY })
    await download()
    await aside((await aside()).confirmationCode)
    // Only a ciphertext, which the owner has not seen: what was signed is still a loss.
    objects.delete(`${name}/envelope.json`)
    put(`${name}/ciphertext.age`, bytesOf("another version"))
    expect(await download()).toMatchObject({ incomplete: lostOf(name), setAside: [] })
    await aside((await aside()).confirmationCode)
    expect(await download()).toMatchObject({ incomplete: [], setAside: [name] })
    expect(readdirSync(join(directory, "rejected/erasures"))).toHaveLength(2)
    // The first version again is not news either.
    objects.delete(`${name}/ciphertext.age`)
    batch(name, { age: DAY, parts: ONLY })
    expect(await download()).toMatchObject({ incomplete: [], setAside: [name] })
  })

  it.each(["EACCES", "EIO"])("stops at a local file that it cannot read (%s)", async (code) => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ONLY })
    await download()
    const evidence = snapshot(name)
    const path = `${name}/envelope.json`
    // While it lists what is here, and while it compares it with the storage.
    for (const at of [1, 2]) {
      await expect(
        withFault({ method: "readFileSync", code, path, at }, download),
        `read ${at}`
      ).rejects.toMatchObject({ code })
      expect(snapshot(name)).toEqual(evidence)
    }
    await expect(
      withFault({ method: "readdirSync", code, path: name }, download)
    ).rejects.toMatchObject({ code })
    const aside = (confirmationCode?: string) =>
      setAsideBatch({
        ...{ storage, directory, name, signingPublicKeys, confirmationCode },
        target: { endpoint: "https://example.com", bucket: "backups" },
      })
    await aside((await aside()).confirmationCode)
    // The decision of the owner cannot be read: it is not a new loss, and not a decision either.
    await expect(
      withFault({ method: "readFileSync", code, path: `rejected/${path}` }, download)
    ).rejects.toMatchObject({ code })
    expect(await download()).toMatchObject({ incomplete: [], setAside: [name] })
    expect(existsSync(join(directory, name))).toBe(false)
  })

  it.each(["EACCES", "EIO"])(
    "does not mix two backups when it cannot read one (%s)",
    async (code) => {
      await download()
      const path = "backup/backup-manifest.json"
      await expect(
        withFault({ method: "readFileSync", code, path, at: 1 }, download)
      ).rejects.toMatchObject({ code })
    }
  )

  // --- what the storage said is on the disk before the next question
  const remove = (name: string): void => {
    for (const file of FILES) objects.delete(`${name}/${file}`)
  }
  const fail = (name: string, file: string, how: Stored["fails"] = "unavailable"): void => {
    objects.get(`${name}/${file}`)!.fails = how
  }
  const answer = (name: string): void => {
    for (const file of FILES) delete objects.get(`${name}/${file}`)?.fails
  }
  const asideOf = async (name: string): Promise<string> => {
    const run = (confirmationCode?: string) =>
      setAsideBatch({
        ...{ storage, directory, name, signingPublicKeys, confirmationCode },
        target: { endpoint: "https://example.com", bucket: "backups" },
      })
    const { confirmationCode, summary } = await run()
    expect((await run(confirmationCode)).executed).toBe(true)
    return summary.join("\n")
  }
  // The restoration reads every batch of the directory and refuses all of them for one that fails.
  const isAccepted = async (kind = "erasures"): Promise<boolean> => {
    const local = createLocalErasureDestination(join(directory, kind))
    const names = await local.list!()
    const read = await Promise.allSettled(
      names.map((key) =>
        verifyStoredErasureBatch({
          ...{ destination: local, key, signingPublicKey: signing.publicKey },
        })
      )
    )
    const isVersion = names.some((name) => /\.\d+$/.test(name))
    return read.every(({ status }) => status === "fulfilled") && !isVersion
  }

  it("does not let an intact copy hide another signed version under the same key", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, sequence: "9" })
    await download()
    const kept = snapshot(name)
    batch(name, { age: DAY, sequence: "10" })
    for (const repeat of ["first", "second"]) {
      await expect(download(), repeat).rejects.toThrow("has two signed versions")
    }
    // Neither a storage that lost it nor one that has the first version again settles it.
    remove(name)
    await expect(download()).rejects.toThrow("has two signed versions")
    batch(name, { age: DAY, sequence: "9" })
    await expect(download()).rejects.toThrow("has two signed versions")
    expect(snapshot(name)).toEqual(kept)
    expect(snapshot(`${name}.2`)["envelope.json"]).toContain('"sequence":"10"')
    expect(await isAccepted()).toBe(false)
  })

  it("lets the owner settle two versions, and what was taken away still needs coverage", async () => {
    // Which version leaves, and the sequences of the one that is here and of the one in the storage.
    for (const [days, taken, here, there] of [
      [1, "", "9", "10"],
      [2, ".2", "11", "12"],
    ] as const) {
      const name = `erasures/${keyOf(days * DAY)}`
      const first = { age: days * DAY, sequence: here }
      const second = { age: days * DAY - 3_600_000, sequence: there }
      batch(name, first)
      await download()
      batch(name, second)
      await expect(download()).rejects.toThrow("has two signed versions")
      const summary = await asideOf(`${name}${taken}`)
      // Sequence 12 is above every other valid batch once it is out of the union.
      expect(summary.includes("NOT covered")).toBe(taken === ".2")
      const report = await download()
      expect(report.incomplete).toEqual([])
      expect(report.setAside).toEqual(taken === ".2" ? [name] : [])
      expect(await isAccepted()).toBe(true)
      const stays = taken === "" ? there : here
      expect(snapshot(name)["envelope.json"]).toContain(`"sequence":"${stays}"`)
      if (taken !== "") continue
      // The version that left is what the owner already decided about.
      batch(name, first)
      expect((await download()).setAside).toEqual([name])
      batch(name, second)
    }
  })

  it("compares an intact copy by its envelope alone, and only while the storage has it", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY })
    await download()
    requested = []
    expect(await download()).toMatchObject({ incomplete: [], batches: { erasures: 2 } })
    const asked = requested.filter((key) => key.startsWith("erasures/"))
    expect(asked.map((key) => key.split("/")[2])).toEqual(["envelope.json", "envelope.json"])
    // Unavailable is not the same as equal, and the next attempt settles it.
    fail(name, "envelope.json")
    await expect(download()).rejects.toThrow("object storage is unavailable")
    answer(name)
    expect((await download()).incomplete).toEqual([])
    // No longer listed: what was compared before is still complete here.
    remove(name)
    requested = []
    expect((await download()).incomplete).toEqual([])
    expect(requested.some((key) => key.startsWith(name))).toBe(false)
    expect(await isReadable(name)).toBe(true)
  })

  it.each([
    ["the envelope is gone and the ciphertext is unavailable", "vanishes", "unavailable"],
    ["the envelope arrives and the ciphertext is unavailable", "arrives", "unavailable"],
    ["the envelope is unavailable", "unavailable", null],
    ["the process dies at the first request", "killed", "killed"],
    ["the process dies after the envelope", "arrives", "killed"],
  ] as const)("keeps what the storage listed when %s", async (_, envelope, ciphertext) => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, sequence: "10" })
    if (envelope === "vanishes") vanish(name, "envelope.json")
    else if (envelope !== "arrives") fail(name, "envelope.json", envelope)
    if (ciphertext !== null) fail(name, "ciphertext.age", ciphertext)
    await expect(download()).rejects.toThrow()
    // Whoever ignores the failure of the download is stopped by the restoration.
    expect(await isAccepted()).toBe(false)
    // The storage only has a ciphertext then, which is not the one of the envelope.
    objects.delete(`${name}/envelope.json`)
    put(`${name}/ciphertext.age`, bytesOf("ciphertext of something else"))
    for (const repeat of ["first", "second"]) {
      expect((await download()).incomplete, repeat).toEqual(lostOf(name))
      expect(await isAccepted(), repeat).toBe(false)
    }
    // The envelope that arrived is not lost with the request of the other part.
    const kept = snapshot(name)["envelope.json"]!
    expect(kept.includes('"sequence":"10"')).toBe(envelope === "arrives")
    expect((await asideOf(name)).includes("sequence=10")).toBe(envelope === "arrives")
    expect(await download()).toMatchObject({ incomplete: [], setAside: [name] })
  })

  it.each(["envelope.json", "ciphertext.age"])(
    "goes on after %s was unavailable, as if nothing had happened",
    async (file) => {
      const name = `erasures/${keyOf(DAY)}`
      batch(name, { age: DAY, sequence: "8" })
      fail(name, file)
      await expect(download()).rejects.toThrow("object storage is unavailable")
      answer(name)
      expect(await download()).toMatchObject({ incomplete: [], batches: { erasures: 2 } })
      expect(readdirSync(join(directory, name)).sort()).toEqual([...FILES].sort())
      expect(await isAccepted()).toBe(true)
    }
  )

  it("completes a batch whose envelope arrived before the ciphertext was unavailable", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, sequence: "10" })
    fail(name, "ciphertext.age")
    await expect(download()).rejects.toThrow("object storage is unavailable")
    answer(name)
    objects.delete(`${name}/envelope.json`)
    expect(await download()).toMatchObject({ incomplete: [], latest: { sequence: "10" } })
  })

  it("judges by the lock a batch that left the storage before the next attempt", async () => {
    // [age at the first attempt, whether its envelope arrived, expected]
    for (const [age, arrives, isExpired] of [
      [LOCK - DAY, true, false],
      [LOCK - 60_000, true, true],
      [LOCK - 60_000, false, false],
      [LOCK + DAY, true, true],
    ] as const) {
      const name = `erasures/${keyOf(age)}`
      batch(name, { age })
      fail(name, arrives ? "ciphertext.age" : "envelope.json")
      listedAt = new Date(NOW)
      await expect(download()).rejects.toThrow("object storage is unavailable")
      remove(name)
      listedAt = new Date(NOW + 3_600_000)
      const report = await download()
      const label = `${age} ${arrives}`
      expect(report.expired, label).toEqual(isExpired ? [name] : [])
      expect(report.incomplete, label).toEqual(isExpired ? [] : lostOf(name))
      rmSync(join(directory, name), { recursive: true, force: true })
    }
  })

  it.each([
    ["the listing no longer had the envelope", "envelope.json", true],
    ["the listing no longer had the ciphertext", "ciphertext.age", true],
    ["the envelope vanished after the listing", "envelope.json", false],
  ])("keeps a loss under the lock when %s and the storage failed", async (_, file, isUnlisted) => {
    const name = `erasures/${keyOf(LOCK - 60_000)}`
    batch(name, { age: LOCK - 60_000 })
    fail(name, "ciphertext.age")
    await expect(download()).rejects.toThrow("object storage is unavailable")
    if (isUnlisted) objects.delete(`${name}/${file}`)
    else vanish(name, file)
    const other = FILES.find((one) => one !== file)!
    fail(name, other)
    await expect(download()).rejects.toThrow("object storage is unavailable")
    // The lock ends, and the storage removes the rest as it should.
    remove(name)
    listedAt = new Date(NOW + DAY)
    expect(await download()).toMatchObject({ expired: [], incomplete: lostOf(name) })
  })

  it("does not take a damaged envelope of the storage for the intact copy", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY })
    await download()
    put(`${name}/envelope.json`, bytesOf("{}"))
    await expect(download()).rejects.toThrow("versions")
    expect(await isReadable(name)).toBe(true)
    await asideOf(`${name}.2`)
    expect(await download()).toMatchObject({ incomplete: [], setAside: [name] })
  })

  it("does not take a stopped upload for a loss when the storage was unavailable", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ["ciphertext.age"] })
    fail(name, "ciphertext.age")
    await expect(download()).rejects.toThrow("object storage is unavailable")
    answer(name)
    expect((await download()).incomplete).toEqual([
      { key: name, blocking: false, reason: "interrupted" },
    ])
  })

  it("does not lose another version that appears after one was set aside", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ONLY })
    await download()
    await asideOf(name)
    batch(name, { age: DAY, sequence: "10" })
    fail(name, "ciphertext.age")
    await expect(download()).rejects.toThrow("object storage is unavailable")
    remove(name)
    expect((await download()).incomplete).toEqual(lostOf(name))
    expect(snapshot(name)["envelope.json"]).toContain('"sequence":"10"')
  })

  // --- which set is restored
  const held = (
    path: string,
    kind: "external" | "manual" | "pre-migration",
    { id = "20250101T000000Z-held", isFlat = true, sha = sha256(config) } = {}
  ): string => {
    const files = {
      dump: bytesOf(`age-encryption.org/v1\nheld dump ${id}`),
      baseline: bytesOf("age-encryption.org/v1\nheld baseline"),
    }
    const encryptedAt = "2025-01-01T00:00:00.000Z"
    const described = (name: string, bytes: Uint8Array) => ({
      ...{ name, sha256: sha256(bytes), size: String(bytes.byteLength), encryptedAt },
    })
    const manifest = signJson(
      {
        ...{ version: 1 as const, id, kind, snapshotAt: encryptedAt, erasureSequence: "1" },
        ...{ configVersion: 1, configSha256: sha, configSize: String(config.byteLength) },
        keyRef: KEY_REF,
        files: {
          dump: described("database.dump.age", files.dump),
          baseline: described("baseline.json.age", files.baseline),
        },
      },
      signing.privateKey
    )
    const base = isFlat ? path : `${path}/${id}`
    put(`${path}/backup-manifest.json`, bytesOf(JSON.stringify(manifest)))
    put(`${base}/database.dump.age`, files.dump)
    put(`${base}/baseline.json.age`, files.baseline)
    return id
  }
  const dropGfs = (): void => {
    for (const key of [...objects.keys()])
      if (/^(?:daily|erasures)\//.test(key)) objects.delete(key)
  }

  it("restores a set of hold/ when nothing else is left, in both layouts of a copy", async () => {
    dropGfs()
    const flat = held("hold/20250101T000000Z-held", "manual")
    const nested = held("hold/kept/daily/2025-01-01", "external", {
      ...{ id: "20250101T000000Z-daily", isFlat: false },
    })
    batch(`hold/${keyOf(DAY)}`, { age: DAY, sequence: "3" })
    expect(await listRemoteBackupSets(storage)).toEqual([
      "hold/20250101T000000Z-held",
      "hold/kept/daily/2025-01-01",
    ])
    for (const [set, id] of [
      ["hold/20250101T000000Z-held", flat],
      ["hold/kept/daily/2025-01-01", nested],
    ] as const) {
      // Again right before the load, with the same answer.
      for (const repeat of ["first", "second"]) {
        const report = await download(set)
        expect(report.manifest.id, repeat).toBe(id)
        expect(report, repeat).toMatchObject({ incomplete: [], batches: { erasures: 0, hold: 1 } })
      }
      await expect(
        download(
          set.startsWith("hold/k") ? "hold/20250101T000000Z-held" : "hold/kept/daily/2025-01-01"
        )
      ).rejects.toThrow("already holds another backup")
      rmSync(join(directory, "backup"), { recursive: true })
    }
  })

  it("refuses a set of hold/ that is damaged, incomplete or not signed", async () => {
    const set = "hold/set"
    held(set, "manual")
    const dump = objects.get(`${set}/database.dump.age`)!
    put(`${set}/database.dump.age`, bytesOf("age-encryption.org/v1\nother"))
    await expect(download(set)).rejects.toThrow("does not match the signed manifest")
    objects.delete(`${set}/database.dump.age`)
    await expect(download(set)).rejects.toThrow("is not in the storage")
    objects.set(`${set}/database.dump.age`, dump)
    put(`${set}/backup-manifest.json`, bytesOf("{}"))
    await expect(download(set)).rejects.toThrow()
    expect(existsSync(join(directory, "backup"))).toBe(false)
    for (const wrong of ["hold/", "hold/../daily", "hold//x", "local/", "local/a/b", "other/x"]) {
      await expect(download(wrong), wrong).rejects.toThrow("backup set must be")
    }
  })

  it("takes the set that the operator put in place, without any set in the storage", async () => {
    const id = held("daily/unused", "pre-migration")
    const place = (): void => {
      mkdirSync(join(directory, "backup"), { mode: 0o700 })
      for (const file of ["backup-manifest.json", "database.dump.age", "baseline.json.age"]) {
        writeFileSync(join(directory, "backup", file), objects.get(`daily/unused/${file}`)!.bytes, {
          mode: 0o600,
        })
      }
    }
    await expect(download(`local/${id}`)).rejects.toThrow("is not in the working directory")
    place()
    dropGfs()
    batch(`erasures/${keyOf(DAY)}`, { age: DAY })
    for (const repeat of ["first", "second"]) {
      const report = await download(`local/${id}`)
      expect(report.manifest, repeat).toMatchObject({ id, kind: "pre-migration" })
      expect(report, repeat).toMatchObject({ configVersions: [1], batches: { erasures: 1 } })
    }
    await expect(download("local/another")).rejects.toThrow("already holds another backup")
    writeFileSync(join(directory, "backup", "database.dump.age"), "changed", { mode: 0o600 })
    await expect(download(`local/${id}`)).rejects.toThrow("backup file")
  })

  it("brings the package of the set that is restored, and only the one that it was signed with", async () => {
    dropGfs()
    const [v4, v5] = [bytesOf("package v4"), bytesOf("package v5")]
    objects.delete("config/config-v1.json.enc")
    put("config/config-v4.json.enc", v4)
    put("config/config-v5.json.enc", v5)
    const entry = (bytes: Uint8Array) => ({ sha256: sha256(bytes), size: String(bytes.byteLength) })
    const files = held("hold/set", "manual")
    expect(files).toBeTruthy()
    const raw = JSON.parse(
      new TextDecoder().decode(objects.get("hold/set/backup-manifest.json")!.bytes)
    ) as {
      signature?: string
    }
    delete raw.signature
    const signedFor = (bytes: Uint8Array): void =>
      put(
        "hold/set/backup-manifest.json",
        bytesOf(
          JSON.stringify(
            signJson(
              {
                ...raw,
                configVersion: 4,
                configSha256: sha256(bytes),
                configSize: String(bytes.byteLength),
              },
              signing.privateKey
            )
          )
        )
      )
    signedFor(v4)
    const fetchWith = (packages: Record<string, { sha256: string; size: string }>) =>
      downloadRestoration({
        ...{ storage, set: "hold/set", directory, signingPublicKeys },
        inventory: { activeVersion: 5, minimumVersion: 5, pendingPublication: false, packages },
      })
    const packages = { "4": entry(v4), "5": entry(v5) }
    expect((await fetchWith(packages)).configVersions).toEqual([4, 5])
    expect(readdirSync(join(directory, "config")).sort()).toEqual([
      "config-v4.json.enc",
      "config-v5.json.enc",
    ])
    rmSync(join(directory, "config"), { recursive: true })
    put("config/config-v4.json.enc", bytesOf("tampered!!"))
    await expect(fetchWith(packages)).rejects.toThrow("config package v4 integrity check failed")
    objects.delete("config/config-v4.json.enc")
    await expect(fetchWith(packages)).rejects.toThrow()
    await expect(fetchWith({ "5": entry(v5) })).rejects.toThrow("v4 is not in the owner inventory")
    put("config/config-v4.json.enc", v5)
    // An inventory that names another package for that version.
    await expect(fetchWith({ "4": entry(v5), "5": entry(v5) })).rejects.toThrow(
      "is not the one of the backup"
    )
  })

  // --- one key, more than one version
  const newest = (): void => batch(`erasures/${keyOf(30_000)}`, { age: 30_000, sequence: "11" })
  const refusesTwice = async (name: string, text = "has two signed versions"): Promise<void> => {
    for (const repeat of ["first", "second"]) {
      await expect(download(), repeat).rejects.toThrow(text)
      expect(existsSync(join(directory, name)), repeat).toBe(true)
      expect(await isAccepted(name.split("/")[0]), repeat).toBe(false)
    }
  }

  it("does not let the end of the lock settle two versions of a batch", async () => {
    newest()
    batch(old, { age: LOCK + DAY, sequence: "9" })
    await download()
    remove(old)
    batch(old, { age: LOCK + DAY, sequence: "10", parts: ONLY })
    // Alone, the envelope would be an expired one: old, signed and behind a newer batch.
    await refusesTwice(`${old}.2`)
    remove(old)
    await refusesTwice(`${old}.2`)
    // What the owner takes away is still judged by what it says, and the version here stays.
    expect(await asideOf(`${old}.2`)).toContain("sequence=10")
    expect(await download()).toMatchObject({ incomplete: [], expired: [] })
    expect(snapshot(old)["envelope.json"]).toContain('"sequence":"9"')
  })

  it.each(["unavailable", "killed"] as const)(
    "keeps two versions after the lock when the storage was %s in the middle",
    async (how) => {
      newest()
      batch(old, { age: LOCK + DAY, sequence: "9" })
      await download()
      batch(old, { age: LOCK + DAY, sequence: "10" })
      fail(old, "ciphertext.age", how)
      await expect(download()).rejects.toThrow()
      expect(await isAccepted()).toBe(false)
      remove(old)
      await refusesTwice(`${old}.2`)
    }
  )

  it("does not forget the version that expired when another one appears", async () => {
    newest()
    batch(old, { age: LOCK + DAY, sequence: "10", parts: ONLY })
    expect((await download()).expired).toEqual([old])
    // The same envelope again is the same expiration.
    expect((await download()).expired).toEqual([old])
    batch(old, { age: LOCK + DAY, sequence: "9" })
    await refusesTwice(old)
    const versions = [old, `${old}.2`].map((name) => snapshot(name)["envelope.json"])
    expect(versions.map((text) => /"sequence":"(\d+)"/.exec(text!)![1]).sort()).toEqual(["10", "9"])
  })

  it.each([
    ["erasures", "hold"],
    ["hold", "erasures"],
  ])("compares a key of %s with the same key of %s", async (kind, other) => {
    newest()
    const key = old.split("/")[1]!
    batch(`${kind}/${key}`, { age: LOCK + DAY, sequence: "10", parts: ONLY })
    batch(`${other}/${key}`, { age: LOCK + DAY, sequence: "9" })
    await refusesTwice(`${kind}/${key}`)
    remove(`${kind}/${key}`)
    batch(`${kind}/${key}`, { age: LOCK + DAY, sequence: "9" })
    // The evidence of the other version is on the disk, whatever the storage says now.
    await refusesTwice(`${kind}/${key}`)
  })

  it("does not forget the version that expired when hold/ has another one", async () => {
    newest()
    const key = old.split("/")[1]!
    batch(old, { age: LOCK + DAY, sequence: "10", parts: ONLY })
    expect((await download()).expired).toEqual([old])
    remove(old)
    batch(`hold/${key}`, { age: LOCK + DAY, sequence: "9" })
    await refusesTwice(old)
    expect(await asideOf(old)).toContain("sequence=10")
    expect(await download()).toMatchObject({ incomplete: [], batches: { hold: 1 } })
  })

  it("reports in the same download the envelope that a stopped upload got and lost", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, parts: ["ciphertext.age"] })
    expect((await download()).incomplete).toMatchObject([{ key: name, blocking: false }])
    batch(name, { age: DAY })
    vanish(name, "envelope.json")
    for (const repeat of ["first", "second"]) {
      expect((await download()).incomplete, repeat).toEqual(lostOf(name))
    }
  })

  // --- every copy of a key in hold/
  it("takes a batch from wherever the owner copied it in hold/", async () => {
    const key = keyOf(DAY)
    batch(`hold/incident/2026/${key}`, { age: DAY, sequence: "10" })
    expect(await download()).toMatchObject({ incomplete: [], batches: { hold: 1 } })
    expect(await isReadable(`hold/${key}`)).toBe(true)
    // Equal copies say the same, and one of them is enough to complete another one.
    batch(`hold/${key}`, { age: DAY, sequence: "10", parts: ONLY })
    batch(`hold/other/${key}`, { age: DAY, sequence: "10", parts: ["ciphertext.age"] })
    rmSync(join(directory, "hold"), { recursive: true })
    for (const _ of ["first", "second"]) {
      expect(await download()).toMatchObject({ incomplete: [], batches: { hold: 1 } })
    }
    expect(await countRemoteBatches(storage)).toEqual({ erasures: 1, hold: 1 })
  })

  it.each([
    ["the canonical place", ["", "incident/"]],
    ["two other places", ["a/", "b/c/"]],
    ["three places", ["", "a/", "b/"]],
  ])("refuses copies of hold/ that differ, with %s", async (_, places) => {
    const key = keyOf(DAY)
    for (const [index, place] of places.entries()) {
      const isLast = index === places.length - 1
      batch(`hold/${place}${key}`, { age: DAY, sequence: isLast ? "10" : "9" })
    }
    // Each place had its own directory before the first request.
    const version = `hold/${key}.${places.length}`
    await refusesTwice(version)
    // Also when the storage no longer has the copy that differs.
    remove(`hold/${places.at(-1)}${key}`)
    await refusesTwice(version)
  })

  it("does not accept a key of hold/ before every copy of it answered", async () => {
    const key = keyOf(DAY)
    batch(`hold/${key}`, { age: DAY, sequence: "9" })
    batch(`hold/incident/${key}`, { age: DAY, sequence: "10" })
    fail(`hold/incident/${key}`, "envelope.json")
    for (const _ of ["first", "second"]) {
      await expect(download()).rejects.toThrow("object storage is unavailable")
    }
    answer(`hold/incident/${key}`)
    await refusesTwice(`hold/${key}.2`)
    // The owner takes the other version away, and the storage still has it in full.
    expect(await asideOf(`hold/${key}.2`)).toContain("sequence=10")
    expect(await download()).toMatchObject({ setAside: [`hold/${key}`], batches: { hold: 1 } })
  })

  it("takes a damaged envelope of another copy of hold/ for a difference", async () => {
    const key = keyOf(DAY)
    batch(`hold/${key}`, { age: DAY })
    put(`hold/incident/${key}/envelope.json`, bytesOf("{}"))
    await refusesTwice(`hold/${key}.2`)
  })

  // --- a copy whose envelope was listed and never read
  const lose = (name: string, how: "404" | "zero", file = "envelope.json"): void => {
    if (how === "404") vanish(name, file)
    else objects.get(`${name}/${file}`)!.bytes = new Uint8Array()
  }
  const namesOf = (kind: string): string[] => readdirSync(join(directory, kind)).sort()

  it.each(
    (["404", "zero"] as const).flatMap((how) =>
      (["empty", "canonical", "nested"] as const).flatMap((cache) =>
        (["canonical", "nested"] as const).map((gone) => [how, cache, gone] as const)
      )
    )
  )(
    "does not let one copy of hold/ answer for another one (%s, cache %s, %s lost)",
    async (how, cache, gone) => {
      const key = keyOf(DAY)
      const places = { canonical: `hold/${key}`, nested: `hold/incident/${key}` }
      const stays = gone === "canonical" ? "nested" : "canonical"
      if (cache !== "empty") {
        batch(places[cache], { age: DAY, sequence: "9" })
        await download()
      }
      batch(places[stays], { age: DAY, sequence: "9" })
      batch(places[gone], { age: DAY, sequence: "10" })
      lose(places[gone], how)
      const first = await download()
      expect(first.incomplete).toMatchObject([{ blocking: true, reason: "lost" }])
      expect(await isAccepted("hold")).toBe(false)
      const kept = namesOf("hold")
      expect(kept).toHaveLength(2)
      // Neither asking again nor a storage that forgot it settles it, and nothing piles up.
      expect((await download()).incomplete).toEqual(first.incomplete)
      remove(places[gone])
      for (const _ of ["first", "second"]) {
        expect((await download()).incomplete).toEqual(first.incomplete)
        expect(namesOf("hold")).toEqual(kept)
        expect(await isAccepted("hold")).toBe(false)
      }
      // The copy that was read is still here, and nothing better took its place.
      const texts = kept.map((name) => snapshot(`hold/${name}`)["envelope.json"])
      expect(texts.filter((text) => text!.includes('"sequence":"9"'))).toHaveLength(1)
    }
  )

  it.each(["empty", "cached"])(
    "settles a lost copy when the storage answers again, with the cache %s",
    async (cache) => {
      const key = keyOf(DAY)
      const [canonical, nested] = [`hold/${key}`, `hold/incident/${key}`]
      batch(canonical, { age: DAY, sequence: "9" })
      if (cache === "cached") await download()
      batch(nested, { age: DAY, sequence: "9" })
      lose(nested, "404")
      expect((await download()).incomplete).toHaveLength(1)
      // The same batch after all.
      batch(nested, { age: DAY, sequence: "9" })
      requested = []
      expect(await download()).toMatchObject({ incomplete: [], batches: { hold: 1 } })
      expect(namesOf("hold")).toEqual([key])
      expect(await isAccepted("hold")).toBe(true)
      // The envelope proves it, so no ciphertext is asked for.
      expect(requested.filter((name) => /^hold\/.*ciphertext/.test(name))).toEqual([])
      // Another one, and then it is a conflict that nothing settles by itself.
      batch(nested, { age: DAY, sequence: "10" })
      lose(nested, "zero")
      expect((await download()).incomplete).toHaveLength(1)
      batch(nested, { age: DAY, sequence: "10" })
      await refusesTwice(`hold/${key}.2`)
      expect(namesOf("hold")).toEqual([key, `${key}.2`])
      remove(nested)
      await refusesTwice(`hold/${key}.2`)
    }
  )

  it("leaves one batch in the usual place when the lost copy was the first one", async () => {
    const key = keyOf(DAY)
    for (const place of ["", "incident/"]) batch(`hold/${place}${key}`, { age: DAY })
    lose(`hold/${key}`, "404")
    expect((await download()).incomplete).toEqual(lostOf(`hold/${key}`))
    batch(`hold/${key}`, { age: DAY })
    expect(await download()).toMatchObject({ incomplete: [], batches: { hold: 1 } })
    expect(namesOf("hold")).toEqual([key])
    expect(await isAccepted("hold")).toBe(true)
    // Both places are known by now, so a failure leaves nothing to settle but the comparison.
    fail(`hold/${key}`, "envelope.json")
    await expect(download()).rejects.toThrow("object storage is unavailable")
    expect(namesOf("hold")).toEqual([".comparing", key])
  })

  it("does not complete a batch whose envelope the storage lost meanwhile", async () => {
    const name = `hold/${keyOf(DAY)}`
    batch(name, { age: DAY, sequence: "10" })
    fail(name, "ciphertext.age")
    await expect(download()).rejects.toThrow("object storage is unavailable")
    answer(name)
    lose(name, "404")
    // What is there now may be another one, although the ciphertext is of the first.
    for (const _ of ["first", "second"]) {
      expect((await download()).incomplete).toEqual(lostOf(`${name}.2`))
    }
    batch(name, { age: DAY, sequence: "10" })
    expect((await download()).incomplete).toEqual([])
  })

  it("lets the owner decide about a lost copy, and only about that one", async () => {
    const key = keyOf(DAY)
    const [canonical, nested] = [`hold/${key}`, `hold/incident/${key}`]
    batch(canonical, { age: DAY, sequence: "9" })
    batch(nested, { age: DAY, sequence: "10" })
    lose(nested, "zero")
    expect((await download()).incomplete).toEqual([
      { key: `${canonical}.2`, blocking: true, reason: "lost", place: nested },
    ])
    // The copy that was read stays, and the storage still lists both parts of the other one.
    await expect(asideOf(canonical)).rejects.toThrow("is not damaged and stays in the union")
    expect(await asideOf(`${canonical}.2`)).toContain("NOT covered")
    for (const _ of ["first", "second"]) {
      expect(await download()).toMatchObject({
        ...{ incomplete: [], setAside: [canonical], batches: { hold: 1 } },
      })
      expect(namesOf("hold")).toEqual([key])
      expect(await isAccepted("hold")).toBe(true)
    }
    // The loss of another place is another question.
    batch(`hold/other/${key}`, { age: DAY, sequence: "10" })
    lose(`hold/other/${key}`, "zero")
    const other = (await download()).incomplete
    expect(other).toMatchObject([{ place: `hold/other/${key}` }])
    remove(`hold/other/${key}`)
    await asideOf(other[0]!.key)
    expect((await download()).incomplete).toEqual([])
    // What the lost copy turns out to be is something that the owner has not seen.
    batch(nested, { age: DAY, sequence: "10" })
    await refusesTwice(`${canonical}.2`)
    expect(await asideOf(`${canonical}.2`)).toContain("sequence=10")
    expect(await download()).toMatchObject({ incomplete: [], setAside: [canonical] })
  })

  it("does not set aside a lost copy that the storage can give again", async () => {
    const key = keyOf(DAY)
    batch(`hold/${key}`, { age: DAY })
    batch(`hold/incident/${key}`, { age: DAY, sequence: "10" })
    vanish(`hold/incident/${key}`, "envelope.json")
    await download()
    batch(`hold/incident/${key}`, { age: DAY, sequence: "10" })
    await expect(asideOf(`hold/${key}.2`)).rejects.toThrow("is still in the storage")
  })

  it.each(["unavailable", "killed"] as const)(
    "does not forget a copy that was listed before the storage was %s",
    async (how) => {
      for (const isCached of [false, true]) {
        const key = keyOf(isCached ? DAY : 2 * DAY)
        const [canonical, nested] = [`hold/${key}`, `hold/incident/${key}`]
        batch(canonical, { age: DAY, sequence: "9" })
        if (isCached) await download()
        batch(nested, { age: DAY, sequence: "10" })
        fail(nested, "envelope.json", how)
        await expect(download()).rejects.toThrow()
        expect(await isAccepted("hold")).toBe(false)
        remove(nested)
        const report = await download()
        expect(report.incomplete).toMatchObject([{ blocking: true, place: nested }])
        await asideOf(report.incomplete[0]!.key)
        expect((await download()).incomplete).toEqual([])
      }
    }
  )

  it.each([
    ["erasures", "unavailable", DAY, true],
    ["erasures", "killed", DAY, true],
    ["hold", "unavailable", DAY, true],
    ["hold", "killed", LOCK + DAY, true],
    // The lifecycle explains it.
    ["erasures", "unavailable", LOCK + DAY, false],
  ] as const)(
    "does not forget an envelope of %s that was not compared with the intact copy (%s, %i)",
    async (kind, how, age, blocks) => {
      const name = `${kind}/${keyOf(age)}`
      batch(name, { age, sequence: "8" })
      await download()
      expect(() => requireComparedBatches(directory)).not.toThrow()
      batch(name, { age, sequence: "10" })
      fail(name, "envelope.json", how)
      for (const _ of ["first", "second"]) {
        await expect(download()).rejects.toThrow()
        // Whoever ignores the failure is stopped before the load.
        expect(() => requireComparedBatches(directory)).toThrow("did not finish")
      }
      remove(name)
      for (const _ of ["first", "second"]) {
        expect((await download()).incomplete).toEqual(blocks ? lostOf(`${name}.2`) : [])
        expect(() => requireComparedBatches(directory)).not.toThrow()
        expect(await isAccepted(kind)).toBe(!blocks)
      }
      if (!blocks) return
      expect(await asideOf(`${name}.2`)).toContain("NOT covered")
      expect((await download()).incomplete).toEqual([])
    }
  )

  it("knows a version that the owner rejected when its place answers again", async () => {
    const [canonical, nested] = ["", "incident/"].map((place) => `hold/${place}${keyOf(DAY)}`)
    batch(canonical!, { age: DAY, sequence: "9" })
    batch(nested!, { age: DAY, sequence: "10" })
    await expect(download()).rejects.toThrow("has two signed versions")
    await asideOf(`${canonical}.2`)
    // Lost now: nothing says that it was still the one that the owner saw.
    lose(nested!, "404")
    expect((await download()).incomplete).toMatchObject([{ place: nested }])
    batch(nested!, { age: DAY, sequence: "10" })
    expect(await download()).toMatchObject({ incomplete: [], setAside: [canonical] })
    expect(namesOf("hold")).toEqual([keyOf(DAY)])
  })

  it("writes the loss of a copy before a failure of another batch", async () => {
    const key = keyOf(DAY)
    batch(`hold/${key}`, { age: DAY, sequence: "9" })
    await download()
    batch(`hold/${key}`, { age: DAY, sequence: "10" })
    vanish(`hold/${key}`, "envelope.json")
    batch(`hold/z/${keyOf(2 * DAY)}`, { age: 2 * DAY })
    fail(`hold/z/${keyOf(2 * DAY)}`, "ciphertext.age", "killed")
    await expect(download()).rejects.toThrow("killed")
    expect(await isAccepted("hold")).toBe(false)
    remove(`hold/${key}`)
    answer(`hold/z/${keyOf(2 * DAY)}`)
    expect((await download()).incomplete).toEqual(lostOf(`hold/${key}.2`))
  })

  it("asks for no ciphertext of a copy whose envelope is the same, and ignores a stopped one", async () => {
    const key = keyOf(DAY)
    for (const place of ["", "a/", "b/"]) batch(`hold/${place}${key}`, { age: DAY })
    // A ciphertext that was never listed with an envelope is no signed copy.
    batch(`hold/stopped/${key}`, { age: DAY, sequence: "10", parts: ["ciphertext.age"] })
    for (const expected of [1, 0]) {
      requested = []
      expect(await download()).toMatchObject({ incomplete: [], batches: { hold: 1 } })
      const asked = requested.filter((name) => name.startsWith("hold/"))
      expect(asked.filter((name) => name.endsWith("ciphertext.age"))).toHaveLength(expected)
      expect(asked.filter((name) => name.endsWith("envelope.json"))).toHaveLength(4)
      expect(namesOf("hold")).toEqual([key])
    }
  })

  it.each([
    ["the first one", "", "incident/"],
    ["the second one", "incident/", ""],
  ])("does not repair a damaged copy with another one, when it is %s", async (_, bad, good) => {
    const key = keyOf(DAY)
    batch(`hold/${good}${key}`, { age: DAY, sequence: "9" })
    batch(`hold/${bad}${key}`, { age: DAY, sequence: "10" })
    put(`hold/${bad}${key}/envelope.json`, bytesOf("{}"))
    for (const _ of ["first", "second"]) {
      await expect(download()).rejects.toThrow("versions")
      expect(await isAccepted("hold")).toBe(false)
      expect(namesOf("hold")).toEqual([key, `${key}.2`])
    }
  })

  it.each([
    ["404", DAY, true],
    ["zero", DAY, true],
    // The lifecycle removes it between the listing and the request, and never empties it.
    ["404", LOCK + DAY, false],
    ["zero", LOCK + DAY, true],
  ] as const)(
    "judges by the lock an envelope that the storage lost, with an intact copy here (%s, %i)",
    async (how, age, blocks) => {
      const name = `erasures/${keyOf(age)}`
      batch(name, { age, sequence: "8" })
      await download()
      batch(name, { age, sequence: "10" })
      lose(name, how)
      const incomplete = blocks ? lostOf(`${name}.2`) : []
      expect((await download()).incomplete).toEqual(incomplete)
      remove(name)
      for (const _ of ["first", "second"]) {
        expect((await download()).incomplete).toEqual(incomplete)
        expect(await isAccepted()).toBe(!blocks)
      }
    }
  )

  // --- what the message of a loss may say
  const UNREAD = "was listed and came missing or empty, so no signature was checked"
  const UNVERIFIED = "whose signature does not verify with the keys of the inventory"
  const SIGNED = "it had a signed envelope and lost a part or was damaged"
  const messageOf = ({ incomplete, unproven }: DownloadReport): string[] =>
    incomplete.map((one) => describeLoss(one, unproven))
  it.each<readonly [string, string, (name: string) => void]>([
    ["an envelope that was only listed (404)", UNREAD, (name) => lose(name, "404")],
    ["an envelope that came empty", UNREAD, (name) => lose(name, "zero")],
    [
      "an envelope that is not one",
      UNVERIFIED,
      (name) => {
        put(`${name}/envelope.json`, bytesOf('{"sequence":"SENTINEL"}'), new Date(NOW - DAY))
        vanish(name, "ciphertext.age")
      },
    ],
    [
      "an envelope that somebody changed",
      UNVERIFIED,
      (name) => {
        const text = envelopeText(name).replace('"sequence":"8"', '"sequence":"999"')
        put(`${name}/envelope.json`, bytesOf(text), new Date(NOW - DAY))
        vanish(name, "ciphertext.age")
      },
    ],
    ["a ciphertext, after its envelope verified", SIGNED, (name) => vanish(name, "ciphertext.age")],
  ])("says of a batch what was read of it, and not more: %s", async (_, text, change) => {
    for (const kind of ["erasures", "hold"]) {
      const name = `${kind}/${keyOf(DAY)}`
      batch(name, { age: DAY, sequence: "8" })
      change(name)
      const first = await download()
      expect(first.incomplete).toEqual(lostOf(name))
      expect(messageOf(first)).toEqual([expect.stringContaining(text)])
      expect(messageOf(first).join()).toMatch(/nothing proves that it expired; the restoration/)
      expect(messageOf(first).join()).not.toMatch(/SENTINEL|999/)
      // The storage forgets it, and what is here still says the same, also without the storage.
      remove(name)
      const again = await download()
      expect([again.incomplete, messageOf(again)]).toEqual([lostOf(name), messageOf(first)])
      rmSync(join(directory, name), { recursive: true })
    }
  })

  it("does not lend the signature of an intact copy to the one that was lost", async () => {
    const key = keyOf(DAY)
    const [canonical, nested] = [`hold/${key}`, `hold/incident/${key}`]
    for (const how of ["404", "zero"] as const) {
      batch(canonical, { age: DAY, sequence: "8" })
      batch(nested, { age: DAY, sequence: "8" })
      lose(nested, how)
      const report = await download()
      expect(report).toMatchObject({
        incomplete: [{ key: `${canonical}.2`, blocking: true, place: nested }],
        unproven: [{ key: `${canonical}.2`, envelope: "unread" }],
        batches: { hold: 1 },
      })
      expect(messageOf(report)).toEqual([
        `its envelope at ${nested} ${UNREAD}, and nothing proves that it expired; the restoration refuses it`,
      ])
      expect(describeLoss({ ...report.incomplete[0]!, place: "hold/\u001b[31mSENTINEL" }, [])).toBe(
        `${SIGNED.replace("envelope", "envelope at <invalid name>")}, and nothing proves that it expired; the restoration refuses it`
      )
      expect(await isAccepted("hold")).toBe(false)
      rmSync(join(directory, "hold"), { recursive: true })
    }
    // One that verified here before says nothing of what its place has lost since.
    batch(canonical, { age: DAY, sequence: "8" })
    remove(nested)
    expect((await download()).unproven).toEqual([])
    lose(canonical, "404")
    expect((await download()).unproven).toEqual([{ key: `${canonical}.2`, envelope: "unread" }])
  })

  it("does not call a batch unsigned because the inventory lacks its key", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY, sequence: "8" })
    vanish(name, "ciphertext.age")
    await download()
    const { incomplete, unproven } = await inspectWith({
      "other:1": generateEd25519KeyPair().publicKey,
    })
    expect(unproven).toContainEqual({ key: name, envelope: "unverified" })
    const [loss] = incomplete.filter(({ key }) => key === name)
    expect(describeLoss(loss!, unproven)).toContain(UNVERIFIED)
  })
  // What the working directory says by itself, with other keys.
  const inspectWith = async (keys: Record<string, string>) => {
    const { lost } = await inspectBatches(directory, "erasures", keys)
    return {
      incomplete: lost.map(({ name }) => ({ key: name, blocking: true, reason: "lost" as const })),
      unproven: lost.flatMap(({ name, envelope }) =>
        envelope === "verified" ? [] : [{ key: name, envelope }]
      ),
    }
  }

  // --- what lets an intact version leave
  const dryAside = (name: string, confirmationCode?: string, keys: object = signingPublicKeys) =>
    setAsideBatch({
      ...{ storage, directory, name, confirmationCode },
      signingPublicKeys: keys as Record<string, string>,
      target: { endpoint: "https://example.com", bucket: "backups" },
    })
  const envelopeText = (name: string): string =>
    new TextDecoder().decode(objects.get(`${name}/envelope.json`)!.bytes)
  const INTACT = "is not damaged and stays in the union"
  const damages: ReadonlyArray<readonly [string, (name: string) => void]> = [
    ["an envelope that is not one", (name) => put(`${name}/envelope.json`, bytesOf("{}"))],
    [
      "a signature that does not verify",
      (name) =>
        put(
          `${name}/envelope.json`,
          bytesOf(envelopeText(name).replace('"sequence":"10"', '"sequence":"11"'))
        ),
    ],
    ["no ciphertext", (name) => void objects.delete(`${name}/ciphertext.age`)],
    ["another ciphertext", (name) => put(`${name}/ciphertext.age`, bytesOf("something else"))],
  ]
  it.each(
    damages.flatMap(([what, damage]) =>
      (["hold", "erasures"] as const).map((kind) => [what, kind, damage] as const)
    )
  )(
    "does not let a copy with %s take the only intact one away from %s/",
    async (_, kind, damage) => {
      const key = keyOf(DAY)
      const [intact, nested] = [`${kind}/${key}`, `hold/incident/${key}`]
      batch(intact, { age: DAY, sequence: "9" })
      await expect(download().then(() => dryAside(intact))).rejects.toThrow(INTACT)
      batch(nested, { age: DAY, sequence: "10" })
      damage(nested)
      // The download and the restoration still refuse the damaged copy.
      const blocked = await download().then(
        ({ incomplete }) => incomplete.length > 0,
        () => true
      )
      expect(blocked).toBe(true)
      await expect(dryAside(intact)).rejects.toThrow(INTACT)
      expect(await isReadable(intact)).toBe(true)
      // The damaged one leaves, and what it said still needs coverage.
      expect(await asideOf(kind === "hold" ? `${intact}.2` : `hold/${key}`)).toContain(
        "NOT covered"
      )
      expect((await download()).incomplete).toEqual([])
      expect(await isReadable(intact)).toBe(true)
      await expect(dryAside(intact)).rejects.toThrow(INTACT)
    }
  )

  it.each([
    ["is missing", {}],
    ["is another one", { [KEY_REF]: generateEd25519KeyPair().publicKey }],
    [
      "was revoked",
      { [KEY_REF]: { publicKey: signing.publicKey, revokedAt: "2020-01-01T00:00:00.000Z" } },
    ],
  ])("does not accept an alternative whose key %s", async (_, other) => {
    const key = keyOf(DAY)
    const mine = generateEd25519KeyPair()
    const foreign = `hold/incident/${key}`
    batch(`hold/${key}`, { age: DAY, sequence: "9" })
    batch(foreign, { age: DAY, sequence: "10" })
    await expect(download()).rejects.toThrow("has two signed versions")
    // Both files of the first one are signed by a key that is still good.
    const path = join(directory, "hold", key, "envelope.json")
    const { signature: _signature, ...claims } = JSON.parse(readFileSync(path, "utf8")) as {
      signature: string
    }
    writeFileSync(path, JSON.stringify(signJson({ ...claims, keyRef: "mine:1" }, mine.privateKey)))
    const keys = { "mine:1": mine.publicKey, ...other }
    await expect(dryAside(`hold/${key}`, undefined, keys)).rejects.toThrow(INTACT)
    // With the key of the other one, the owner chooses.
    const good = { "mine:1": mine.publicKey, ...signingPublicKeys }
    expect((await dryAside(`hold/${key}`, undefined, good)).executed).toBe(false)
  })

  it.each(["hold", "erasures"])(
    "takes another serialization for the same batch, with the first one in %s/",
    async (kind) => {
      const key = keyOf(DAY)
      const [first, nested] = [`${kind}/${key}`, `hold/incident/${key}`]
      for (const name of [first, nested]) batch(name, { age: DAY, sequence: "9" })
      const { signature, ...rest } = JSON.parse(envelopeText(nested)) as { signature: string }
      put(`${nested}/envelope.json`, bytesOf(JSON.stringify({ signature, ...rest }, null, 2)))
      for (const _ of ["first", "second"]) {
        expect(await download()).toMatchObject({ incomplete: [], setAside: [] })
        await expect(dryAside(first)).rejects.toThrow(INTACT)
      }
      // It is no alternative either when it is already here beside the first one.
      const other = join(directory, "hold", `${key}.2`)
      mkdirSync(other, { recursive: true, mode: 0o700 })
      for (const file of FILES)
        writeFileSync(join(other, file), objects.get(`${nested}/${file}`)!.bytes)
      await expect(dryAside(first)).rejects.toThrow(INTACT)
    }
  )

  it("keeps one intact version whatever leaves, with more than two", async () => {
    const key = keyOf(DAY)
    const places = ["", "a/", "b/", "c/"].map((place) => `hold/${place}${key}`)
    for (const [index, sequence] of ["9", "10", "11", "10"].entries()) {
      batch(places[index]!, { age: DAY, sequence })
    }
    put(`${places[3]}/envelope.json`, bytesOf("{}"))
    await expect(download()).rejects.toThrow("versions")
    const names = namesOf("hold").map((name) => `hold/${name}`)
    expect(names).toHaveLength(4)
    const [nine, ten, eleven, damaged] = names as [string, string, string, string]
    expect((await dryAside(nine)).summary.join("\n")).toContain(
      `other versions of it: ${ten} (valid, sequence=10), ${eleven} (valid, sequence=11), ${damaged} (not valid)`
    )
    await asideOf(nine)
    await asideOf(eleven)
    // Only the damaged one is left beside it.
    await expect(dryAside(ten)).rejects.toThrow(INTACT)
    await asideOf(damaged)
    expect(await download()).toMatchObject({ incomplete: [], setAside: [`hold/${key}`] })
    expect(namesOf("hold")).toEqual([key])
    expect(snapshot(`hold/${key}`)["envelope.json"]).toContain('"sequence":"10"')
    await expect(dryAside(`hold/${key}`)).rejects.toThrow(INTACT)
  })

  it("asks for the download only when the storage has what repairs the damaged version", async () => {
    const key = keyOf(DAY)
    const [first, nested] = [`hold/${key}`, `hold/incident/${key}`]
    batch(first, { age: DAY, sequence: "9" })
    batch(nested, { age: DAY, sequence: "10", parts: ONLY })
    await expect(download()).rejects.toThrow("has two signed versions")
    batch(nested, { age: DAY, sequence: "10" })
    await expect(dryAside(`${first}.2`)).rejects.toThrow("is still in the storage; download it")
    // Another version there repairs nothing, and downloading it only adds one more.
    batch(nested, { age: DAY, sequence: "11" })
    await expect(download()).rejects.toThrow("has two signed versions")
    expect(await asideOf(`${first}.2`)).toContain("sequence=10")
  })

  it.each([
    ["another version arrives", "11"],
    ["the version that would stay is damaged", null],
    ["one of the versions that would stay is damaged", "damaged"],
    ["one of the versions leaves", "gone"],
    ["the version that would stay is another one with the same sequence", "same sequence"],
  ])("does not confirm what was shown before %s", async (_, change) => {
    const key = keyOf(DAY)
    const [target, stays, third] = [`erasures/${key}`, `hold/${key}`, `hold/other/${key}`]
    // The newest of all is another batch, and it stays the newest.
    batch(`erasures/${keyOf(1_000)}`, { age: 1_000, sequence: "12" })
    batch(target, { age: DAY, sequence: "9" })
    batch(stays, { age: DAY, sequence: "10" })
    const hasThird = change === "damaged" || change === "gone"
    if (hasThird) batch(third, { age: DAY, sequence: "11" })
    await expect(download()).rejects.toThrow("has two signed versions")
    const shown = await dryAside(target)
    expect(shown.summary.join("\n")).toContain("sequence=12")
    const before = snapshot(target)
    const other = join(directory, "hold", `${key}.2`)
    if (change === "11") {
      batch(third, { age: DAY, sequence: "11" })
      await expect(download()).rejects.toThrow("has two signed versions")
    } else if (change === "gone") await asideOf(`${stays}.2`)
    else if (change === "same sequence") {
      batch(`elsewhere/${key}`, { age: DAY - 3_600_000, sequence: "10" })
      for (const file of FILES) {
        writeFileSync(join(directory, stays, file), objects.get(`elsewhere/${key}/${file}`)!.bytes)
      }
    } else
      writeFileSync(join(change === null ? join(directory, stays) : other, "envelope.json"), "{}")
    await expect(dryAside(target, shown.confirmationCode)).rejects.toThrow(
      change === null ? INTACT : "code does not match"
    )
    expect(snapshot(target)).toEqual(before)
    expect(existsSync(join(directory, "rejected", target))).toBe(false)
    if (change === null) return
    // What is there now can be shown and confirmed.
    const again = await dryAside(target)
    expect(again.confirmationCode).not.toBe(shown.confirmationCode)
    expect((await dryAside(target, again.confirmationCode)).executed).toBe(true)
    const audit = readFileSync(join(directory, "state/audit.jsonl"), "utf8")
    expect(audit).toContain(`"versions":[{"name":"${stays}","valid":true}`)
    expect(audit).not.toContain("ciphertext 1")
  })

  // --- what the storage has, against what is here
  it("counts apart the batches that only the working directory still has", async () => {
    const [kept, here] = [`erasures/${keyOf(DAY)}`, `hold/${keyOf(DAY)}`]
    batch(kept, { age: DAY, sequence: "12" })
    batch(here, { age: DAY, sequence: "12" })
    expect(await download()).toMatchObject({
      ...{ batches: { erasures: 2, hold: 1 }, onlyHere: { erasures: 0, hold: 0 } },
    })
    for (const name of [...objects.keys()]) {
      if (/^(?:erasures|hold)\//.test(name)) objects.delete(name)
    }
    const report = await download()
    expect(report).toMatchObject({
      ...{ incomplete: [], latest: { sequence: "12" } },
      ...{ batches: { erasures: 0, hold: 0 }, onlyHere: { erasures: 2, hold: 1 } },
      stored: { erasures: storedOf(0, 0, 0), hold: storedOf(0, 0, 0) },
    })
    expect(describeStored(report)).toContain(
      "in the union and no longer in the storage: erasures=2 hold=1"
    )
    expect(await isAccepted()).toBe(true)
  })

  const storedOf = (total: number, union: number, setAside: number, expired = 0) => ({
    ...{ total, union, setAside, expired },
  })
  it("tells what the owner set aside from what the union has, in each prefix", async () => {
    const key = keyOf(DAY)
    batch(`erasures/${key}`, { age: DAY, sequence: "7" })
    batch(`hold/incident/${key}`, { age: DAY, sequence: "8" })
    await expect(download()).rejects.toThrow("has two signed versions")
    await asideOf(`hold/${key}`)
    for (const _ of ["first", "second"]) {
      const report = await download()
      expect(report).toMatchObject({
        ...{ incomplete: [], setAside: [`hold/${key}`], batches: { erasures: 2, hold: 0 } },
        stored: { erasures: storedOf(2, 2, 0), hold: storedOf(1, 0, 1) },
      })
      expect(await countRemoteBatches(storage)).toEqual({ erasures: 2, hold: 1 })
      expect(describeStored(report).join("\n")).toBe(
        [
          "batches in the storage: erasures=2 hold=1",
          "erasures/: 2 in the storage = 2 in the union + 0 only set aside + 0 expired meanwhile",
          "hold/: 1 in the storage = 0 in the union + 1 only set aside + 0 expired meanwhile",
          "in the union and no longer in the storage: erasures=0 hold=0",
          `erasure batch already set aside: hold/${key}`,
        ].join("\n")
      )
    }
  })

  it("counts once a key of hold/ that has a version in the union and another one set aside", async () => {
    const key = keyOf(DAY)
    batch(`hold/${key}`, { age: DAY, sequence: "7" })
    batch(`hold/incident/${key}`, { age: DAY, sequence: "8" })
    for (const taken of [".2", ""]) {
      rmSync(join(directory, "hold"), { recursive: true, force: true })
      rmSync(join(directory, "rejected"), { recursive: true, force: true })
      await expect(download()).rejects.toThrow("has two signed versions")
      await asideOf(`hold/${key}${taken}`)
      for (const _ of ["first", "second"]) {
        const report = await download()
        expect(report.stored!.hold).toEqual(storedOf(1, 1, 0))
        expect(describeStored(report)).toContain(
          `another version of an erasure batch already set aside: hold/${key}`
        )
        expect(namesOf("hold")).toEqual([key])
        expect(snapshot(`hold/${key}`)["envelope.json"]).toContain(
          `"sequence":"${taken === "" ? 8 : 7}"`
        )
        expect(await isAccepted("hold")).toBe(true)
      }
      expect(await countRemoteBatches(storage)).toEqual({ erasures: 1, hold: 1 })
    }
  })

  it("does not count what the storage only has in part, and says what expired meanwhile", async () => {
    const partial = `hold/${keyOf(DAY)}`
    batch(partial, { age: DAY, parts: ONLY })
    await download()
    await asideOf(partial)
    // The union still has this one, and the storage does not.
    const kept = `hold/${keyOf(2 * DAY)}`
    batch(kept, { age: 2 * DAY })
    await download()
    objects.delete(`${kept}/ciphertext.age`)
    batch(old, { age: LOCK + DAY })
    vanish(old, "ciphertext.age")
    const report = await download()
    expect(await countRemoteBatches(storage)).toEqual({ erasures: 2, hold: 0 })
    expect(report).toMatchObject({
      ...{ incomplete: [], expired: [old], setAside: [partial], batches: { hold: 1 } },
      stored: { erasures: storedOf(2, 1, 0, 1), hold: storedOf(0, 0, 0) },
    })
  })

  it("does not explain a batch that is only damaged", async () => {
    const name = `erasures/${keyOf(DAY)}`
    batch(name, { age: DAY })
    lose(name, "zero")
    const report = await download()
    expect(report.stored!.erasures).toEqual(storedOf(2, 1, 0))
    expect(report.incomplete).toEqual(lostOf(name))
    // Both parts are listed, and they are not a batch, so only the owner can go on.
    await asideOf(name)
    expect(await download()).toMatchObject({
      ...{ incomplete: [], stored: { erasures: storedOf(2, 1, 1) } },
    })
  })

  // --- the batches that the local backups left in the host
  const hostRoot = (): string => join(directory, "host-erasures")
  const onHost = (key: string, options: Parameters<typeof batch>[1]): string => {
    batch(`host/${key}`, options)
    const target = join(hostRoot(), key)
    mkdirSync(target, { recursive: true, mode: 0o700 })
    for (const file of FILES) {
      const stored = objects.get(`host/${key}/${file}`)
      rmSync(join(target, file), { force: true })
      if (stored) writeFileSync(join(target, file), stored.bytes, { mode: 0o600 })
      objects.delete(`host/${key}/${file}`)
    }
    return `local/${key}`
  }
  const downloadWithHost = (set?: string): Promise<DownloadReport> =>
    download(set, { hostBatches: hostRoot() })

  it("brings the batches of the host with any set, and keeps what the host removes later", async () => {
    const name = onHost(keyOf(DAY), { age: DAY, sequence: "12" })
    for (const _ of ["first", "second"]) {
      expect(await downloadWithHost()).toMatchObject({
        ...{ incomplete: [], batches: { erasures: 1, hold: 0, local: 1 } },
        latest: { key: keyOf(DAY), sequence: "12" },
      })
    }
    expect(statSync(join(directory, name)).mode & 0o777).toBe(0o700)
    expect(statSync(join(directory, name, "envelope.json")).mode & 0o777).toBe(0o600)
    // The host keeps them for some days.
    rmSync(join(hostRoot(), keyOf(DAY)), { recursive: true })
    expect((await downloadWithHost()).batches.local).toBe(1)
    rmSync(hostRoot(), { recursive: true })
    expect((await downloadWithHost()).batches.local).toBe(1)
    expect((await download()).batches.local).toBe(1)
  })

  it("does not take a batch of the host that is damaged for one that is not there", async () => {
    const [cut, only, empty] = [1, 2, 3].map((days) => keyOf(days * DAY)) as [
      string,
      string,
      string,
    ]
    onHost(cut, { age: DAY })
    writeFileSync(join(hostRoot(), cut, "ciphertext.age"), "cut", { mode: 0o600 })
    onHost(only, { age: 2 * DAY, parts: ONLY })
    mkdirSync(join(hostRoot(), empty))
    const names = [cut, only, empty].map((key) => `local/${key}`).sort()
    for (const _ of ["first", "second"]) {
      expect((await downloadWithHost()).incomplete).toEqual(lostOf(...names))
      expect(await isAccepted("local")).toBe(false)
    }
    for (const name of names) await asideOf(name)
    expect(await downloadWithHost()).toMatchObject({ incomplete: [], setAside: names })
  })

  it("refuses another version of a batch of the host", async () => {
    const name = onHost(keyOf(DAY), { age: DAY, sequence: "9" })
    await downloadWithHost()
    onHost(keyOf(DAY), { age: DAY, sequence: "10" })
    for (const _ of ["first", "second"]) {
      await expect(downloadWithHost()).rejects.toThrow("has two signed versions")
    }
    expect(snapshot(`${name}.2`)["envelope.json"]).toContain('"sequence":"10"')
  })

  it("does not let an intact copy hide a batch of the host that lost its envelope", async () => {
    const key = keyOf(DAY)
    const name = onHost(key, { age: DAY, sequence: "9" })
    await downloadWithHost()
    for (const change of ["gone", "empty"]) {
      onHost(key, { age: DAY, sequence: "10" })
      const path = join(hostRoot(), key, "envelope.json")
      if (change === "gone") rmSync(path)
      else writeFileSync(path, "")
      for (const _ of ["first", "second"]) {
        expect((await downloadWithHost()).incomplete, change).toEqual(lostOf(`${name}.2`))
        expect(await isAccepted("local")).toBe(false)
      }
      // The same batch again repairs it.
      onHost(key, { age: DAY, sequence: "9" })
      expect((await downloadWithHost()).incomplete, change).toEqual([])
    }
    onHost(key, { age: DAY, sequence: "10", parts: ["ciphertext.age"] })
    await downloadWithHost()
    rmSync(join(hostRoot(), key), { recursive: true })
    expect((await downloadWithHost()).incomplete).toEqual(lostOf(`${name}.2`))
    expect(await asideOf(`${name}.2`)).toContain("NOT covered")
    expect((await downloadWithHost()).incomplete).toEqual([])
  })

  it.each(["EACCES", "EIO"])(
    "stops when it cannot read the batches of the host (%s)",
    async (code) => {
      onHost(keyOf(DAY), { age: DAY })
      for (const [method, path] of [
        ["readdirSync", "host-erasures"],
        ["readdirSync", `host-erasures/${keyOf(DAY)}`],
        ["readFileSync", `host-erasures/${keyOf(DAY)}/envelope.json`],
        ["readFileSync", `host-erasures/${keyOf(DAY)}/ciphertext.age`],
      ] as const) {
        await expect(
          withFault({ method, code, path }, downloadWithHost),
          path
        ).rejects.toMatchObject({
          code,
        })
      }
      expect((await downloadWithHost()).batches.local).toBe(1)
    }
  )

  it("does not overlook something else among the batches of the host", async () => {
    mkdirSync(join(hostRoot(), ".tmp"), { recursive: true })
    expect((await downloadWithHost()).batches.local).toBe(0)
    writeFileSync(join(hostRoot(), "notes"), "x")
    await expect(downloadWithHost()).rejects.toThrow("host erasure directory has something")
  })

  it("restores a local backup without the storage, with everything that was put in place", async () => {
    const id = held("daily/unused", "manual")
    mkdirSync(join(directory, "backup"), { mode: 0o700 })
    for (const file of ["backup-manifest.json", "database.dump.age", "baseline.json.age"]) {
      writeFileSync(join(directory, "backup", file), objects.get(`daily/unused/${file}`)!.bytes, {
        mode: 0o600,
      })
    }
    onHost(keyOf(DAY), { age: DAY, sequence: "12" })
    const offline = (set = `local/${id}`) =>
      download(set, { hostBatches: hostRoot(), offline: true })
    await expect(offline("daily/2026-12-26")).rejects.toThrow("only a set of this host")
    await expect(offline()).rejects.toThrow("config package v1 is missing")
    mkdirSync(join(directory, "config"), { recursive: true, mode: 0o700 })
    writeFileSync(join(directory, "config", "config-v1.json.enc"), config, { mode: 0o600 })
    requested = []
    // A batch by hand that lost a part is as bad as one of the storage.
    mkdirSync(join(directory, "erasures", keyOf(2 * DAY)), { recursive: true, mode: 0o700 })
    writeFileSync(join(directory, "erasures", keyOf(2 * DAY), "ciphertext.age"), "x")
    writeFileSync(join(directory, "erasures", keyOf(2 * DAY), "envelope.json"), "{")
    expect((await offline()).incomplete).toEqual(lostOf(`erasures/${keyOf(2 * DAY)}`))
    rmSync(join(directory, "erasures", keyOf(2 * DAY)), { recursive: true })
    // A download that the storage stopped is not finished without it.
    mkdirSync(join(directory, "hold"), { mode: 0o700 })
    writeFileSync(join(directory, "hold", ".comparing"), `hold/${keyOf(DAY)}\tunknown`)
    await expect(offline()).rejects.toThrow("comparison of hold/ did not finish")
    rmSync(join(directory, "hold", ".comparing"))
    for (const _ of ["first", "second"]) {
      expect(await offline()).toMatchObject({
        ...{ incomplete: [], batches: { erasures: 0, hold: 0, local: 1 }, stored: null },
        latest: { sequence: "12" },
      })
    }
    expect(requested).toEqual([])
  })
})

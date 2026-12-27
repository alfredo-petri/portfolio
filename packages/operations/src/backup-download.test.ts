import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { downloadRestoration, type DownloadReport } from "./backup-download.ts"
import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createLocalErasureDestination } from "./erasure-destination.ts"
import { setAsideBatch } from "./rejected-batches.ts"
import { ObjectStorageError, type S3ObjectStorage } from "./s3.ts"
import { withFault } from "./testing/fs-faults.ts"

const KEY_REF = "host-ed25519:test-1"
const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse("2026-12-26T12:00:00.000Z")
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

// The storage dates its objects and its listings, and may lose an object after listing it.
type Stored = { bytes: Uint8Array; modifiedAt: Date | null; vanishes?: boolean }

describe("batches that lost a part, in the download of a restoration (Spec 004, 8.1)", () => {
  const signing = generateEd25519KeyPair()
  const signingPublicKeys = { [KEY_REF]: signing.publicKey }
  const config = bytesOf("synthetic package")
  let objects: Map<string, Stored>
  let directory: string
  let listedAt: Date | null

  const storage: S3ObjectStorage = {
    putObject: async () => undefined,
    getObject: async (key) => {
      const found = objects.get(key)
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
    const ciphertext = bytesOf(`ciphertext of ${name}`)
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
  const download = (): Promise<DownloadReport> =>
    downloadRestoration({
      storage,
      set: "daily/2026-12-26",
      directory,
      signingPublicKeys,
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
    put(`${name}/ciphertext.age`, bytesOf("ciphertext of another upload, which is longer"))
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
})

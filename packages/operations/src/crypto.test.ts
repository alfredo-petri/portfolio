import { describe, expect, it } from "vitest"

import {
  canonicalJson,
  decryptAge,
  encryptAge,
  generateAgeIdentity,
  generateEd25519KeyPair,
  signJson,
  verifySignedJson,
} from "./crypto.ts"

describe("age encryption (X25519 + ChaCha20-Poly1305)", () => {
  it("round-trips with the matching X25519 identity and refuses another", async () => {
    const first = await generateAgeIdentity()
    const second = await generateAgeIdentity()
    const plaintext = new TextEncoder().encode("synthetic backup payload")
    const ciphertext = await encryptAge(plaintext, first.recipient)

    expect(first.recipient).toMatch(/^age1/)
    expect(first.identity).toMatch(/^AGE-SECRET-KEY-1/)
    expect(Buffer.from(ciphertext).toString("utf8")).not.toContain("synthetic backup payload")
    expect(Buffer.from(await decryptAge(ciphertext, first.identity))).toEqual(
      Buffer.from(plaintext)
    )
    await expect(decryptAge(ciphertext, second.identity)).rejects.toThrow()
  })

  it("refuses malformed recipients without echoing the value", async () => {
    const invalid = "not-an-age-recipient-secret-value"
    await expect(encryptAge(new Uint8Array([1]), invalid)).rejects.toThrow()
    const error = await encryptAge(new Uint8Array([1]), invalid).catch((e: Error) => e)
    expect(String(error)).not.toContain(invalid)
  })
})

describe("Ed25519 signed JSON", () => {
  it("produces distinct signing and encryption keys and verifies canonical content", async () => {
    const age = await generateAgeIdentity()
    const pair = generateEd25519KeyPair()
    const other = generateEd25519KeyPair()
    expect(pair.publicKey).not.toBe(age.identity)
    expect(pair.publicKey).not.toBe(other.publicKey)
    expect(pair.publicKey).not.toBe(pair.privateKey)

    const signed = signJson({ version: 1, sequence: "7", nested: { b: 1, a: 2 } }, pair.privateKey)
    expect(signed.signature).toMatch(/^[A-Za-z0-9+/]+=*$/)
    expect(verifySignedJson({ ...signed, nested: { a: 2, b: 1 } }, pair.publicKey)).toBe(true)
    expect(verifySignedJson({ ...signed, sequence: "8" }, pair.publicKey)).toBe(false)
    expect(verifySignedJson(signed, other.publicKey)).toBe(false)
    expect(verifySignedJson({ ...signed, signature: "AAAA" }, pair.publicKey)).toBe(false)
    expect(verifySignedJson({ version: 1 }, pair.publicKey)).toBe(false)
    expect(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe('{"a":[2,{"c":3,"d":4}],"b":1}')
  })
})

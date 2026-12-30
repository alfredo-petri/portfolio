import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"
import { gzipSync } from "node:zlib"

import { checkoutDigests, TEST_CONTENT_SENTINEL } from "../apps/web/src/content/origin.ts"
import { blobsWithText } from "../infra/docker/test/helpers/layers.mts"
import { checkoutContentSha256 } from "./release-content.mts"

const ROOT = resolve(import.meta.dirname, "..")
const FILES = ["profile", "experience", "projects", "site"] as const

const directory = (t: TestContext) => {
  const path = mkdtempSync(join(tmpdir(), "portfolio-release-content-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

describe("content of the checkout for the release build (CA-40)", () => {
  it("comes from the commit, so nothing copied over the files later becomes the reference", (t) => {
    const root = directory(t)
    const content = join(root, "apps/web/content")
    mkdirSync(content, { recursive: true })
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: root,
        stdio: "pipe",
        // Inside a hook, these would lead to the repository of the hook.
        env: Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
        ),
      })
    git("init", "--quiet")
    for (const file of FILES) writeFileSync(join(content, `${file}.json`), `"${file}"\n`)
    git("add", ".")
    git("commit", "--quiet", "--no-verify", "-m", "content")
    const committed = checkoutContentSha256(root)
    const digests = checkoutDigests({ WEB_CONTENT_SHA256: committed })
    assert.equal(new Set(Object.values(digests ?? {})).size, 4)

    for (const file of FILES) {
      cpSync(join(ROOT, `apps/web/test/content/${file}.json`), join(content, `${file}.json`))
      assert.equal(checkoutContentSha256(root), committed, file)
    }
    git("commit", "--quiet", "--no-verify", "-am", "other content")
    assert.notEqual(checkoutContentSha256(root), committed)
    git("rm", "--quiet", "apps/web/content/site.json")
    git("commit", "--quiet", "--no-verify", "-m", "no site")
    assert.throws(() => checkoutContentSha256(root), /apps\/web\/content\/site\.json/)
  })
})

describe("search for the test content in every blob of an image (CA-40)", () => {
  it("reads inside the compressed layers, and does not take a similar text for the mark", (t) => {
    const layout = directory(t)
    const blobs = join(layout, "blobs/sha256")
    mkdirSync(blobs, { recursive: true })
    const legitimate = "fictional https://example.com/fictional-atlas fixture-atlas"
    writeFileSync(join(blobs, "layer"), gzipSync(`tar ${legitimate} tar`))
    writeFileSync(join(blobs, "config"), "{}")
    assert.deepEqual(blobsWithText(layout, TEST_CONTENT_SENTINEL), [])
    assert.deepEqual(blobsWithText(layout, "https://example.com/fictional-atlas"), ["layer"])
    // Deleted by a later layer, it would still be in the image.
    writeFileSync(join(blobs, "earlier"), gzipSync(`x ${TEST_CONTENT_SENTINEL}profile x`))
    assert.deepEqual(blobsWithText(layout, TEST_CONTENT_SENTINEL), ["earlier"])
    rmSync(blobs, { recursive: true })
    mkdirSync(blobs)
    assert.throws(() => blobsWithText(layout, TEST_CONTENT_SENTINEL), /has no blobs/)
  })
})

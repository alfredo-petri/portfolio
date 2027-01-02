import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it, type TestContext } from "node:test"
import { gzipSync } from "node:zlib"

import {
  checkoutDigests,
  digestsOf,
  TEST_CONTENT_SENTINEL,
} from "../apps/web/src/content/origin.ts"
import { checkoutSeoDigests, seoDigestsOf } from "../apps/web/src/site/seo-origin.ts"
import { blobsWithText } from "../infra/docker/test/helpers/layers.mts"
import { checkoutContentSha256, checkoutSeoSha256 } from "./release-content.mts"

const ROOT = resolve(import.meta.dirname, "..")
const FILES = ["profile", "experience", "projects", "site"] as const

const directory = (t: TestContext) => {
  const path = mkdtempSync(join(tmpdir(), "portfolio-release-content-"))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

/** A repository of the test, without what a hook would lead to. */
const repository = (root: string) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))
  )
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: root,
      stdio: "pipe",
      env,
    })
  git("init", "--quiet")
  return git
}

describe("content of the commit, read by its bytes (CA-40, CA-48)", () => {
  const SECRET = "SENTINEL-9e3f70"
  const texts: Record<string, string> = {
    profile: '\uFEFF{ "a": "é" }\r\n',
    experience: "[]\n",
    projects: '["\u{1F600}"]\n',
    site: "{}",
  }
  const nameOf = (path: string) => /^apps\/web\/content\/(\w+)\.json$/.exec(path)?.[1] ?? ""

  it("gives the hashes of the four files, whatever their letters", () => {
    const value = checkoutContentSha256("/invented", (_, path) =>
      Buffer.from(texts[nameOf(path)] ?? "")
    )
    const { profile = "", experience = "", projects = "", site = "" } = texts
    assert.deepEqual(
      checkoutDigests({ WEB_CONTENT_SHA256: value }),
      digestsOf({ profile, experience, projects, site })
    )
  })

  it("is refused by the name of the file alone", () => {
    const refusal = (show: (root: string, path: string) => Buffer): string => {
      try {
        checkoutContentSha256("/invented", show)
      } catch (error) {
        assert.ok(error instanceof Error)
        assert.deepEqual([error.cause, Object.keys(error)], [undefined, []])
        assert.equal(String(error.stack).includes(SECRET), false)
        return error.message
      }
      return "accepted"
    }
    const unread = "The content of the commit cannot be read: apps/web/content"
    const broken = Buffer.concat([Buffer.from(SECRET), Buffer.from([0xc3, 0x28])])
    assert.equal(
      refusal((_, path) => (nameOf(path) === "projects" ? broken : Buffer.from("{}"))),
      `${unread}/projects.json`
    )
    assert.equal(
      refusal((_, path) => {
        if (nameOf(path) !== "site" && nameOf(path) !== "profile") return Buffer.from("[]")
        throw Object.assign(new Error(`fatal: /home/${SECRET}`), { stderr: SECRET })
      }),
      `${unread}/profile.json, apps/web/content/site.json`
    )
  })
})

describe("content of the checkout for the release build (CA-40)", () => {
  it("comes from the commit, so nothing copied over the files later becomes the reference", (t) => {
    const root = directory(t)
    const content = join(root, "apps/web/content")
    mkdirSync(content, { recursive: true })
    const git = repository(root)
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

describe("SEO texts of the checkout for the release build (CA-48)", () => {
  const SECRET = "SENTINEL-4c81aa"
  const refusal = (read: () => unknown): string => {
    try {
      read()
    } catch (error) {
      assert.ok(error instanceof Error)
      assert.deepEqual([error.cause, error.stack], [undefined, ""])
      assert.deepEqual(Object.keys(error), [])
      return error.message
    }
    return "accepted"
  }

  it("are the bytes of the two files, in the form that the build reads", () => {
    // A mark, both kinds of line break and letters that have more than one byte.
    const files = { en: `\uFEFF{ "a": "é" }\r\n`, "pt-BR": '{ "a": "\u{1F600}" }\n' }
    const asked: string[] = []
    const value = checkoutSeoSha256("/invented", (root, path) => {
      asked.push(`${root} ${path}`)
      return Buffer.from(path.endsWith("/en.json") ? files.en : files["pt-BR"])
    })
    assert.deepEqual(asked, ["/invented apps/web/seo/en.json", "/invented apps/web/seo/pt-BR.json"])
    assert.match(value, /^en:[0-9a-f]{64},pt-BR:[0-9a-f]{64}$/)
    assert.deepEqual(checkoutSeoDigests({ WEB_SEO_SHA256: value }), seoDigestsOf(files))
  })

  it("are refused by the name of the file alone, when one is not there or is not a text", () => {
    const unread = "The SEO texts of the commit cannot be read"
    const absent = () => {
      throw Object.assign(new Error(`fatal: /home/${SECRET}`), { stdout: SECRET })
    }
    assert.equal(
      refusal(() => checkoutSeoSha256("/invented", absent)),
      `${unread}: apps/web/seo/en.json, apps/web/seo/pt-BR.json`
    )
    // Bytes that would become a character that another file may really have.
    const broken = Buffer.concat([Buffer.from(SECRET), Buffer.from([0xff])])
    const one = (_: string, path: string) =>
      path.endsWith("/pt-BR.json") ? broken : Buffer.from("{}")
    assert.equal(
      refusal(() => checkoutSeoSha256("/invented", one)),
      `${unread}: apps/web/seo/pt-BR.json`
    )
  })

  it("come from the commit, so nothing copied over the files later becomes the reference", (t) => {
    const root = directory(t)
    const seo = join(root, "apps/web/seo")
    mkdirSync(seo, { recursive: true })
    const git = repository(root)
    const files = { en: '"en"\r\n', "pt-BR": '"português"\n' }
    for (const [locale, text] of Object.entries(files)) {
      writeFileSync(join(seo, `${locale}.json`), text)
    }
    git("-c", "core.autocrlf=false", "add", ".")
    git("commit", "--quiet", "--no-verify", "-m", "texts")
    const committed = checkoutSeoSha256(root)
    assert.deepEqual(checkoutSeoDigests({ WEB_SEO_SHA256: committed }), seoDigestsOf(files))

    for (const locale of ["en", "pt-BR"]) {
      cpSync(join(ROOT, `apps/web/test/seo/${locale}.json`), join(seo, `${locale}.json`))
      assert.equal(checkoutSeoSha256(root), committed, locale)
    }
    git("commit", "--quiet", "--no-verify", "-am", "other texts")
    assert.notEqual(checkoutSeoSha256(root), committed)
    git("rm", "--quiet", "apps/web/seo/en.json")
    git("commit", "--quiet", "--no-verify", "-m", "no English")
    assert.equal(
      refusal(() => checkoutSeoSha256(root)),
      "The SEO texts of the commit cannot be read: apps/web/seo/en.json"
    )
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

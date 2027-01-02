import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { docker, ROOT } from "../helpers/containers.mts"

describe("Docker build context exclusions (T02/T03)", { timeout: 120_000 }, () => {
  it("keeps the test content out of the context of the releases (CA-40)", () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-dockerignore-"))
    try {
      const build = (path: string) => {
        const dockerfile = join(directory, "Dockerfile")
        writeFileSync(dockerfile, `FROM scratch\nCOPY ${path} /copied\n`)
        const output = ["--output", `type=local,dest=${join(directory, "out")}`]
        return docker(["buildx", "build", "--progress=plain", ...output, "-f", dockerfile, ROOT], {
          allowFailure: true,
        })
      }
      // Its SEO texts too (CA-48).
      for (const file of ["content/projects.json", "seo/en.json", "seo/pt-BR.json"]) {
        assert.equal(existsSync(join(ROOT, "apps/web/test", file)), true, file)
        const rejected = build(`apps/web/test/${file}`)
        assert.notEqual(rejected.status, 0, file)
        assert.match(rejected.stdout + rejected.stderr, /not found|failed to compute cache key/i)
        const accepted = build(`apps/web/${file}`)
        assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("keeps nested .env files out of the build context while copying normal files", () => {
    const sentinel = join(ROOT, "apps/web/.env.context-probe")
    const directory = mkdtempSync(join(tmpdir(), "portfolio-dockerignore-"))
    writeFileSync(sentinel, `PORTFOLIO_PROBE=${randomBytes(8).toString("hex")}\n`)
    try {
      const dockerfile = join(directory, "Dockerfile")
      writeFileSync(dockerfile, "FROM scratch\nCOPY apps/web/.env.context-probe /sentinel\n")
      const rejected = docker(
        [
          "buildx",
          "build",
          "--progress=plain",
          "--output",
          `type=local,dest=${join(directory, "rejected")}`,
          "-f",
          dockerfile,
          ROOT,
        ],
        { allowFailure: true }
      )
      assert.notEqual(
        rejected.status,
        0,
        `nested .env must not enter the build context:\n${rejected.stdout}\n${rejected.stderr}`
      )
      assert.match(
        rejected.stdout + rejected.stderr,
        /not found|failed to compute cache key|failed to solve/i
      )

      const positiveDockerfile = join(directory, "Dockerfile.positive")
      writeFileSync(positiveDockerfile, "FROM scratch\nCOPY package.json /package.json\n")
      const positive = docker(
        [
          "buildx",
          "build",
          "--progress=plain",
          "--output",
          `type=local,dest=${join(directory, "positive")}`,
          "-f",
          positiveDockerfile,
          ROOT,
        ],
        { allowFailure: true }
      )
      assert.equal(positive.status, 0, positive.stdout + positive.stderr)
      assert.equal(existsSync(join(directory, "positive", "package.json")), true)
    } finally {
      rmSync(sentinel, { force: true })
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"

const ROOT = resolve(import.meta.dirname, "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

const NODE_BASE =
  "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214"
const REGISTRY_IMAGE =
  "registry:3@sha256:5632e29d4a6e320ed59c1a137df0eb5180f5902d27f737f7ff0e337b5c4efa04"
const POSTGRES_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
const TRIVY_IMAGE =
  "aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36"

describe("minimal release images (T02/T03/T26/T33/T39)", () => {
  it("declares four service targets with pinned Node and distinct non-root users", () => {
    const dockerfile = read("docker/Dockerfile")
    assert.match(dockerfile, new RegExp(`ARG NODE_IMAGE=${NODE_BASE.replaceAll(":", "\\:")}`))
    const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1])
    assert.ok(froms.length >= 4)
    for (const source of froms) {
      if (source === "${NODE_IMAGE}") continue
      if (/^(?:base|deps|build|runtime-base|export-[a-z-]+)$/.test(source)) continue
      assert.match(source, /@sha256:[0-9a-f]{64}$/, `unpinned FROM ${source}`)
    }
    for (const [target, uid] of [
      ["web", 10001],
      ["api", 10002],
      ["worker", 10003],
      ["rum-gateway", 10004],
    ] as const) {
      assert.match(dockerfile, new RegExp(`FROM\\s+\\S+\\s+AS\\s+runtime-${target}\\b`))
      const section = dockerfile.split(new RegExp(`AS\\s+runtime-${target}\\b`))[1] ?? ""
      const beforeNext =
        section.indexOf("\nFROM ") >= 0 ? section.slice(0, section.indexOf("\nFROM ")) : section
      assert.match(beforeNext, new RegExp(`USER\\s+${uid}:${uid}`), `${target} user`)
      assert.match(beforeNext, new RegExp(`groupadd[^\\n]*\\b${uid}\\b`), `${target} gid`)
    }
    assert.doesNotMatch(dockerfile, /:latest\b/)
    assert.doesNotMatch(dockerfile, /--from=\S+:\S+\s/)
    assert.doesNotMatch(dockerfile, /ENV\s+.*(SECRET|PASSWORD|TOKEN|KEY)/)
    assert.doesNotMatch(dockerfile, /ARG\s+.*(SECRET|PASSWORD|TOKEN|PRIVATE_KEY)/)
  })

  it("installs pnpm from a verified pinned tarball without npm or yarn", () => {
    const installer = read("docker/install-pnpm.mjs")
    assert.match(installer, /pnpm-11\.8\.0\.tgz/)
    assert.match(installer, /sha512-/)
    assert.doesNotMatch(installer, /npm\s+(install|i)|yarn/)
    const dockerfile = read("docker/Dockerfile")
    assert.match(dockerfile, /install-pnpm\.mjs/)
    assert.match(dockerfile, /pnpm install --frozen-lockfile/)
    assert.doesNotMatch(dockerfile, /\b(?:npm|yarn)\s+(?:install|ci)\b|yarn/)
    assert.match(dockerfile, /pnpm (?:install|--filter|-r)/)
  })

  it("excludes local state, secrets, caches, reports and build output from the Docker context", () => {
    const ignore = read(".dockerignore")
    for (const pattern of [
      ".git",
      "node_modules",
      ".env*",
      ".next",
      ".cache",
      "coverage",
      "playwright-report",
      "test-results",
      "dist",
      ".astro",
      ".tmp",
    ]) {
      assert.ok(ignore.split(/\r?\n/).includes(pattern), `.dockerignore must contain ${pattern}`)
    }
  })

  it("runs the release tests in CI with pinned auxiliary images and never logs in or pushes to GHCR on PR", () => {
    const workflow = read(".github/workflows/ci.yml")
    const imagesJob = workflow.split(/\n\s{2}images:\n/)[1]
    assert.ok(imagesJob, "ci.yml must define an images job")
    assert.match(imagesJob, /PORTFOLIO_DOCKER_CONTEXT: default/)
    assert.match(imagesJob, /pnpm test:images/)
    assert.match(workflow, /permissions:\s*\n\s*contents: read/)
    assert.doesNotMatch(workflow, /docker\/login-action|packages: write/)
    assert.match(workflow, /docker buildx/)
    for (const image of [REGISTRY_IMAGE, POSTGRES_IMAGE, TRIVY_IMAGE]) {
      assert.ok(existsSync(join(ROOT, "package.json")))
      assert.ok(image.includes("@sha256:"))
    }
    const client = read("infra/docker/test/helpers/containers.mts")
    for (const image of [REGISTRY_IMAGE, POSTGRES_IMAGE, TRIVY_IMAGE]) {
      assert.ok(client.includes(image), `test helper must pin ${image}`)
    }
    const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> }
    assert.equal(typeof pkg.scripts?.["test:images"], "string")
  })

  it("compiles and starts the web wrapper as JavaScript when WEB_ADAPTER=node", () => {
    const web = JSON.parse(read("apps/web/package.json")) as {
      scripts?: Record<string, string>
      files?: string[]
    }
    assert.equal(web.scripts?.start, "node dist/server/main.js")
    assert.match(web.scripts?.build ?? "", /WEB_ADAPTER.*node/)
    assert.ok(web.files?.includes("dist"))
    const tsconfig = JSON.parse(read("apps/web/tsconfig.build.json")) as {
      compilerOptions?: Record<string, unknown>
    }
    assert.equal(tsconfig.compilerOptions?.outDir, "dist")
  })
})

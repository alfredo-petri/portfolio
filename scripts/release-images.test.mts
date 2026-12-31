import assert from "node:assert/strict"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"

import { CONTENT_LABEL, TEST_CONTENT_IMAGE } from "../infra/deploy/image-content.mts"
import { pruneRuntime } from "./packaging-runtime.mts"
import { escapeRegExp } from "./release-descriptor.mts"
import { RELEASE_SERVICES } from "./release-manifest.mts"

const ROOT = resolve(import.meta.dirname, "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

const NODE_BASE =
  "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214"
const POSTGRES_TOOLS_BASE =
  "postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774"
const REGISTRY_IMAGE =
  "registry:3@sha256:5632e29d4a6e320ed59c1a137df0eb5180f5902d27f737f7ff0e337b5c4efa04"
const POSTGRES_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
const TRIVY_IMAGE =
  "aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36"
const POSTGRES_TOOLS_IMAGE =
  "postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774"

// The instructions of one stage, without comments, and the stage that it starts from.
const stageOf = (dockerfile: string, name: string): { from: string; body: string } => {
  const stages = dockerfile
    .replace(/^#.*\n/gm, "")
    .split(/^(?=FROM )/m)
    .flatMap((text) => {
      const [, from = "", stage] = /^FROM (\S+) AS (\S+)\n/.exec(text) ?? []
      return stage === name ? [{ from, body: text.slice(text.indexOf("\n") + 1).trim() }] : []
    })
  assert.equal(stages.length, 1, `one stage ${name}`)
  return stages[0] ?? { from: "", body: "" }
}

describe("minimal release images (T02/T03/T26/T33/T39)", () => {
  it("declares four service targets with pinned Node and distinct non-root users", () => {
    const dockerfile = read("docker/Dockerfile")
    assert.match(dockerfile, new RegExp(`ARG NODE_IMAGE=${NODE_BASE.replaceAll(":", "\\:")}`))
    assert.match(
      dockerfile,
      new RegExp(`ARG\\s+POSTGRES_TOOLS_IMAGE=${POSTGRES_TOOLS_BASE.replaceAll(":", "\\:")}`)
    )
    const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1])
    assert.ok(froms.length >= 4)
    for (const source of froms) {
      if (source === "${NODE_IMAGE}" || source === "${POSTGRES_TOOLS_IMAGE}") continue
      // The empty image: what the context with the test content replaces.
      if (source === "scratch") continue
      if (/^(?:base|deps|verified|build|build-web-test-content)$/.test(source)) continue
      if (/^(?:runtime-base|runtime-web-base|export-[a-z-]+)$/.test(source)) continue
      assert.match(source, /@sha256:[0-9a-f]{64}$/, `unpinned FROM ${source}`)
    }
    for (const [target, uid] of [
      ["web-base", 10001],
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

  it("provides the derived operations job image with pinned PostgreSQL 18 client tools", () => {
    const dockerfile = read("docker/Dockerfile")
    assert.deepEqual(RELEASE_SERVICES, ["web", "api", "worker", "rum-gateway", "operations"])
    assert.match(dockerfile, /FROM \$\{POSTGRES_TOOLS_IMAGE\} AS postgres-tools/)
    assert.match(dockerfile, /FROM build AS export-operations/)
    assert.match(dockerfile, /FROM runtime-base AS runtime-operations/)
    assert.match(
      dockerfile,
      /cp \/usr\/lib\/postgresql\/18\/bin\/pg_dump \/usr\/lib\/postgresql\/18\/bin\/pg_restore/
    )
    assert.match(dockerfile, /@portfolio\/operations/)
    assert.match(dockerfile, /groupadd[^\n]*\b10005\b/)
    assert.match(dockerfile, /USER\s+10005:10005/)
    const integration = read("infra/docker/test/integration/release-images.integration.test.mts")
    assert.match(integration, /operations: "runtime-operations"/)
    assert.match(integration, /operations: 10005/)
    assert.match(
      integration,
      /SERVICES: readonly ReleaseService\[\] = \[[\s\S]*?"operations"[\s\S]*?\]/
    )
    assert.match(read("aicontext/infraestrutura.md"), /cinco imagens|operações.*manifesto/i)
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

  it("links the Docker build to the exact descriptor file and its migration/CI metadata", () => {
    const dockerfile = read("docker/Dockerfile")
    assert.match(dockerfile, /COPY release-descriptor\.json/)
    // Both builds of the web, and no other stage, enable the browser RUM.
    for (const stage of ["build", "build-web-test-content"]) {
      assert.match(
        stageOf(dockerfile, stage).body,
        /WEB_ADAPTER=node \\\n\s+WEB_RUM=true/,
        `RUM in ${stage}`
      )
    }
    assert.equal(dockerfile.match(/WEB_RUM=true/g)?.length, 2)
    assert.match(dockerfile, /ARG MIGRATIONS_HASH/)
    assert.match(dockerfile, /ARG CI_RUN_REF/)
    assert.match(dockerfile, /--descriptor release-descriptor\.json/)
    assert.match(dockerfile, /--migrations-hash "\$MIGRATIONS_HASH"/)
    assert.match(dockerfile, /--ci-run-ref "\$CI_RUN_REF"/)
    assert.match(dockerfile, /--descriptor-sha256 "\$DESCRIPTOR_SHA256"/)
  })

  it("builds the web with test content apart, from the same code and into the same runtime (CA-40)", () => {
    const dockerfile = read("docker/Dockerfile")
    const stage = (name: string) => stageOf(dockerfile, name)
    // The metadata is verified before the two builds divide, and the real one ends there.
    assert.equal(stage("verified").from, "deps")
    assert.match(stage("verified").body, /release-descriptor\.mts verify-build/)
    assert.equal(stage("build").from, "verified")
    assert.equal(stage("build-web-test-content").from, "verified")
    // Without the named context the mount is empty and the build stops: no registry is asked for it.
    assert.deepEqual(stage("web-test-content"), { from: "scratch", body: "" })
    const mount =
      "RUN --mount=type=bind,from=web-test-content,target=/src/apps/web/content \\\n    WEB_CONTENT=test \\\n    "
    // The real one also says which files the checkout has, and refuses any other.
    const checkout = 'ARG WEB_CONTENT_SHA256\nRUN test -n "$WEB_CONTENT_SHA256"\n'
    const reference = '    WEB_CONTENT_SHA256="$WEB_CONTENT_SHA256" \\\n'
    const whole = stage("build").body
    assert.ok(whole.startsWith(checkout), whole)
    assert.ok(whole.includes(reference), whole)
    const real = whole.replace(checkout, "").replace(reference, "")
    const test = stage("build-web-test-content").body
    assert.ok(test.startsWith(mount), test)
    assert.equal(
      test.replace(mount, "RUN ").replace('--filter "@portfolio/web..."', "-r"),
      real,
      "both builds differ only in the source of the content and in the packages"
    )
    assert.equal(dockerfile.match(/WEB_CONTENT=/g)?.length, 1)
    assert.doesNotMatch(test, /WEB_CONTENT_SHA256/)
    // Every build of the release gives them, from the commit.
    for (const path of [
      "infra/docker/test/integration/release-images.integration.test.mts",
      "infra/compose/test/helpers/fixture.mts",
    ]) {
      assert.match(read(path), /WEB_CONTENT_SHA256(?:: |=\$\{)checkoutContentSha256\(ROOT\)/, path)
    }

    const packaging =
      "RUN node scripts/release-runtime.mts --package @portfolio/web --target /runtime/app"
    assert.deepEqual(stage("export-web"), { from: "build", body: packaging })
    assert.deepEqual(stage("export-web-test-content"), {
      from: "build-web-test-content",
      body: packaging,
    })
    const copy = (from: string) => `COPY --from=${from} /runtime/app /app`
    assert.deepEqual(stage("runtime-web"), { from: "runtime-web-base", body: copy("export-web") })
    assert.deepEqual(stage(TEST_CONTENT_IMAGE), {
      from: "runtime-web-base",
      body: [
        `LABEL org.opencontainers.image.title="${TEST_CONTENT_IMAGE}" \\`,
        `      ${CONTENT_LABEL}="test"`,
        copy("export-web-test-content"),
      ].join("\n"),
    })
    assert.match(stage("runtime-web-base").body, /image\.title="portfolio-web"/)
    assert.equal(dockerfile.split(CONTENT_LABEL).length, 2, "only one image has the label")
    // Neither the real build nor the shared layers ever see those files.
    assert.ok(read(".dockerignore").split(/\r?\n/).includes("apps/web/test/content"))
    // An unnamed target would be the last one.
    assert.match(
      dockerfile
        .trimEnd()
        .split(/^(?=FROM )/m)
        .at(-1) ?? "",
      /AS runtime-operations\n/
    )
  })

  it("prunes .ts, .mts and .cts files and external links from the runtime", () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-prune-"))
    try {
      const runtime = join(directory, "runtime")
      const outside = join(directory, "outside.js")
      mkdirSync(join(runtime, "node_modules", "pkg"), { recursive: true })
      mkdirSync(join(runtime, "node_modules", "@types", "hast"), { recursive: true })
      mkdirSync(
        join(runtime, "node_modules", ".pnpm", "@types+foo@1.0.0", "node_modules", "@types", "foo"),
        {
          recursive: true,
        }
      )
      writeFileSync(join(runtime, "node_modules", "@types", "hast", "index.d.ts"), "export {}\n")
      writeFileSync(
        join(
          runtime,
          "node_modules",
          ".pnpm",
          "@types+foo@1.0.0",
          "node_modules",
          "@types",
          "foo",
          "index.d.ts"
        ),
        "export {}\n"
      )
      for (const name of ["a.ts", "b.mts", "c.cts", "keep.js"]) {
        writeFileSync(join(runtime, "node_modules", "pkg", name), "export {}\n")
      }
      writeFileSync(outside, "export {}\n")
      symlinkSync(outside, join(runtime, "node_modules", "pkg", "external.js"))
      pruneRuntime(runtime)
      assert.equal(existsSync(join(runtime, "node_modules", "@types")), false)
      assert.equal(existsSync(join(runtime, "node_modules", ".pnpm", "@types+foo@1.0.0")), false)
      for (const removed of ["a.ts", "b.mts", "c.cts", "external.js"]) {
        assert.equal(
          existsSync(join(runtime, "node_modules", "pkg", removed)),
          false,
          `${removed} must be pruned`
        )
      }
      assert.equal(existsSync(join(runtime, "node_modules", "pkg", "keep.js")), true)
      assert.equal(lstatSync(join(runtime, "node_modules", "pkg", "keep.js")).isFile(), true)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("excludes local state, secrets, caches, reports and build output from the Docker context", () => {
    const ignore = read(".dockerignore")
    for (const pattern of [
      ".git",
      "node_modules",
      ".env*",
      "**/.env*",
      "release-artifacts",
      ".next",
      ".cache",
      "coverage",
      "playwright-report",
      "test-results",
      // Downloaded into the checkout before the image with test content is built from it.
      "measurements",
      "image-transfer",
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
    assert.match(imagesJob, /PORTFOLIO_RELEASE_OUTPUT_DIR:.*release-artifacts/)
    assert.doesNotMatch(imagesJob, /PORTFOLIO_RELEASE_OUTPUT_DIR:.*\.tmp/)
    assert.match(imagesJob, /path: release-artifacts/)
    assert.match(imagesJob, /if-no-files-found: error/)
    assert.doesNotMatch(imagesJob, /include-hidden-files:\s*false/)
    assert.match(imagesJob, /actions\/download-artifact@v4/)
    assert.match(imagesJob, /downloaded-release-artifacts\/oci-layout\/index\.json/)
    assert.match(imagesJob, /downloaded-release-artifacts\/release-descriptor\.json/)
    assert.match(imagesJob, /downloaded-release-artifacts\/release-manifest\.intermediate\.json/)
    assert.match(imagesJob, /release-manifest\.mts verify/)
    assert.match(imagesJob, /release-oci\.mts verify/)
    for (const image of [REGISTRY_IMAGE, POSTGRES_IMAGE, TRIVY_IMAGE]) {
      assert.ok(existsSync(join(ROOT, "package.json")))
      assert.ok(image.includes("@sha256:"))
    }
    const client = read("infra/docker/test/helpers/containers.mts")
    for (const image of [REGISTRY_IMAGE, POSTGRES_IMAGE, TRIVY_IMAGE, POSTGRES_TOOLS_IMAGE]) {
      assert.ok(client.includes(image), `test helper must pin ${image}`)
    }
    const integration = read("infra/docker/test/integration/release-images.integration.test.mts")
    assert.match(integration, /Object\.assign\(built, await buildSet\(/)
    assert.match(integration, /Object\.assign\(\s*previousBuilt,\s*await buildSet\(/)
    assert.match(
      integration,
      /await settleAllOrThrow\(others\.map\(\(service\) => build\(service\)\)\)/
    )
    assert.doesNotMatch(
      integration.slice(
        integration.indexOf("const buildSet ="),
        integration.indexOf("Object.assign(built,")
      ),
      /Promise\.all\(/
    )
    assert.match(integration, /for \(const name of names\)[\s\S]*forbiddenDev\.has\(name\)/)
    assert.match(integration, /name\.startsWith\("@types\/"\)/)
    const dockerfile = read("docker/Dockerfile")
    assert.match(dockerfile, /dpkg-status/)
    assert.match(dockerfile, /postgresql-client-18/)
    assert.match(dockerfile, /\/var\/lib\/dpkg\/status/)
    assert.throws(() =>
      assert.match(dockerfile.replaceAll("dpkg-status", "removed"), /dpkg-status/)
    )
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

  it("keeps the image inventory and web metadata assertions dynamic for future versions", () => {
    const product = JSON.parse(read("package.json")) as { version: string }
    const integration = read("infra/docker/test/integration/release-images.integration.test.mts")
    const assertNoHardcodedVersion = (source: string, version: string) => {
      const pattern = version
        .split(".")
        .map((part) => escapeRegExp(part))
        .join("\\\\?\\.")
      assert.doesNotMatch(
        source,
        new RegExp(pattern),
        "integration test must derive the version from package.json"
      )
    }
    assert.match(integration, /-name '\*\.ts'/)
    assert.match(integration, /-name '\*\.mts'/)
    assert.match(integration, /-name '\*\.cts'/)
    assert.match(integration, /webMetaVersion\(descriptor\)/)
    assertNoHardcodedVersion(integration, product.version)
    const escapedVersion = product.version.split(".").join("\\.")
    for (const stale of [
      `const stale = "${product.version}"`,
      `const stale = "${product.version}+sha"`,
      `const stale = /${escapedVersion}\\+/`,
    ]) {
      const mutated = `${integration}\n${stale}\n`
      assert.throws(() => assertNoHardcodedVersion(mutated, product.version))
    }
  })
})

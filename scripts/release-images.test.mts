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
import { join, matchesGlob, resolve } from "node:path"
import { describe, it } from "node:test"

import { bakeRequest } from "../infra/compose/test/helpers/fixture.mts"
import { CONTENT_LABEL, TEST_CONTENT_IMAGE } from "../infra/deploy/image-content.mts"
import { pruneRuntime } from "./packaging-runtime.mts"
import { createReleaseDescriptor, escapeRegExp } from "./release-descriptor.mts"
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
    // Without a named context its mount is empty and the build stops: no registry is asked for it.
    for (const context of ["web-test-content", "web-test-seo"]) {
      assert.deepEqual(stage(context), { from: "scratch", body: "" })
    }
    // Read only, which is what a mount is unless it says otherwise. The hashes of the SEO texts are only
    // declared so that the web build receives and refuses them: Docker would ignore an unknown one.
    const mount = [
      "ARG WEB_SEO_SHA256",
      "RUN --mount=type=bind,from=web-test-content,target=/src/apps/web/content \\",
      "    --mount=type=bind,from=web-test-seo,target=/src/apps/web/seo \\",
      "    WEB_CONTENT=test \\",
      "    ",
    ].join("\n")
    // The real one also says which files the checkout has, and refuses any other.
    const checkout = ["WEB_CONTENT_SHA256", "WEB_SEO_SHA256"]
      .map((name) => `ARG ${name}\nRUN test -n "$${name}"\n`)
      .join("")
    const reference = ["WEB_CONTENT_SHA256", "WEB_SEO_SHA256"]
      .map((name) => `    ${name}="$${name}" \\\n`)
      .join("")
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
      assert.match(read(path), /WEB_SEO_SHA256(?:: |=\$\{)checkoutSeoSha256\(ROOT\)/, path)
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
    const ignored = read(".dockerignore")
      .split(/\r?\n/)
      .filter((line) => line !== "" && !line.startsWith("#"))
    assert.ok(!ignored.some((line) => line.startsWith("!")))
    const isIgnored = (path: string) =>
      path
        .split("/")
        .map((_, index, parts) => parts.slice(0, index + 1).join("/"))
        .some((part) => ignored.some((pattern) => matchesGlob(part, pattern)))
    for (const [folder, name] of [
      ["content", "projects"],
      ["seo", "en"],
      ["seo", "pt-BR"],
    ]) {
      assert.equal(isIgnored(`apps/web/test/${folder}/${name}.json`), true, `test ${name}`)
      // The build of the site needs its own.
      assert.equal(isIgnored(`apps/web/${folder}/${name}.json`), false, `site ${name}`)
    }
    // An unnamed target would be the last one.
    assert.match(
      dockerfile
        .trimEnd()
        .split(/^(?=FROM )/m)
        .at(-1) ?? "",
      /AS runtime-operations\n/
    )
  })

  it("gives each image only the files and the hashes that are for it (CA-48)", () => {
    const descriptor = createReleaseDescriptor({
      version: "0.4.2",
      commit: "c".repeat(40),
      publicOrigin: "https://alfredopetri.dev.br",
      deploymentEnvironment: "production",
      createdAt: "2026-12-24T12:00:00Z",
      migrationsHash: "d".repeat(32),
      ciRunRef: "github-actions:42:attempt-1",
    })
    const release = { descriptor, digest: `sha256:${"e".repeat(64)}` }
    const HASHES = {
      WEB_CONTENT_SHA256: "content of the commit",
      WEB_SEO_SHA256: "SEO of the commit",
    }
    const images = {
      "runtime-web": "a:1",
      "runtime-operations": "b:1",
      [TEST_CONTENT_IMAGE]: "c:1",
    }
    const request = (files: Parameters<typeof bakeRequest>[2]) =>
      bakeRequest(images, release, files, () => HASHES)
    const contexts = (files: Parameters<typeof bakeRequest>[2]) => {
      const { definition, reads } = request(files)
      const [web, operations, test] = Object.keys(images).map((name) => definition.target[name])
      // Never for the images of a release, whatever is asked.
      assert.deepEqual([web?.contexts, operations?.contexts], [undefined, undefined])
      return { given: test?.contexts, reads: reads.filter((path) => path !== ROOT) }
    }

    assert.deepEqual(contexts({ testContent: "/invented/content", testSeo: "/invented/seo" }), {
      given: { "web-test-content": "/invented/content", "web-test-seo": "/invented/seo" },
      reads: ["/invented/content", "/invented/seo"],
    })
    // One that is missing stays missing, for the build to stop: nothing takes its place.
    assert.deepEqual(contexts({ testContent: "/invented/content" }), {
      given: { "web-test-content": "/invented/content" },
      reads: ["/invented/content"],
    })
    assert.deepEqual(contexts({ testSeo: "/invented/seo" }), {
      given: { "web-test-seo": "/invented/seo" },
      reads: ["/invented/seo"],
    })
    assert.deepEqual(contexts({}), { given: undefined, reads: [] })

    const { target } = request({}).definition
    for (const [name, tag] of Object.entries(images)) {
      const { WEB_CONTENT_SHA256, WEB_SEO_SHA256, ...args } = target[name]?.args ?? {}
      const given = Object.entries({ WEB_CONTENT_SHA256, WEB_SEO_SHA256 }).filter(
        ([, text]) => text
      )
      const expected = name === TEST_CONTENT_IMAGE ? [] : Object.entries(HASHES)
      assert.deepEqual(given, expected, name)
      assert.deepEqual(args, {
        SERVICE_VERSION: descriptor.version,
        SERVICE_COMMIT_SHA: descriptor.commit,
        PUBLIC_ORIGIN: descriptor.publicOrigin,
        DEPLOYMENT_ENVIRONMENT: descriptor.deploymentEnvironment,
        CREATED_AT: descriptor.createdAt,
        MIGRATIONS_HASH: descriptor.migrationsHash,
        CI_RUN_REF: descriptor.ciRunRef,
        DESCRIPTOR_SHA256: release.digest,
      })
      assert.deepEqual([target[name]?.target, target[name]?.tags], [name, [tag]])
    }
    // The image with test content does not even need a commit to be read.
    const unread = () => assert.fail("the commit was read")
    bakeRequest({ [TEST_CONTENT_IMAGE]: "c:1" }, release, {}, unread)

    // Who builds it for the CI gives both folders.
    const producer = read("scripts/release-test-image.mts")
    assert.match(producer, /testContent: join\(ROOT, "apps\/web\/test\/content"\)/)
    assert.match(producer, /testSeo: join\(ROOT, "apps\/web\/test\/seo"\)/)
  })

  it("tells what is wrong with a page of an image by its place, never by its body (CA-48)", () => {
    // What a matcher received is in its message: only a yes or a no, a number or a closed list may go to one.
    const received = /\b(?:body|html|\w*Body|text)\b/
    const echoes = (source: string): string[] => {
      const matchers = [
        /assert\.(?:match|doesNotMatch|deepEqual|equal|notEqual)\(\s*([^,]+),/g,
        /expect\(((?:[^()]|\([^()]*\))*)\)\s*\.(?:not\.)?to(?:Contain|Match|Equal|StrictEqual)\(/g,
        // The third argument is the message, and may not have an answer either.
        /assert\.equal\([^,\n]+,[^,\n]+,([^\n]*)\)/g,
        /JSON\.parse\(([^)]*)/g,
      ]
      return matchers.flatMap((matcher) =>
        [...source.matchAll(matcher)].flatMap(([, value = ""]) =>
          received.test(value) && !/\.(?:status|length|headers)\b/.test(value) ? [value.trim()] : []
        )
      )
    }
    // The control: each way in which one of these tests did it.
    for (const wrong of [
      "assert.match(page.html, /a/)",
      'assert.match(\n  production.robots?.body.toString("utf8") ?? "",\n  /a/\n)',
      "assert.deepEqual(other[key]?.body, production[key]?.body, key)",
      'assert.equal(response.status, 202, response.body.toString("utf8"))',
      "expect(html).not.toContain(a)",
      "expect(robotsBody).toBe(a)".replace("toBe", "toEqual"),
      "expect(await sitemapIndex.text()).toContain(a)",
      'JSON.parse(production.health?.body.toString("utf8") ?? "")',
    ]) {
      assert.equal(echoes(wrong).length > 0, true, wrong)
    }
    const integration = read("infra/docker/test/integration/release-images.integration.test.mts")
    const [, t33 = ""] = integration.split('it("T33: ')
    for (const [name, source] of [
      ["T33", t33.split('it("T27: ')[0] ?? ""],
      ["test image", read("infra/docker/test/test-image/web-test-content.test.mts")],
      [
        "E2E stack",
        read("scripts/release-e2e-stack.mts").split("async verifyContactFlow")[1] ?? "",
      ],
      ["E2E T33", read("apps/web/e2e/release-t33.spec.ts")],
      ["E2E SEO", read("apps/web/e2e/seo.spec.ts")],
    ] as const) {
      assert.notEqual(source, "", name)
      assert.deepEqual(echoes(source), [], name)
    }
  })

  it("proves both images by the same functions, each one once (CA-48)", () => {
    const integration = read("infra/docker/test/integration/release-images.integration.test.mts")
    const isolated = read("infra/docker/test/test-image/web-test-content.test.mts")
    for (const source of [integration, isolated]) {
      for (const call of [
        ...["saveImage(", "copyBuild(", "imageTextProblems(", "buildProblems("],
        ...["askDestinations(", "expectedOf(", "waitForWeb("],
      ]) {
        assert.equal(source.split(call).length, 2, call)
      }
      assert.match(source, /answerProblems\(/)
      // The known bytes are the ones of the pinned base and of the lockfile, and not a path.
      const known = "{ base: layerDigests(NODE_IMAGE), candidates: installedPackages(ROOT) }"
      assert.ok(source.includes(`const originals = ${known}`))
      // Only the closed reader sees the output that has a page.
      assert.doesNotMatch(source, /unixRequestScript/)
    }
    // What the web wrote before it was ready is not for a log, and neither is the answer of Docker.
    // Only whether they do: a failure does not write the whole file.
    const stack = read("scripts/release-e2e-stack.mts")
    const [, ready = ""] = stack.split("async waitServiceReady(")
    for (const [name, source] of [
      ["images", integration.split('it("T27: ')[0]],
      ["test image", isolated],
      ["E2E stack", ready.split("stopService(")[0]],
    ] as const) {
      assert.ok(source, name)
      assert.equal(/"logs"|containerLogs/.test(source), false, name)
    }
    assert.match(
      integration,
      /expectedOf\(\s*readOrigin\(ROOT, "site"\),\s*readOrigin\(ROOT, "test"\)/
    )
    assert.match(
      isolated,
      /expectedOf\(\s*readOrigin\(ROOT, "test"\),\s*readOrigin\(ROOT, "site"\)/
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

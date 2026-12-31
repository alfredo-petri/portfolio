// The image with test content (Spec 005, CA-40): built from the same code as the release one, marked in
// every place where a barrier looks for it, and refused by its own process in production. The image is
// the one that release-test-image.mts prepared, the only build of it in the CI.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"

import { TEST_CONTENT_MARK } from "../../../../apps/web/src/server/content-mark.ts"
import { serializeReleaseDescriptor } from "../../../../scripts/release-descriptor.mts"
import { readImageState } from "../../../../scripts/release-e2e-stack.mts"
import { buildReleaseImages } from "../../../compose/test/helpers/fixture.mts"
import {
  CONTENT_LABEL,
  TEST_CONTENT_IMAGE,
  testContentMark,
} from "../../../deploy/image-content.mts"
import {
  docker,
  dockerJson,
  fatalProbeError,
  uniqueName,
  unixRequestScript,
  waitFor,
} from "../helpers/containers.mts"

const HARDENED = [
  ...["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
  ...["--network", "none", "--tmpfs", "/run/portfolio/web:rw,mode=0770,uid=10001,gid=10001"],
]

describe("web image with test content (CA-40)", { timeout: 600_000 }, () => {
  let image = ""
  let descriptorText = ""
  // What somebody could do by mistake: the name of a release on the same image.
  const renamed = `portfolio-web:${uniqueName("renamed")}`
  const containers: string[] = []
  let labels: Record<string, string> = {}

  const environment = (mode: string): string[] =>
    Object.entries({
      PORTFOLIO_RUNTIME_ENV: mode,
      DEPLOYMENT_ENVIRONMENT: labels["io.portfolio.deployment.environment"],
      SERVICE_VERSION: labels["org.opencontainers.image.version"],
      SERVICE_COMMIT_SHA: labels["org.opencontainers.image.revision"],
      PUBLIC_ORIGIN: labels["io.portfolio.public-origin"],
      WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
    }).flatMap(([key, value]) => ["-e", `${key}=${value ?? ""}`])

  before(() => {
    const { descriptor, images } = readImageState()
    assert.ok(images.web)
    image = images.web
    descriptorText = serializeReleaseDescriptor(descriptor)
    docker(["tag", image, renamed])
  })
  after(() => {
    for (const name of containers) docker(["rm", "-f", "-v", name], { allowFailure: true })
    // Only the name of this test: the image is measured afterwards.
    docker(["rmi", "-f", renamed], { allowFailure: true })
  })

  it("has its own title and label, and the user and entry point of the release", () => {
    const [found] = dockerJson<
      { Config: { User: string; Entrypoint: string[]; Cmd: string[]; Labels: typeof labels } }[]
    >(["image", "inspect", renamed])
    assert.ok(found)
    labels = found.Config.Labels
    assert.equal(labels["org.opencontainers.image.title"], TEST_CONTENT_IMAGE)
    assert.equal(labels[CONTENT_LABEL], "test")
    assert.equal(testContentMark(labels), CONTENT_LABEL)
    assert.equal(found.Config.User, "10001:10001")
    assert.deepEqual(
      [...found.Config.Entrypoint, ...found.Config.Cmd],
      ["node", "dist/server/main.js"]
    )
    const files = docker([
      ...["run", "--rm", ...HARDENED, "--entrypoint", "sh", image, "-ec"],
      `ls dist/server/${TEST_CONTENT_MARK}; find / -xdev -name content -not -path '*/node_modules/*' -not -path '/proc/*' -not -path '/usr/*' 2>/dev/null || true`,
    ]).stdout
    assert.equal(files.trim(), `dist/server/${TEST_CONTENT_MARK}`, "the image has no source files")
  })

  it("does not start in production, not even with the name of a release", () => {
    const { status, stdout, stderr } = docker(
      [
        ...["run", "--rm", ...HARDENED, ...environment("production")],
        ...["--entrypoint", "sh", renamed, "-c"],
        "node dist/server/main.js; code=$?; ls -A /run/portfolio/web; exit $code",
      ],
      { allowFailure: true }
    )
    assert.equal(status, 1)
    assert.equal(stdout, "", "no socket was created")
    assert.match(stderr, /A build with test content must not run in production/)
  })

  it("starts isolated, is never indexed and marks every page once", async () => {
    const name = uniqueName("web-test-content")
    containers.push(name)
    docker(["run", "-d", "--name", name, ...HARDENED, ...environment("isolated"), image])
    const get = (path: string) => {
      const { stdout } = docker([
        ...["exec", name, "node", "--input-type=module", "-e"],
        unixRequestScript("GET", path),
      ])
      const { status, headers, bodyBase64 } = JSON.parse(stdout) as {
        status: number
        headers: Record<string, string>
        bodyBase64: string
      }
      return { status, headers, html: Buffer.from(bodyBase64, "base64").toString("utf8") }
    }
    await waitFor(
      () => {
        const running = docker(["inspect", "-f", "{{.State.Running}}", name]).stdout.trim()
        if (running !== "true") {
          throw fatalProbeError(docker(["logs", name], { allowFailure: true }).stderr)
        }
        return get("/health/ready").status === 200 ? true : undefined
      },
      15_000,
      "web with test content"
    )
    for (const [path, status] of [
      ["/", 200],
      ["/pt-br", 200],
      ["/missing", 404],
    ] as const) {
      const page = get(path)
      assert.equal(page.status, status, path)
      assert.equal(page.headers["x-robots-tag"], "noindex", path)
      assert.equal(page.html.match(/<meta name="content-source" content="test">/g)?.length, 1)
      assert.match(page.html, /src="\/_astro\/rum-client\.[0-9a-f]+\.js"/, path)
    }
  })

  it("is not built without its files, instead of using the ones of the site", () => {
    const empty = mkdtempSync(join(tmpdir(), "portfolio-no-content-"))
    try {
      for (const options of [{}, { testContent: empty }]) {
        const target = `${TEST_CONTENT_IMAGE}:${uniqueName("absent")}`
        assert.throws(
          () =>
            buildReleaseImages({ [TEST_CONTENT_IMAGE]: target }, { ...options, descriptorText }),
          /content\/\w+\.json/
        )
        assert.notEqual(docker(["image", "inspect", target], { allowFailure: true }).status, 0)
      }
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})

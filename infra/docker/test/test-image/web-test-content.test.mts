// The image with test content (Spec 005, CA-40): built from the same code as the release one, marked in
// every place where a barrier looks for it, and refused by its own process in production. The image is
// the one that release-test-image.mts prepared, the only build of it in the CI.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"

import { TEST_CONTENT_MARK } from "../../../../apps/web/src/server/content-mark.ts"
import { checkoutSeoSha256 } from "../../../../scripts/release-content.mts"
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
  NODE_IMAGE,
  pullPinned,
  ROOT,
  uniqueName,
} from "../helpers/containers.mts"
import {
  type Answer,
  askDestinations,
  askWeb,
  copyBuild,
  layerDigests,
  logsOf,
  saveImage,
  waitForWeb,
} from "../helpers/web-answer.mts"
import {
  answerProblems,
  buildProblems,
  expectedOf,
  pathsOfPages,
  type Route,
  ROUTES,
} from "../helpers/web-build.mts"
import { imageTextProblems, installedPackages } from "../helpers/web-layers.mts"
import { commonTexts, placesIn, readOrigin } from "../helpers/web-texts.mts"

const SITE = "https://alfredopetri.dev.br"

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

  const sandbox = mkdtempSync(join(tmpdir(), "portfolio-test-image-"))
  // What the image delivers and has to say, read once.
  let read: { dist: string; expected: ReturnType<typeof expectedOf> } | undefined
  const files = () => {
    read ??= {
      dist: copyBuild(image, sandbox),
      expected: expectedOf(
        readOrigin(ROOT, "test"),
        readOrigin(ROOT, "site"),
        commonTexts(ROOT),
        SITE
      ),
    }
    return read
  }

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
    rmSync(sandbox, { recursive: true, force: true })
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
      `ls dist/server/${TEST_CONTENT_MARK}; find / -xdev \\( -name content -o -name seo \\) -not -path '*/node_modules/*' -not -path '/proc/*' -not -path '/usr/*' 2>/dev/null || true`,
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
    await waitForWeb(name, "isolated")
    const { dist, expected } = files()
    const answers = Object.fromEntries(
      ROUTES.map((route) => [route, askWeb(name, route)])
    ) as Record<Route, Answer>
    const version = labels["org.opencontainers.image.version"] ?? ""
    // Only the place of what is wrong, never a page (CA-48).
    const marks = (["/", "/pt-br", "/missing"] as const).flatMap((route) => {
      const html = answers[route].body.toString("utf8")
      const [once, rum] = [
        html.split('<meta name="content-source" content="test">').length === 2,
        /src="\/_astro\/rum-client\.[0-9a-f]+\.js"/.test(html),
      ]
      return [
        ...(once ? [] : [`${route}: the mark of the content is not there once`]),
        ...(rum ? [] : [`${route}: there is no RUM`]),
      ]
    })
    assert.deepEqual(
      [
        ...marks,
        ...answerProblems(answers, dist, expected, { version, indexed: false }),
        ...askDestinations(name, pathsOfPages(dist, SITE)),
        ...placesIn(logsOf(name), expected.sought).map((place) => `${place}, in the log`),
      ],
      []
    )
  })

  it("has every invented SEO text in its place and none of the site, in its files, layers and configuration (CA-48)", () => {
    const { dist, expected } = files()
    assert.deepEqual(buildProblems(dist, expected), [])
    const saved = saveImage(image, sandbox)
    try {
      // Only the bytes of the pinned base and of the installed packages are known.
      pullPinned(NODE_IMAGE)
      const originals = { base: layerDigests(NODE_IMAGE), candidates: installedPackages(ROOT) }
      assert.deepEqual(imageTextProblems(saved, image, expected, originals), [])
    } finally {
      rmSync(saved, { recursive: true, force: true })
    }
  })

  // Also with the SEO texts of the site or with their hashes, without which the release is not built (CA-48).
  it("is not built without its files, instead of using the ones of the site", () => {
    const empty = mkdtempSync(join(tmpdir(), "portfolio-no-content-"))
    const testContent = join(ROOT, "apps/web/test/content")
    const testSeo = join(ROOT, "apps/web/test/seo")
    const WEB_SEO_SHA256 = checkoutSeoSha256(ROOT)
    const cases: [target: string, options: Parameters<typeof buildReleaseImages>[1], RegExp][] = [
      [TEST_CONTENT_IMAGE, {}, /content\/\w+\.json/],
      [TEST_CONTENT_IMAGE, { testContent: empty, testSeo }, /content\/\w+\.json/],
      [TEST_CONTENT_IMAGE, { testContent }, /pt-BR\.json: cannot be read/],
      [TEST_CONTENT_IMAGE, { testContent, testSeo: empty }, /pt-BR\.json: cannot be read/],
      [
        TEST_CONTENT_IMAGE,
        { testContent, testSeo: join(ROOT, "apps/web/seo") },
        /needs the files of apps\/web\/test\/seo in place of seo: en\.json, pt-BR\.json/,
      ],
      // The right hashes, so that only their presence is wrong.
      [
        TEST_CONTENT_IMAGE,
        { testContent, testSeo, args: { WEB_SEO_SHA256 } },
        /test SEO texts are not of the checkout/,
      ],
      ["runtime-web", { args: { WEB_SEO_SHA256: "" } }, /WEB_SEO_SHA256.*did not complete/],
    ]
    try {
      for (const [target, options, problem] of cases) {
        const tag = `${target}:${uniqueName("absent")}`
        assert.throws(
          () => buildReleaseImages({ [target]: tag }, { ...options, descriptorText }),
          problem
        )
        assert.notEqual(docker(["image", "inspect", tag], { allowFailure: true }).status, 0)
      }
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})

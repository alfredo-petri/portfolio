// The check of portfolio.service on the images that it is about to start (CA-40), with the real Docker
// client and Compose. The daemon is a stand-in on a socket of the test, which only answers what the
// images are and records every request: nothing may be downloaded, created or stopped.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, before, beforeEach, describe, it } from "node:test"

import {
  CONTENT_LABEL,
  releaseImageProblem,
  TEST_CONTENT_IMAGE,
} from "../../../deploy/image-content.mts"
import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { runProcess } from "../helpers/alerting.mts"
import { FIXTURE_ENV, PRODUCTION_COMPOSE, productionCompose } from "../helpers/compose.mts"

const SCRIPT = resolve(import.meta.dirname, "../../release-images.sh")
const TITLE = "org.opencontainers.image.title"
const digest = (fill: string) => `sha256:${fill.repeat(64)}`
const WEB = `ghcr.io/alfredo-petri/portfolio-web@${digest("3")}`

type Image = { digests: string[] | null; labels: Record<string, string> | null }

describe("images that portfolio.service starts (CA-40)", { timeout: 120_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-images-"))
  const file = join(root, "compose.yml")
  const socket = join(root, "docker.sock")
  let images = new Map<string, Image | "unreadable">()
  let requests: string[] = []
  let server: Server | undefined

  const listen = () =>
    new Promise<void>((done) => {
      server = createServer((request, response) => {
        const path = decodeURIComponent((request.url ?? "").replace(/^\/v[\d.]+/, ""))
        requests.push(`${request.method} ${path}`)
        response.setHeader("api-version", "1.51")
        response.setHeader("content-type", "application/json")
        const name = /^\/images\/(.+)\/json/.exec(path)?.[1]
        const image = images.get(name ?? "")
        if (path === "/_ping") response.end("OK")
        else if (path === "/version")
          response.end(JSON.stringify({ Version: "29", ApiVersion: "1.51" }))
        else if (!name || image === "unreadable") {
          response.statusCode = 500
          response.end(JSON.stringify({ message: "stand-in failure" }))
        } else if (!image) {
          response.statusCode = 404
          response.end(JSON.stringify({ message: `No such image: ${name}` }))
        } else {
          const { digests, labels } = image
          response.end(
            JSON.stringify({ Id: digest("f"), RepoDigests: digests, Config: { Labels: labels } })
          )
        }
      }).listen(socket, done)
    })
  const close = () =>
    new Promise<void>((done) => {
      server?.closeAllConnections()
      server?.close(() => done())
    })

  const environment = {
    PATH: process.env.PATH,
    HOME: root,
    DOCKER_CONFIG: join(root, "config"),
    ...FIXTURE_ENV,
  }
  const compose = ["docker", "--context", "stand-in", "compose", "--project-name", "portfolio"]
  const check = (
    env: Record<string, string> = {},
    args: readonly string[] = [...compose, "-f", file, "--", ...PRODUCT_SERVICES]
  ) => runProcess("sh", [SCRIPT, "check", ...args], { ...environment, ...env })

  // The eight services use five images; every one is a release here.
  const clean = () =>
    new Map<string, Image | "unreadable">(
      PRODUCT_SERVICES.map((name) => {
        const reference = productionCompose().services[name]?.image ?? ""
        const repository = reference.replace(/(?::[^/@]*)?@.*$/, "")
        const digests = [`${repository}@${reference.split("@")[1]}`]
        return [reference, { digests, labels: { [TITLE]: "portfolio" } }]
      })
    )

  before(async () => {
    mkdirSync(environment.DOCKER_CONFIG)
    copyFileSync(PRODUCTION_COMPOSE, file)
    // Compose finds its plugin in the usual places, or beside the one of the user.
    const plugins = join(
      process.env.DOCKER_CONFIG ?? join(process.env.HOME ?? "", ".docker"),
      "cli-plugins"
    )
    writeFileSync(
      join(environment.DOCKER_CONFIG, "config.json"),
      JSON.stringify({ cliPluginsExtraDirs: [plugins] })
    )
    execFileSync("docker", ["context", "create", "stand-in", "--docker", `host=unix://${socket}`], {
      env: environment,
      stdio: "pipe",
    })
    await listen()
  })
  beforeEach(() => {
    images = clean()
    requests = []
  })
  after(async () => {
    await close()
    rmSync(root, { recursive: true, force: true })
  })

  it("accepts the releases of the eight services and asks only for their images", async () => {
    const { status, stderr } = await check()
    assert.equal(status, 0, stderr)
    const asked = requests.flatMap((entry) => /^GET \/images\/(.+)\/json/.exec(entry)?.[1] ?? [])
    assert.deepEqual([...new Set(asked)].sort(), [...clean().keys()].sort())
    assert.equal(asked.length, 5, "one question for each image, and none for SigNoz or the jobs")
    assert.deepEqual(
      requests.filter((entry) => !/^(?:HEAD|GET) \/(?:_ping|version|images\/.+\/json)/.test(entry)),
      [],
      "it only reads"
    )
  })

  it("applies the rule of the operator CLI to every image", async () => {
    const other = `ghcr.io/alfredo-petri/portfolio-web@${digest("9")}`
    const named = `ghcr.io/alfredo-petri/${TEST_CONTENT_IMAGE}@${digest("3")}`
    const cases: [string, string, Image][] = [
      ["a release", WEB, { digests: [WEB], labels: {} }],
      ["no labels", WEB, { digests: [WEB], labels: null }],
      [
        "another name of the same digest",
        WEB,
        { digests: [other, `x/y@${digest("3")}`], labels: {} },
      ],
      ["a similar label", WEB, { digests: [WEB], labels: { [`${CONTENT_LABEL}x`]: "test" } }],
      [
        "the label as a value",
        WEB,
        { digests: [WEB], labels: { note: `"${CONTENT_LABEL}":"test"` } },
      ],
      [
        "a forged line",
        WEB,
        { digests: [WEB], labels: { note: `a\nlabel:"${CONTENT_LABEL}":""` } },
      ],
      ["a similar title", WEB, { digests: [WEB], labels: { [TITLE]: `${TEST_CONTENT_IMAGE}s` } }],
      ["the label", WEB, { digests: [WEB], labels: { [CONTENT_LABEL]: "test" } }],
      ["an empty label", WEB, { digests: [WEB], labels: { [CONTENT_LABEL]: "" } }],
      ["another value", WEB, { digests: [WEB], labels: { [CONTENT_LABEL]: "site" } }],
      ["the title", WEB, { digests: [WEB], labels: { [TITLE]: TEST_CONTENT_IMAGE } }],
      ["another digest", WEB, { digests: [other], labels: {} }],
      ["no digest", WEB, { digests: [], labels: {} }],
      ["null digests", WEB, { digests: null, labels: {} }],
      ["the name", named, { digests: [named], labels: {} }],
      ["the name and a tag", named.replace("@", ":1@"), { digests: [named], labels: {} }],
      ["the name as a folder", named.replace("@", "/web@"), { digests: [named], labels: {} }],
      ["a similar name", named.replace("@", "s@"), { digests: [named], labels: {} }],
      ["a tag only", "ghcr.io/alfredo-petri/portfolio-web:1", { digests: [WEB], labels: {} }],
      ["a short digest", WEB.slice(0, -1), { digests: [WEB], labels: {} }],
    ]
    let refused = 0
    for (const [name, reference, image] of cases) {
      images.delete(WEB)
      images.set(reference, image)
      const { status, stderr } = await check({ PORTFOLIO_WEB_IMAGE: reference })
      const problem = releaseImageProblem(reference, {
        digests: image.digests ?? [],
        labels: image.labels ?? {},
      })
      assert.equal(status, problem ? 1 : 0, `${name}: ${stderr}`)
      if (problem) {
        refused += 1
        assert.equal(stderr, `release images: ${reference} ${problem}\n`, name)
      }
      images.delete(reference)
    }
    assert.equal(refused, 12)
  })

  it("checks the image of each service, also the one of the database", async () => {
    for (const reference of clean().keys()) {
      images = clean()
      images.set(reference, { digests: [reference], labels: { [CONTENT_LABEL]: "" } })
      const { status, stderr } = await check()
      assert.equal(status, 1, reference)
      assert.ok(stderr.startsWith(`release images: ${reference} `), stderr)
    }
  })

  it("refuses an absent or unreadable image, and never downloads it", async () => {
    images.delete(WEB)
    const absent = await check()
    assert.equal(absent.status, 1)
    assert.match(absent.stderr, new RegExp(`${WEB} is not on this machine`))
    images.set(WEB, "unreadable")
    const unreadable = await check()
    assert.equal(unreadable.status, 1)
    assert.match(unreadable.stderr, /could not be read/)
    assert.deepEqual(
      requests.filter((entry) => !/^(?:HEAD|GET) /.test(entry)),
      []
    )
    await close()
    try {
      const silent = await check()
      assert.equal(silent.status, 1)
      assert.match(silent.stderr, /could not be read/)
    } finally {
      await listen()
    }
  })

  // Another program of the machine in the place of a tool, before the real ones in the PATH.
  const withTools = (name: string, tools: Record<string, string>) => {
    const directory = join(root, name)
    mkdirSync(directory)
    for (const [tool, body] of Object.entries(tools)) {
      writeFileSync(join(directory, tool), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    }
    return { PATH: `${directory}:${process.env.PATH ?? ""}` }
  }
  const TOOLS = ["sort", "grep", "sed", "tr", "awk", "cut", "head", "uniq", "wc", "cat"]

  it("never approves because a tool of the machine failed or gave only a part", async () => {
    for (const [name, body] of [
      ["silent", "exit 2"],
      ["partial", "head -c 20 2>/dev/null; exit 2"],
      ["empty", "exit 0"],
      ["agreeing", "exit 1"],
    ] as const) {
      const env = withTools(name, Object.fromEntries(TOOLS.map((tool) => [tool, body])))
      for (const reference of clean().keys()) {
        images = clean()
        images.set(reference, { digests: [reference], labels: { [CONTENT_LABEL]: "" } })
        const { status, stderr } = await check(env)
        assert.equal(status, 1, `${name}: ${reference}`)
        assert.match(stderr, /has test content/, `${name}: ${reference}`)
      }
      // The check does not depend on them, so the releases still pass, after every question.
      images = clean()
      requests = []
      const { status, stderr } = await check(env)
      assert.equal(status, 0, `${name}: ${stderr}`)
      assert.equal(requests.filter((entry) => /\/images\/.+\/json/.test(entry)).length, 5, name)
    }
  })

  it("refuses an answer of Docker that failed or ended before its end", async () => {
    const real = (process.env.PATH ?? "")
      .split(":")
      .map((path) => join(path, "docker"))
      .find((path) => existsSync(path))
    const reference = `ghcr.io/alfredo-petri/portfolio-web@${digest("3")}`
    const cases = {
      // Fewer images than services, with and without an error.
      "one-image": [`*" config "*) echo ${reference};;`, /did not name an image for each service/],
      "one-image-failed": [`*" config "*) echo ${reference}; exit 1;;`, /did not render/],
      // The digest arrives, and the labels do not.
      "no-labels": [`*" inspect "*) echo 'digest:"${reference}"';;`, /could not be read/],
      "no-labels-failed": [
        `*" inspect "*) echo 'digest:"${reference}"'; exit 1;;`,
        /could not be read/,
      ],
      nothing: [`*" inspect "*) ;;`, /could not be read/],
    } as const
    for (const [name, [body, problem]] of Object.entries(cases)) {
      const env = withTools(name, {
        docker: `case " $* " in ${body} *) exec ${real} "$@";; esac`,
      })
      const { status, stderr } = await check(env)
      assert.equal(status, 1, name)
      assert.match(stderr, problem, name)
    }
  })

  it("refuses when Compose does not render, or the command is not the one of the unit", async () => {
    const unset = await check({ SIGNOZ_UI_IMAGE: "" })
    assert.equal(unset.status, 1)
    assert.match(unset.stderr, /release images: the Compose file did not render/)
    for (const args of [
      [],
      [...compose, "-f", file],
      [...compose, "-f", file, "--"],
      ["docker", "compose", "-f", file, "--", "web-a"],
      ["--", "web-a"],
    ]) {
      const { status, stderr } = await check({}, args)
      assert.equal(status, 1, args.join(" "))
      assert.match(stderr, /release images: usage/, args.join(" "))
    }
    assert.deepEqual(
      requests.filter((entry) => entry.includes("/images/")),
      []
    )
  })
})

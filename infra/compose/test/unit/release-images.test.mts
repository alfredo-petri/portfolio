// The check of portfolio.service on the images that it is about to start (CA-40), with the real Docker
// client and Compose. The daemon is a stand-in on a socket of the test, which only answers what the
// images are and records every request: nothing may be downloaded, created or stopped.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
import {
  FIXTURE_ENV,
  PRODUCTION_COMPOSE,
  productionCompose,
  type RenderedCompose,
  writeClientConfig,
} from "../helpers/compose.mts"

const SCRIPT = resolve(import.meta.dirname, "../../release-images.sh")
const HELPER = resolve(import.meta.dirname, "../../frozen-config.py")
const TITLE = "org.opencontainers.image.title"
const digest = (fill: string) => `sha256:${fill.repeat(64)}`
const WEB = `ghcr.io/alfredo-petri/portfolio-web@${digest("3")}`

type Image = { digests: string[] | null; labels: Record<string, string> | null }

describe("images that portfolio.service starts (CA-40)", { timeout: 120_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-images-"))
  const file = join(root, "compose.yml")
  // In the place of /etc/portfolio, which no test may read.
  const etc = join(root, "env")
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

  // The project does not change between the tests, so it is rendered once.
  const { services } = productionCompose()
  // The eight services use five images; every one is a release here.
  const clean = () =>
    new Map<string, Image | "unreadable">(
      PRODUCT_SERVICES.map((name) => {
        const reference = services[name]?.image ?? ""
        const repository = reference.replace(/(?::[^/@]*)?@.*$/, "")
        const digests = [`${repository}@${reference.split("@")[1]}`]
        return [reference, { digests, labels: { [TITLE]: "portfolio" } }]
      })
    )

  before(async () => {
    writeClientConfig(environment.DOCKER_CONFIG)
    mkdirSync(etc)
    writeFileSync(file, readFileSync(PRODUCTION_COMPOSE, "utf8").replaceAll("/etc/portfolio", etc))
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

  // What these clients do with the configuration is proved only for these versions (Spec 004, T45). The
  // log of the CI keeps them.
  it("tells the versions of Docker, Compose and Python that it proves", async (t) => {
    for (const [command, args] of [
      ["docker", ["--version"]],
      ["docker", ["compose", "version", "--short"]],
      ["/usr/bin/python3", ["--version"]],
    ] as const) {
      const { status, stdout, stderr } = await runProcess(command, args, environment)
      assert.deepEqual([status, stderr], [0, ""], command)
      assert.match(stdout, /^[^\n]*\d+\.\d+[^\n]*\n$/, command)
      t.diagnostic(`${[command, ...args].join(" ")}: ${stdout.trim()}`)
    }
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
        // The service, and never the reference, which is whatever the file has in its place.
        assert.equal(stderr, `release images: the image of web-a ${problem}\n`, name)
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
      const service = PRODUCT_SERVICES.find((name) => services[name]?.image === reference)
      assert.ok(
        stderr.startsWith(`release images: the image of ${service} has test content`),
        stderr
      )
    }
  })

  it("refuses an absent or unreadable image, and never downloads it", async () => {
    images.delete(WEB)
    const absent = await check()
    assert.equal(absent.status, 1)
    assert.match(absent.stderr, /the image of web-a is not on this machine/)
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
      "one-image": [
        `*" --images "*) cat >/dev/null; echo ${reference};;`,
        /did not name an image for each service/,
      ],
      "one-image-failed": [
        `*" --images "*) cat >/dev/null; echo ${reference}; exit 1;;`,
        /did not render/,
      ],
      "no-project": [`*" config "*) echo ${reference};;`, /rendered without every service/],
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

  // What the real Compose does with each form decides, so these are the proof of frozen-config.py.
  describe("a $ in an environment file (Spec 004, 8.5)", () => {
    const SECRET = "SENTINEL"
    const portfolio = join(etc, "portfolio.env")
    const place = (files: Record<string, string>): void => {
      rmSync(etc, { recursive: true, force: true })
      mkdirSync(etc)
      for (const [name, text] of Object.entries({ "portfolio.env": "", ...files })) {
        writeFileSync(join(etc, name), text)
      }
    }
    const command = [...compose, "--env-file", portfolio, "-f", file]
    // Compose doubles each $ in what it prints.
    const literal = (json: string) => JSON.parse(json.replaceAll("$$", "$")) as RenderedCompose
    const alone = async (own = command) => {
      const args = [...own.slice(1), "--profile", "*", "config", "--format", "json"]
      const { status, stdout, stderr } = await runProcess("docker", args, environment)
      assert.deepEqual([status, stderr], [0, ""])
      return literal(stdout)
    }
    // The project that release-images.sh gets, as Compose reads it again.
    const guarded = async (own = command) => {
      const args = ["-I", "-B", HELPER, ...own]
      const read = await runProcess("/usr/bin/python3", args, environment)
      if (read.status !== 0) return { ...read, project: undefined }
      const text = join(root, "project.yml")
      writeFileSync(text, read.stdout)
      const again = ["--env-file", "/dev/null", "-f", text, "--profile", "*", "config"]
      const { stdout } = await runProcess(
        "docker",
        [...compose.slice(1), ...again, "--format", "json"],
        environment
      )
      return { ...read, project: literal(stdout) }
    }
    const valueOf = (project?: RenderedCompose) => project?.services["api-a"]?.environment?.X

    for (const [name, text, value] of [
      ["single quotes", "X='a $OTHER ${OTHER} b'", "a $OTHER ${OTHER} b"],
      ["a comment", "# $OTHER\nX=a", "a"],
      ["a comment after the value", "X=a # $OTHER", "a"],
      ["a # and spaces in quotes", 'X="a # b" # $OTHER', "a # b"],
      ["several lines", "X='one\ntwo $OTHER'", "one\ntwo $OTHER"],
      ["an escape", String.raw`X="a\tb"`, "a\tb"],
      // Compose writes a long text in several lines of YAML, and the markers make any text longer.
      ["a space after the only $", "X='$OTHER b'", "$OTHER b"],
      ["two $ and quotes", `X='a $OTHER \${OTHER} "b" # c'`, 'a $OTHER ${OTHER} "b" # c'],
      ["a long text", `X='${"word $OTHER ".repeat(30)}'`, "word $OTHER ".repeat(30)],
      [
        "long lines",
        `X='${"a $OTHER b ".repeat(20)}\n\n  c $OTHER d'`,
        `${"a $OTHER b ".repeat(20)}\n\n  c $OTHER d`,
      ],
    ] as const) {
      it(`keeps ${name}, with the variable defined`, async () => {
        place({ "api.env": `OTHER=defined\n${text}\n` })
        assert.equal(valueOf(await alone()), value)
        const { status, stderr, project } = await guarded()
        assert.deepEqual([status, stderr], [0, ""])
        assert.equal(valueOf(project), value)
      })
    }

    const refusedAt = async (name: string, line: number) => {
      const { status, stdout, stderr } = await check({}, [...command, "--", ...PRODUCT_SERVICES])
      const says = `${name}, line ${line}: Compose would replace the $ there, so use single quotes`
      assert.deepEqual([status, stdout, stderr], [1, "", `release images: ${says}\n`])
      assert.deepEqual(
        requests.filter((entry) => entry.includes("/images/")),
        []
      )
    }
    for (const [name, text] of [
      ["no quotes", "X=a$OTHER"],
      ["double quotes", 'X="a $OTHER"'],
      ["braces", "X=${OTHER}"],
      ["a default", "X=${OTHER:-other}"],
      ["a pair before it", "X=a$$$OTHER"],
    ] as const) {
      it(`refuses ${name}, which Compose replaces without a word`, async () => {
        place({ "api.env": `OTHER=${SECRET}\n${text}\n` })
        assert.match(String(valueOf(await alone())), /SENTINEL/)
        await refusedAt("api.env", 2)
      })
    }
    it("refuses it in a value that the Compose file hides", async () => {
      place({ "api.env": `OTHER=${SECRET}\nNODE_ENV=$OTHER\n` })
      assert.equal((await alone()).services["api-a"]?.environment?.NODE_ENV, "production")
      await refusedAt("api.env", 2)
    })
    it("refuses it in the file of a job, which the unit does not start", async () => {
      place({ "heartbeat.env": `OTHER=${SECRET}\nX=$OTHER\n` })
      assert.equal((await alone()).services.heartbeat?.environment?.X, SECRET)
      await refusedAt("heartbeat.env", 2)
    })
    it("applies the same to the file of --env-file", async () => {
      const user = (value: string) => `OTHER=${SECRET}\nPORTFOLIO_POSTGRES_ADMIN_USER=${value}\n`
      place({ "portfolio.env": user("a$OTHER") })
      assert.match(JSON.stringify((await alone()).services.postgres), /aSENTINEL/)
      await refusedAt("portfolio.env", 2)
      place({ "portfolio.env": user("'a$OTHER'") })
      const { status, stderr, project } = await guarded()
      assert.deepEqual([status, stderr], [0, ""])
      assert.match(JSON.stringify(project?.services.postgres), /a\$OTHER/)
    })

    it("keeps the order of two files of --env-file, and looks at both", async () => {
      const signoz = join(etc, "signoz.env")
      const two = [...compose, "--env-file", portfolio, "--env-file", signoz, "-f", file]
      const user = (value: string) => `PORTFOLIO_POSTGRES_ADMIN_USER=${value}\n`
      const userOf = (project?: RenderedCompose) =>
        project?.services.postgres?.environment?.POSTGRES_USER
      place({ "portfolio.env": user("first"), "signoz.env": user("'second $OTHER'") })
      assert.equal(userOf(await alone(two)), "second $OTHER")
      const { status, stderr, project } = await guarded(two)
      assert.deepEqual([status, stderr], [0, ""])
      assert.equal(userOf(project), "second $OTHER")
      place({ "portfolio.env": `OTHER=${SECRET}\n`, "signoz.env": user("$OTHER") })
      assert.equal(userOf(await alone(two)), SECRET)
      const refused = await guarded(two)
      assert.deepEqual([refused.status, refused.stdout], [1, ""])
      assert.match(refused.stderr, /^frozen-config: signoz\.env, line 1: [^\n]+\n$/)
    })

    // Compose reads these files, so the guard cannot look only for the usual form.
    const usual = `    env_file:\n      - path: ${etc}/api.env\n        required: false\n`
    const hidden = `      - path: ${etc}/hidden.env\n        required: false\n`
    for (const [name, service, change] of [
      [
        "an escaped env_file",
        "api-a",
        (text: string) => text.replace(usual, `    "env\\u005ffile":\n${hidden}`),
      ],
      [
        "a second file after a comment and an empty line",
        "api-a",
        (text: string) => text.replace(usual, `${usual}        # note\n\n${hidden}`),
      ],
      [
        "an include in quotes",
        "other",
        (text: string) => `"include":\n  - ${join(etc, "other.yml")}\n${text}`,
      ],
    ] as const) {
      it(`refuses ${name}, which Compose reads`, async () => {
        const other = `services:\n  other:\n    image: x\n    environment:\n      X: ${SECRET}\n`
        place({ "api.env": "X=usual\n", "hidden.env": `X=${SECRET}\n`, "other.yml": other })
        const changed = join(root, "changed.yml")
        writeFileSync(changed, change(readFileSync(file, "utf8")))
        const own = command.with(-1, changed)
        assert.equal((await alone(own)).services[service]?.environment?.X, SECRET)
        const { status, stdout, stderr } = await guarded(own)
        const says = "the Compose file reads files in a way that is not known"
        assert.deepEqual([status, stdout, stderr], [1, "", `frozen-config: ${says}\n`])
      })
    }

    // Compose may refuse these or keep them. Whatever it does, nothing else gets to the project.
    for (const [text, value] of [
      ["X=a$", "a$"],
      ["X='a$'", "a$"],
      ["X=R$ 5,00", "R$ 5,00"],
      ["X=a$5", "a$5"],
      ["X=a$$OTHER", "a$OTHER"],
      [String.raw`X="a\$OTHER"`, "a$OTHER"],
    ] as const) {
      it(`takes ${text} as it is, or refuses it`, async (t) => {
        place({ "api.env": `OTHER=${SECRET}\n${text}\n` })
        const { status, stderr, project } = await guarded()
        t.diagnostic(status === 0 ? "taken" : "refused")
        assert.doesNotMatch(stderr, /SENTINEL/)
        if (status === 0) assert.equal(valueOf(project), value)
        else assert.equal(project, undefined)
      })
    }
  })

  // The project has secrets, so an assertion that fails says only what is wrong, and never the text.
  describe("the project that the restoration asks for (Spec 004, 8.5)", () => {
    const SECRET = "SENTINEL"
    const VOLUME = "portfolio-restored"
    const LINE = `PORTFOLIO_POSTGRES_VOLUME=${VOLUME}\n`
    const portfolio = join(etc, "portfolio.env")
    const own = join(root, "asked.yml")
    const host = `unix://${socket}`
    const hosted = [
      ...["docker", "--host", host, "compose", "--project-name", "portfolio"],
      ...["--env-file", portfolio, "-f", own],
    ]
    const place = (files: Record<string, string>): void => {
      rmSync(etc, { recursive: true, force: true })
      mkdirSync(etc)
      for (const [name, text] of Object.entries(files)) writeFileSync(join(etc, name), text)
      writeFileSync(own, readFileSync(file))
    }
    // As the restoration does: the project comes by the descriptor 9 to the memory of a shell, which
    // gives nothing on when the script fails.
    const CONSUMER = `answer=$({ sh "$@" 9>&1 >/dev/null; } && printf .) || exit 1
printf '%s' "$answer"`
    // This one keeps what came by the channel also when the script fails.
    const RAW = `raw=$({ sh "$@" 9>&1 >/dev/null; }; status=$?; printf .; exit $status) && status=0 || status=$?
printf '%s' "$raw"; exit $status`
    const ask = (env: Record<string, string> = {}, consumer = CONSUMER) => {
      const args = [SCRIPT, "project", ...hosted, "--", "erasure-export", "backup", "local-backup"]
      return runProcess("sh", ["-c", consumer, "consumer", ...args], { ...environment, ...env })
    }
    const real = (process.env.PATH ?? "")
      .split(":")
      .map((path) => join(path, "docker"))
      .find((path) => existsSync(path))
    // The real client, which also writes down its arguments and the images that it names. `render` runs
    // in the place of each reading of the project.
    const recorded = (name: string, render: string) => {
      const [log, listed] = [join(root, `${name}.log`), join(root, `${name}.images`)]
      const docker = `printf '%s\\n' "$*" >> ${log}
case " $* " in
  *" config --images "*) ${real} "$@" > ${listed}; status=$?; cat ${listed}; exit $status ;;
  *" config "*) ${render} ;;
  *) echo unexpected >> ${log}; exit 97 ;;
esac`
      const lines = (path: string) => readFileSync(path, "utf8").split("\n").slice(0, -1)
      return {
        env: withTools(name, { docker }),
        calls: () => lines(log),
        listed: () => lines(listed),
      }
    }
    const MOUNTS = " --env-file /dev/null -f - --profile * config --format json"
    const AGAIN = " --env-file /dev/null -f - --profile * config --images"

    it("gives the volume and the exact project of the captured files, after Compose reads it again", async () => {
      const value = `${SECRET} $OTHER "b"`
      place({ "portfolio.env": LINE, "api.env": `X='${value}'\n` })
      const alone = await runProcess(
        "/usr/bin/python3",
        ["-I", "-B", HELPER, ...hosted],
        environment
      )
      assert.ok(alone.status === 0 && alone.stderr === "", "the capture takes these files")
      const doubled = value.split("$").join("$$")
      assert.ok(alone.stdout.includes(doubled), "the value is in the project, as Compose writes it")

      // Every file changes at the first call of the client, so after the capture.
      const late = { [portfolio]: `${LINE.trim()}-late\n`, [join(etc, "api.env")]: "X=late\n" }
      const changes = Object.entries({ ...late, [own]: "services: {}\n" })
      const client = recorded(
        "asked-late",
        `${changes.map(([path, text]) => `printf '%s' '${text}' > ${path}`).join("; ")}; exec ${real} "$@"`
      )
      const { status, stdout, stderr } = await ask(client.env)
      assert.ok(
        changes.every(([path, text]) => readFileSync(path, "utf8") === text),
        "the files changed"
      )
      assert.ok(status === 0 && stderr === "", "it ends well and says nothing")
      assert.ok(stdout === `${VOLUME}\n${alone.stdout}.`, "the volume and the same text, whole")

      // The project, the three readings that prove the $, and the two of the frozen text.
      const calls = client.calls()
      assert.equal(calls.length, 6)
      assert.ok(calls.at(-2)?.endsWith(MOUNTS), "the mounts are the ones of the frozen text")
      assert.ok(calls.at(-1)?.endsWith(AGAIN), "the last question is about the frozen text")
      assert.ok(
        calls.every((call) => call.startsWith(`--host ${host} compose `)),
        "every call has the address"
      )
      assert.ok(
        !calls.some((call) => call.includes(etc) || call.includes(own)),
        "no path of a file"
      )
      // One line for each service of every profile, also when some share an image.
      const expected = Object.values(services).map(({ image }) => image ?? "")
      assert.ok(new Set(expected).size < expected.length, "some services share an image")
      const listed = client.listed()
      assert.equal(listed.length, expected.length)
      assert.ok(listed.sort().join() === expected.sort().join(), "the image of each service")
      assert.deepEqual(
        requests.filter((entry) => !/^(?:HEAD|GET) \/(?:_ping|version)$/.test(entry)),
        [],
        "nothing is asked of the daemon"
      )
    })

    it("gives nothing of a text that Compose cannot read again, with every service and the volume", async () => {
      place({ "portfolio.env": LINE, "api.env": `X=${SECRET}\n` })
      const cut = join(root, "cut.yml")
      const cuts = `text=$(${real} "$@") || exit
    printf '%s' "\${text%signoz-clickhouse-data:*}signoz-cl" > ${cut}; cat ${cut}; exit 0`
      const client = recorded("asked-cut", cuts)
      const { status, stdout, stderr } = await ask(client.env)
      const text = readFileSync(cut, "utf8")
      assert.ok(text.endsWith("\n  signoz-cl"), "the cut is inside the key of a volume")
      assert.ok(
        Object.keys(services).every((name) => text.includes(`\n  ${name}:\n`)),
        "every service is there"
      )
      const named = new RegExp(`\n {2}postgres-data:\n(?: {4}.*\n)*? {4}name: ${VOLUME}\n`)
      assert.ok(named.test(text), "and so is the volume of the database")

      assert.ok(stdout === "", "nothing gets to the restoration")
      assert.equal(status, 1)
      assert.ok(
        /^release images: the Compose file did not render: [^\n]+\n$/.test(stderr),
        "one line of the script"
      )
      assert.ok(!stderr.includes(SECRET) && !stderr.includes("signoz-cl"), "nothing of the text")
      const raw = await ask(recorded("asked-cut-raw", cuts).env, RAW)
      assert.equal(raw.status, 1)
      assert.ok(raw.stdout === ".", "the channel itself stays empty")
      const calls = client.calls()
      assert.equal(calls.length, 2)
      assert.ok(calls.at(-1)?.endsWith(MOUNTS), "the frozen text is what was refused")
      assert.ok(
        !calls.some((call) => call.includes(etc) || call.includes(own)),
        "no path of a file"
      )
    })

    it("gives nothing when a variable of the shell changes the volume and not the file", async () => {
      place({ "portfolio.env": LINE })
      const { status, stdout, stderr } = await ask({ PORTFOLIO_POSTGRES_VOLUME: "portfolio-other" })
      assert.ok(stdout === "", "nothing gets to the restoration")
      assert.equal(status, 1)
      const says = "the volume of the project is not the one that portfolio.env names"
      assert.ok(stderr === `release images: ${says}\n`, "only the line about the volume")
    })

    // How the real Compose writes each mount decides. portfolio.env and the project name the right volume in
    // all of these. Where the database does not use it, another place of the same service keeps it in the
    // project, because Compose may leave out a volume that nobody uses.
    const MOUNT = "      - postgres-data:/var/lib/postgresql\n"
    const CHECKED = "      - postgres-data:/checked\n"
    const ELSEWHERE = "      - other-data:/var/lib/postgresql"
    const WRONG = "the database of the project does not mount its own volume, whole and alone"
    const mounting = (mounts: string, more = ""): void => {
      place({ "portfolio.env": LINE })
      const text = readFileSync(own, "utf8")
      const changed = text
        .replace(MOUNT, mounts)
        .replace("\n  postgres:\n", `\n  postgres:\n${more}`)
        .replace("\nvolumes:\n", `\nvolumes:\n  other-data:\n    name: portfolio-${SECRET}\n`)
      assert.ok(text.split(MOUNT).length === 2, "the versioned file has this mount once")
      assert.ok(changed.includes(`${mounts}      - type: bind\n`), "these are the mounts")
      assert.ok(changed.includes(`name: portfolio-${SECRET}\n`), "there is another volume")
      writeFileSync(own, changed)
    }
    // The start has the same Compose file, and the daemon is asked for nothing of an image.
    const checked = () =>
      check({}, [...compose, "--env-file", portfolio, "-f", own, "--", ...PRODUCT_SERVICES])
    const noImages = (): void => {
      const asked = requests.filter((entry) => entry.includes("/images/"))
      assert.deepEqual(asked, [], "no image is looked at")
    }

    it("takes the mount of the versioned file, beside the one of the telemetry at the same place", async () => {
      mounting(MOUNT)
      assert.ok(readFileSync(own, "utf8").includes("- signoz-metadata-data:/var/lib/postgresql\n"))
      const { status, stdout, stderr } = await ask()
      assert.ok(status === 0 && stderr === "", "it ends well and says nothing")
      assert.ok(stdout.startsWith(`${VOLUME}\n`), "the project gets to the restoration")
      const start = await checked()
      assert.ok(start.status === 0 && start.stderr === "", "and so does the start")
    })

    const REFUSED: readonly (readonly [string, string, string?])[] = [
      ["another volume in its place", `${CHECKED}${ELSEWHERE}\n`],
      [
        "the volume of the telemetry in its place",
        `${CHECKED}      - signoz-metadata-data:/var/lib/postgresql\n`,
      ],
      ["a folder of the host in its place", `${CHECKED}      - /srv/x:/var/lib/postgresql\n`],
      ["a volume without a name in its place", `${CHECKED}      - /var/lib/postgresql\n`],
      ["no volume in its place", CHECKED],
      ["another volume below it", `${MOUNT}${ELSEWHERE}/18\n`],
      ["another volume above it", `${MOUNT}      - other-data:/var/lib\n`],
      ["its own volume only to read", MOUNT.replace("\n", ":ro\n")],
      ["its own volume without a copy", MOUNT.replace("\n", ":nocopy\n")],
      ["a folder in memory below it", MOUNT, "    tmpfs: /var/lib/postgresql/18\n"],
    ]
    for (const [name, mounts, more] of REFUSED) {
      it(`refuses a database with ${name}, in the start and in the restoration`, async () => {
        mounting(mounts, more)
        const line = `release images: ${WRONG}\n`
        const raw = await ask({}, RAW)
        assert.ok(raw.status === 1 && raw.stdout === ".", "the channel itself stays empty")
        assert.ok(raw.stderr === line, "only the line about the mount")
        const start = await checked()
        assert.ok(start.status === 1 && start.stdout === "", "nothing starts")
        assert.ok(start.stderr === line, "the same line")
        noImages()
      })
    }

    const SERVICES = "the project does not have exactly the services of the versioned file"
    it("refuses a service that only the installed file has, in the start and in the restoration", async () => {
      mounting(MOUNT)
      const text = readFileSync(own, "utf8")
      const more = "\nservices:\n  other:\n    image: none.invalid/none\n"
      const changed = text.replace("\nservices:\n", more)
      assert.ok(changed !== text, "there is one service more")
      writeFileSync(own, changed)
      const raw = await ask({}, RAW)
      assert.ok(raw.status === 1 && raw.stdout === ".", "the channel itself stays empty")
      assert.ok(raw.stderr === `release images: ${SERVICES}\n`, "only the line about the services")
      const start = await checked()
      assert.ok(start.status === 1 && start.stderr === raw.stderr, "and the start too")
      noImages()
    })

    // The JSON of the real Compose, with its services changed on the way. It is valid, and its mounts are right.
    for (const [name, change] of Object.entries({
      "only the database": "project.services = { postgres: project.services.postgres }",
      "a job less": "delete project.services.heartbeat",
      "a service more": "project.services.other = {}",
    })) {
      it(`gives nothing when the real answer has ${name}`, async () => {
        place({ "portfolio.env": LINE })
        const id = name.replaceAll(" ", "-")
        const filter = join(root, `${id}.mjs`)
        writeFileSync(
          filter,
          `import { readFileSync } from "node:fs"
const project = JSON.parse(readFileSync(0, "utf8"))
${change}
process.stdout.write(JSON.stringify(project))
`
        )
        const client = recorded(
          id,
          `case " $* " in
    *" --format json "*) ${real} "$@" | ${process.execPath} ${filter} ;;
    *) exec ${real} "$@" ;;
  esac`
        )
        const raw = await ask(client.env, RAW)
        assert.ok(raw.status === 1 && raw.stdout === ".", "the channel itself stays empty")
        assert.ok(raw.stderr === `release images: ${SERVICES}\n`, "only the line about them")
        assert.ok(client.calls().at(-1)?.endsWith(MOUNTS), "nothing is asked after it")
      })
    }

    // Compose may keep the volume that nobody uses or leave it out, and both are refused.
    it("refuses a database whose own volume is only declared", async () => {
      mounting(`${ELSEWHERE}\n`)
      const raw = await ask({}, RAW)
      assert.ok(raw.status === 1 && raw.stdout === ".", "the channel itself stays empty")
      const lines = [WRONG, "the Compose file rendered without the volume of the database"]
      const isKnown = (text: string) => lines.some((says) => text === `release images: ${says}\n`)
      assert.ok(isKnown(raw.stderr), "one of the two lines")
      const start = await checked()
      assert.ok(start.status === 1 && isKnown(start.stderr), "and the start too")
      noImages()
    })

    for (const name of ["portfolio.env", "api.env"]) {
      it(`tells the line of ${name} that Compose does not take, and not what is in it`, async () => {
        place({ "portfolio.env": "", [name]: `ONE=1\n!TOKEN=${SECRET}\n` })
        const { status, stdout, stderr } = await ask()
        assert.ok(stdout === "", "nothing gets to the restoration")
        assert.equal(status, 1)
        assert.ok(!stderr.includes(SECRET), "nothing of the line")
        const told = `a line of an environment file is not valid: ${name}, line \\d+\n$`
        assert.ok(new RegExp(told).test(stderr), "the file and the number of the line")
      })
    }
  })
})

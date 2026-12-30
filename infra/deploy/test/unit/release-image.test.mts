// Which image may receive traffic (CA-40), asked to the whole CLI in a process of its own. Docker is a
// program that answers from the images and containers of the case, and Nginx one that always fails: no
// daemon and no Nginx of the machine is ever called.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { productionCompose } from "../../../compose/test/helpers/compose.mts"
import { recordInitialState } from "../../bootstrap.mts"
import type { ComposeModel } from "../../compose-spec.mts"
import {
  OrchestratorError,
  SERVICES,
  StateStore,
  renderUpstreams,
  type Service,
} from "../../state.mts"

process.umask(0o022)

const sha = (fill: string) => `sha256:${fill.repeat(64)}`
const REPOSITORY = "ghcr.io/alfredo-petri/portfolio-"
const TEST_CONTENT = { "io.portfolio.content": "test" }
const RELEASE = {
  "org.opencontainers.image.version": "1.0.0",
  "org.opencontainers.image.revision": "c".repeat(40),
}
// The digests of the case: the release in service, the one before it and the one that is requested.
const [ACTIVE, PREVIOUS, REQUESTED] = [sha("a"), sha("b"), sha("d")]

type Image = {
  readonly Id: string
  readonly RepoDigests: readonly string[]
  readonly Config: { readonly Labels: Readonly<Record<string, string>> | null }
}
type Container = {
  readonly Id: string
  readonly Image: string
  readonly State: { readonly Status: string }
  readonly Config: { readonly Image: string; readonly Labels: Readonly<Record<string, string>> }
}
type World = {
  readonly compose: ComposeModel
  // By every name that Docker takes: a pinned reference or an ID.
  readonly images: Record<string, Image>
  readonly containers: Record<string, Container>
}

const imageOf = (service: Service) => `${REPOSITORY}${service === "rum" ? "rum-gateway" : service}`

const addImage = (
  world: World,
  service: Service,
  digest: string,
  labels: Readonly<Record<string, string>> = {}
): Image => {
  const reference = `${imageOf(service)}@${digest}`
  const Id = `sha256:${digest.slice(7, 39)}${service.padEnd(32, "0").replace(/[^0-9a-f]/g, "1")}`
  const image = { Id, RepoDigests: [reference], Config: { Labels: { ...RELEASE, ...labels } } }
  world.images[reference] = image
  world.images[Id] = image
  return image
}

const addContainer = (
  world: World,
  name: string,
  image: Image,
  status = "running",
  labels: Readonly<Record<string, string>> = {}
): void => {
  world.containers[name] = {
    Id: name,
    Image: image.Id,
    State: { Status: status },
    Config: { Image: image.RepoDigests[0] ?? "", Labels: labels },
  }
}

const newWorld = (compose = productionCompose()): World => ({
  compose: compose as unknown as ComposeModel,
  images: {},
  containers: {},
})

// Prints the fields that a format asks for, as Docker does, and logs each call.
const dockerProgram = (world: string, log: string): string => `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs")
const { compose, images, containers } = JSON.parse(readFileSync(${JSON.stringify(world)}, "utf8"))
const args = process.argv.slice(4)
appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n")
const end = (code, out = "", err = "") => {
  process.stdout.write(out)
  process.stderr.write(err)
  process.exit(code)
}
const show = (object) =>
  args[args.indexOf("--format") + 1].replace(
    /\\{\\{(json )?(?:index )?\\.([\\w.]+)(?: "([^"]+)")?\\}\\}/g,
    (_, json, path, key) => {
      const field = path.split(".").reduce((value, name) => value?.[name], object)
      const value = key ? field?.[key] : field
      return json ? JSON.stringify(value ?? null) : String(value ?? "")
    }
  ) + "\\n"
const [command, subcommand] = args
const target = args.at(-1)
if (command === "compose") end(0, JSON.stringify(compose))
if (command === "image" && subcommand === "inspect") {
  if (images[target]) end(0, show(images[target]))
  end(1, "", "Error response from daemon: No such image: " + target + "\\n")
}
if (command === "inspect") {
  if (containers[target]) end(0, show(containers[target]))
  end(1, "", "Error: No such object: " + target + "\\n")
}
if (command === "ps") {
  const service = args.find((entry) => entry.startsWith("label=com.docker.compose.service="))
  const wanted = service?.split("=").at(-1)
  const found = Object.entries(containers).filter(
    ([, { Config }]) => wanted && Config.Labels["com.docker.compose.service"] === wanted
  )
  end(0, found.map(([name, { Id, State }]) => [Id, name, State.Status, "", "", "", "", ""].join("|") + "\\n").join(""))
}
if (command === "create") end(1, "", "Error response from daemon: this Docker creates nothing\\n")
end(0)
`

const programs = (root: string, world: World) => {
  const directory = join(root, "programs")
  mkdirSync(directory)
  const log = join(root, "docker.log")
  writeFileSync(log, "")
  writeFileSync(join(root, "world.json"), JSON.stringify(world))
  const docker = dockerProgram(join(root, "world.json"), log)
  writeFileSync(join(directory, "docker"), docker, { mode: 0o755 })
  writeFileSync(join(directory, "nginx"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  return {
    directory,
    path: `${directory}${delimiter}${process.env.PATH ?? ""}`,
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
  }
}

const temporaryRoot = (t: TestContext): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-release-image-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

// Every service serves ACTIVE from slot a. With `draining`, web moved to slot b and slot a, which runs
// PREVIOUS, still drains; with `down` too, the active container of web has stopped. With `diverging`,
// the include names slot b, as after a promotion that died and whose container is gone.
const installed = async (
  t: TestContext,
  world: World,
  options: {
    draining?: boolean
    down?: boolean
    diverging?: boolean
    // The service whose retired slot still has its stopped container, as when its removal failed.
    leftover?: Service
    // The worker moved to slot b too, and slot a, which runs PREVIOUS, still drains.
    drainingWorker?: boolean
    // What happened to the images and containers after they were recorded.
    change?: (world: World) => void
  } = {}
) => {
  const { draining = false, down = false, diverging = false, drainingWorker = false } = options
  const root = temporaryRoot(t)
  const stateDirectory = join(root, "state")
  mkdirSync(stateDirectory, { mode: 0o700 })
  const store = new StateStore({ directory: stateDirectory })
  for (const service of SERVICES) {
    const status = service === "web" && down ? "exited" : "running"
    addContainer(world, `${service}-active`, addImage(world, service, ACTIVE), status)
    await store.ensureService(service, {
      activeSlot:
        (service === "web" && draining) || (service === "worker" && drainingWorker) ? "b" : "a",
      activeDigest: ACTIVE,
      activeContainerId: `${service}-active`,
      otherDigest: PREVIOUS,
      generation: 2,
    })
  }
  if (options.leftover) {
    const service = options.leftover
    addContainer(world, `${service}-retired`, addImage(world, service, PREVIOUS), "exited", {
      "com.docker.compose.service": service,
    })
    const { b } = (await store.readService(service)).slots
    await store.saveSlot({ ...b, containerId: `${service}-retired` })
  }
  for (const service of [
    ...(draining ? (["web"] as const) : []),
    ...(drainingWorker ? (["worker"] as const) : []),
  ]) {
    const { a } = (await store.readService(service)).slots
    const drainingSince = new Date().toISOString()
    await store.saveSlot({
      ...a,
      state: "draining",
      containerId: `${service}-previous`,
      generation: 1,
      drainingSince,
      firstDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
      secondDeadlineAt: new Date(Date.now() + 120_000).toISOString(),
      ...(service === "web" ? { retiringWorkerPids: [1] } : {}),
    })
  }
  const portfolioDir = join(root, "nginx")
  mkdirSync(portfolioDir)
  const include = join(portfolioDir, "upstreams.conf")
  const [web, api, rum] = [
    await store.readService("web"),
    await store.readService("api"),
    await store.readService("rum"),
  ]
  const upstreams = renderUpstreams({ web, api, rum })
  writeFileSync(include, diverging ? upstreams.replace("web/a.sock", "web/b.sock") : upstreams)
  options.change?.(world)
  const { directory, path, calls } = programs(root, world)
  writeFileSync(join(root, "nginx.conf"), "")
  writeFileSync(join(root, "compose.yml"), "")
  writeFileSync(join(root, "portfolio.env"), "", { mode: 0o600 })
  const config = join(root, "deploy.json")
  writeFileSync(
    config,
    JSON.stringify({
      dockerContext: "none",
      environmentId: "test",
      stateDirectory,
      compose: {
        file: join(root, "compose.yml"),
        projectDirectory: root,
        envFile: join(root, "portfolio.env"),
        signozEnvFile: join(root, "signoz.env"),
      },
      nginx: {
        binary: join(directory, "nginx"),
        portfolioDir,
        configPath: join(root, "nginx.conf"),
        pidFile: join(root, "nginx.pid"),
        stagedDirs: [],
      },
    }),
    { mode: 0o600 }
  )
  const recorded = () =>
    [...SERVICES.map((service) => join(stateDirectory, `${service}-state.json`)), include].map(
      (file) => readFileSync(file, "utf8")
    )
  const slotsOf = async (service: Service) => (await store.readService(service)).slots
  const run = async (args: readonly string[]) => {
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "../../cli.mts"), "--config", config, ...args],
      { env: { ...process.env, PATH: path }, stdio: ["ignore", "pipe", "pipe"] }
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const [status] = (await once(child, "close")) as [number | null]
    assert.ok(stdout, stderr)
    const { error } = JSON.parse(stdout) as {
      error?: { code: string; message: string; details?: { stage?: string } }
    }
    const { code, message = "", details } = error ?? {}
    return { status, code, message, stage: details?.stage }
  }
  return { run, calls, recorded, slotsOf }
}

const CHANGES = /^(create|start|stop|kill|rm|run) /
const FAILED_CREATE = /this Docker creates nothing/
const PROMOTION_BLOCKED = "promotion_blocked_by_draining"

describe("the image that a promotion starts (CA-40)", () => {
  it("is refused by its own label, whatever the Compose file names, and a clean one goes on", async (t) => {
    const promote = async (service: "web" | "worker") => {
      const clean = newWorld()
      addImage(clean, service, REQUESTED)
      const accepted = await installed(t, clean)
      const control = await accepted.run(["promote", service, REQUESTED])
      assert.deepEqual([control.status, control.code], [1, "deployment_failed"], control.message)
      // It passed every check, and only the substitute stops it.
      assert.match(control.message, FAILED_CREATE)

      const marked = newWorld()
      addImage(marked, service, REQUESTED, TEST_CONTENT)
      const refused = await installed(t, marked)
      const before = await refused.slotsOf(service)
      const include = refused.recorded().at(-1)
      const { status, code, message } = await refused.run(["promote", service, REQUESTED])
      assert.deepEqual([status, code], [1, "deployment_failed"], message)
      assert.match(
        message,
        new RegExp(`portfolio-${service}@${REQUESTED} has test content \\(label io\\.portfolio`)
      )
      assert.deepEqual(
        refused.calls().filter((call) => CHANGES.test(call)),
        []
      )
      const after = await refused.slotsOf(service)
      assert.deepEqual(after.a, before.a, "the active slot keeps its container and digest")
      assert.equal(after.b.state, "retired")
      assert.equal(after.b.retirementBlockedAt, undefined, "no operation is left unfinished")
      assert.equal(refused.recorded().at(-1), include)
    }
    await Promise.all([promote("web"), promote("worker")])
  })

  it("is refused after the cleanup that every promotion starts with, which keeps the way back", async (t) => {
    const promote = async (service: "web" | "worker") => {
      const world = newWorld()
      addImage(world, service, REQUESTED, TEST_CONTENT)
      const { run, calls, recorded, slotsOf } = await installed(t, world, { leftover: service })
      const before = await slotsOf(service)
      const include = recorded().at(-1)
      const { status, message } = await run(["promote", service, REQUESTED])
      assert.equal(status, 1)
      assert.match(message, /has test content/)
      // Only the stopped container of the retired slot goes away.
      const changes = calls().filter((call) => CHANGES.test(call))
      assert.deepEqual([...new Set(changes)], [`rm -v ${service}-retired`])
      const after = await slotsOf(service)
      assert.deepEqual(after.a, before.a, "the active slot keeps its container and digest")
      assert.deepEqual([after.b.state, after.b.digest], ["retired", PREVIOUS])
      assert.equal(after.b.retirementBlockedAt, undefined)
      assert.equal(recorded().at(-1), include)
    }
    await Promise.all([promote("web"), promote("worker")])
  })

  it("is refused when it has another digest, is absent or is named as the test one", async (t) => {
    const reference = `${imageOf("web")}@${REQUESTED}`
    const cases: readonly (readonly [World, RegExp])[] = [
      (() => {
        const world = newWorld()
        const image = addImage(world, "web", REQUESTED)
        world.images[reference] = { ...image, RepoDigests: [`${imageOf("web")}@${ACTIVE}`] }
        return [world, /does not have the digest of its reference/] as const
      })(),
      [newWorld(), /is not on this machine; pull it/],
      (() => {
        const repository = `${REPOSITORY}web-test-content`
        const world = newWorld(
          productionCompose({}, { PORTFOLIO_WEB_IMAGE: `${repository}@${ACTIVE}` })
        )
        const image = addImage(world, "web", REQUESTED)
        const named = `${repository}@${REQUESTED}`
        world.images[named] = { ...image, RepoDigests: [named] }
        return [world, /is the image with test content/] as const
      })(),
    ]
    const promote = async ([world, cause]: (typeof cases)[number]) => {
      const { run, calls } = await installed(t, world)
      const { status, message } = await run(["promote", "web", REQUESTED])
      assert.equal(status, 1)
      assert.match(message, cause)
      assert.deepEqual(
        calls().filter((call) => CHANGES.test(call)),
        []
      )
    }
    await Promise.all(cases.map(promote))
  })

  it("is checked again when a rollback starts the previous digest", async (t) => {
    const rollback = async (service: "web" | "worker") => {
      const world = newWorld()
      addImage(world, service, PREVIOUS, TEST_CONTENT)
      const { run, calls } = await installed(t, world)
      assert.match((await run(["rollback", service])).message, /has test content/)
      assert.deepEqual(
        calls().filter((call) => CHANGES.test(call)),
        []
      )
    }
    await Promise.all([rollback("web"), rollback("worker")])
  })
})

describe("the previous digest that a rollback starts again (CA-40)", () => {
  // The slot was retired, and its stopped container may still be there.
  it("is refused after the cleanup, with the code of a start and not of a container that runs", async (t) => {
    const rollback = async (service: "web" | "worker") => {
      const world = newWorld()
      const marked = (one: World) => void addImage(one, service, PREVIOUS, TEST_CONTENT)
      const { run, calls, recorded, slotsOf } = await installed(t, world, {
        leftover: service,
        change: marked,
      })
      const before = await slotsOf(service)
      const include = recorded().at(-1)
      const { status, code, stage, message } = await run(["rollback", service])
      assert.deepEqual([status, code, stage], [1, "deployment_failed", "startup"], message)
      assert.match(message, /^(?:worker )?deploy failed at startup: .*has test content/)
      const changes = calls().filter((call) => CHANGES.test(call))
      assert.deepEqual([...new Set(changes)], [`rm -v ${service}-retired`])
      const after = await slotsOf(service)
      assert.deepEqual(after.a, before.a, "the active slot keeps its container and digest")
      assert.deepEqual([after.b.state, after.b.digest], ["retired", PREVIOUS])
      assert.equal(after.b.retirementBlockedAt, undefined, "no operation is left unfinished")
      assert.equal(recorded().at(-1), include)
    }
    await Promise.all([rollback("web"), rollback("worker")])
  })

  it("is started by the worker even while the previous one drains, and never given back", async (t) => {
    const rollback = async (labels: Readonly<Record<string, string>>) => {
      const world = newWorld()
      addContainer(world, "worker-previous", addImage(world, "worker", PREVIOUS, labels))
      const { run, calls, slotsOf } = await installed(t, world, { drainingWorker: true })
      const before = await slotsOf("worker")
      const { status, code, stage, message } = await run(["rollback", "worker"])
      assert.deepEqual([status, code, stage], [1, "deployment_failed", "startup"], message)
      const changes = calls().filter((call) => CHANGES.test(call))
      const after = await slotsOf("worker")
      assert.deepEqual(after.b, before.b, "the active slot keeps its container and digest")
      const { state, digest, containerId } = after.a
      assert.deepEqual([state, digest, containerId], ["draining", PREVIOUS, "worker-previous"])

      // Another digest does not go on either while it drains, whatever its image is.
      const promoted = await run(["promote", "worker", REQUESTED])
      assert.deepEqual([promoted.status, promoted.code], [1, PROMOTION_BLOCKED], promoted.message)
      assert.deepEqual(await slotsOf("worker"), after)
      assert.deepEqual(
        calls().filter((call) => CHANGES.test(call)),
        changes
      )
      return { message, changes }
    }
    const [refused, clean] = await Promise.all([rollback(TEST_CONTENT), rollback({})])
    assert.match(refused.message, /has test content/)
    assert.deepEqual(refused.changes, [])
    // The same code, for a reason that has nothing to do with the image.
    assert.match(clean.message, FAILED_CREATE)
    assert.match(clean.changes[0] ?? "", /^create /)
    // What it cleans is what it tried to create, and nothing that runs.
    for (const change of clean.changes) assert.doesNotMatch(change, /worker-(?:active|previous)/)

    // The way out of the guide: once the previous one ended, retire() lets the next one go on.
    const world = newWorld()
    addImage(world, "worker", REQUESTED)
    const marked = addImage(world, "worker", PREVIOUS, TEST_CONTENT)
    addContainer(world, "worker-previous", marked, "exited")
    const ended = await installed(t, world, { drainingWorker: true })
    assert.equal((await ended.run(["promote", "worker", REQUESTED])).code, PROMOTION_BLOCKED)
    assert.equal((await ended.run(["retire", "worker"])).code, undefined)
    assert.equal((await ended.slotsOf("worker")).a.state, "retired")
    const next = await ended.run(["promote", "worker", REQUESTED])
    assert.deepEqual([next.code, next.stage], ["deployment_failed", "startup"], next.message)
    assert.match(next.message, FAILED_CREATE)
  })

  it("fails in the same stage for other reasons, which only the message tells", async (t) => {
    const rollback = async (world: World) => {
      const { run } = await installed(t, world)
      const { code, stage, message } = await run(["rollback", "web"])
      assert.deepEqual([code, stage], ["deployment_failed", "startup"], message)
      return message
    }
    const clean = newWorld()
    addImage(clean, "web", PREVIOUS)
    const other = newWorld()
    const image = addImage(other, "web", PREVIOUS)
    other.images[`${imageOf("web")}@${PREVIOUS}`] = {
      ...image,
      RepoDigests: [`${imageOf("web")}@${ACTIVE}`],
    }
    const messages = await Promise.all([clean, newWorld(), other].map(rollback))
    assert.match(messages[0] ?? "", FAILED_CREATE)
    assert.match(messages[1] ?? "", /is not on this machine; pull it/)
    assert.match(messages[2] ?? "", /does not have the digest of its reference/)
  })
})

describe("the container that gets traffic again without being started (CA-40)", () => {
  const draining = (
    labels: Readonly<Record<string, string>>,
    change: (world: World) => void = () => {}
  ) => {
    const world = newWorld()
    addContainer(world, "web-previous", addImage(world, "web", PREVIOUS, labels))
    change(world)
    return world
  }
  const replace = (world: World, change: Partial<Container>) => {
    const container = world.containers["web-previous"]
    assert.ok(container)
    world.containers["web-previous"] = { ...container, ...change }
  }

  it("is refused by the image that it runs, before the state or the include change", async (t) => {
    const cases: readonly (readonly [string, World, RegExp])[] = [
      ["marked", draining(TEST_CONTENT), /has test content/],
      [
        "another image than the reference names",
        draining({}, (world) =>
          replace(world, { Image: addImage(world, "web", sha("e"), TEST_CONTENT).Id })
        ),
        /does not have the digest of its reference/,
      ],
      [
        "another digest than the recorded one",
        draining({}, (world) =>
          replace(world, {
            Config: { Image: `${imageOf("web")}@${REQUESTED}`, Labels: {} },
          })
        ),
        new RegExp(`instead of the recorded ${PREVIOUS}`),
      ],
      [
        "an image that is gone",
        draining({}, (world) => replace(world, { Image: sha("f") })),
        /is not on this machine/,
      ],
    ]
    const rollback = async ([name, world, cause]: (typeof cases)[number]) => {
      const { run, calls, recorded } = await installed(t, world, { draining: true })
      const before = recorded()
      const { status, code, message } = await run(["rollback", "web"])
      assert.deepEqual([status, code], [1, "image_refused"], `${name}: ${message}`)
      assert.match(message, cause, name)
      assert.match(message, /web slot a \(web-previous\)/)
      assert.deepEqual(recorded(), before, name)
      assert.deepEqual(
        calls().filter((call) => CHANGES.test(call)),
        [],
        name
      )
    }
    await Promise.all(cases.map(rollback))
  })

  it("goes on to the edge when it runs the recorded release", async (t) => {
    const { run } = await installed(t, draining({}), { draining: true })
    const { code, message } = await run(["rollback", "web"])
    assert.equal(code, "deployment_failed", message)
    assert.match(message, /candidate|nginx/i)
    assert.doesNotMatch(message, /image/)
  })

  it("is not adopted by recover() either, even with the active slot down", async (t) => {
    const recover = async (labels: Readonly<Record<string, string>>) => {
      const d = await installed(t, draining(labels), { draining: true, down: true })
      const before = d.recorded()
      const { code, message } = await d.run(["recover"])
      if (labels === TEST_CONTENT) {
        assert.equal(code, "image_refused", message)
        assert.match(message, /has test content/)
        assert.deepEqual(d.recorded(), before)
      } else {
        assert.notEqual(code, "image_refused", message)
        assert.equal((await d.slotsOf("web")).a.state, "active", "the healthy release is adopted")
      }
    }
    await Promise.all([recover(TEST_CONTENT), recover({})])
  })
})

describe("the recorded container that Nginx had already left (CA-40)", () => {
  it("only gets the traffic back after its own image is read", async (t) => {
    const recover = async (change: (world: World) => void) => {
      const world = newWorld()
      const d = await installed(t, world, { diverging: true, change })
      const before = d.recorded()
      const { code, message } = await d.run(["recover"])
      const changed = d.recorded().some((text, index) => text !== before[index])
      return { code, message, changed, include: d.recorded().at(-1) ?? "" }
    }
    const [clean, marked, unreadable] = await Promise.all([
      recover(() => {}),
      recover((world) => void addImage(world, "web", ACTIVE, TEST_CONTENT)),
      recover((world) => {
        const container = world.containers["web-active"]
        assert.ok(container)
        world.containers["web-active"] = { ...container, Image: sha("f") }
      }),
    ])
    for (const refused of [marked, unreadable]) {
      assert.deepEqual([refused.code, refused.changed], ["image_refused", false], refused.message)
      assert.match(refused.message, /web slot a \(web-active\)/)
    }
    assert.match(marked.message, /has test content/)
    assert.match(unreadable.message, /is not on this machine/)
    // Only the Nginx that always fails stops the clean one, after its include was written.
    assert.equal(clean.code, "deployment_failed", clean.message)
    assert.match(clean.include, /web\/a\.sock/)
  })
})

describe("the containers that init records (CA-40)", () => {
  it("are refused by the image that they run, and nothing is recorded", async (t) => {
    for (const marked of [undefined, "web", "worker"] as const) {
      const root = temporaryRoot(t)
      const world = newWorld()
      for (const service of SERVICES) {
        const name = service === "worker" ? "worker" : `${service}-a`
        const image = addImage(world, service, ACTIVE, service === marked ? TEST_CONTENT : {})
        addContainer(world, `${service}-compose`, image, "running", {
          "com.docker.compose.service": name,
        })
      }
      const originalPath = process.env.PATH
      t.after(() => (process.env.PATH = originalPath))
      process.env.PATH = programs(root, world).path
      const store = new StateStore({ directory: join(root, "state") })
      const includePath = join(root, "upstreams.conf")
      writeFileSync(
        includePath,
        ["web", "api", "rum"]
          .map(
            (name) =>
              `upstream portfolio_${name} {\n    server unix:/run/portfolio/${name}/a.sock;\n}\n`
          )
          .join("\n")
      )
      const init = recordInitialState({
        ...{ store, includePath, context: "none", environmentId: "test", projectName: "portfolio" },
        model: world.compose,
        workers: async () => ({ masterPid: 1, masterIdle: true, workerPids: [2] }),
        observe: async () => ({ health: "ready", cause: "" }),
      })
      if (marked) {
        await assert.rejects(
          init,
          (error: unknown) =>
            error instanceof OrchestratorError &&
            error.code === "initial_container_refused" &&
            error.details["service"] === marked &&
            /has test content/.test(error.message)
        )
        assert.equal(existsSync(join(root, "state", "web-state.json")), false)
      } else {
        assert.equal((await init).created.length, SERVICES.length)
      }
      process.env.PATH = originalPath
    }
  })
})

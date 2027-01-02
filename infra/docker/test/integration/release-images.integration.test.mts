import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, before, describe, it } from "node:test"

import {
  buildArgsFromDescriptor,
  createReleaseDescriptor,
  descriptorDigest,
  readReleaseDescriptor,
  resolveReleaseIdentity,
  serializeReleaseDescriptor,
  webMetaVersion,
  type ReleaseDescriptor,
} from "../../../../scripts/release-descriptor.mts"
import {
  createFinalManifest,
  createIntermediateManifest,
  manifestDigest,
  promotionReferences,
  serializeReleaseArtifact,
  validateFinalManifest,
  validateIntermediateManifest,
  type FinalManifest,
  type IntermediateManifest,
  type ReleaseImages,
  type ReleaseService,
} from "../../../../scripts/release-manifest.mts"
import { TEST_CONTENT_SENTINEL } from "../../../../apps/web/src/content/origin.ts"
import { TEST_CONTENT_MARK } from "../../../../apps/web/src/server/content-mark.ts"
import { TEST_SEO_SENTINEL } from "../../../../apps/web/src/site/seo-origin.ts"
import { checkoutContentSha256, checkoutSeoSha256 } from "../../../../scripts/release-content.mts"
import { releaseImageProblem } from "../../../deploy/image-content.mts"
import { runReleaseCleanup } from "../../../../scripts/release-cleanup.mts"
import { scanImage } from "../../../../scripts/release-scan.mts"
import {
  inspectServiceFromLayout,
  mergeOciLayouts,
  validateOciLayout,
} from "../../../../scripts/release-oci.mts"
import {
  docker,
  dockerAsync,
  dockerJson,
  dockerSocketPath,
  extractOciArchive,
  fatalProbeError,
  NODE_IMAGE,
  POSTGRES_IMAGE,
  pullPinned,
  pushOciLayout,
  registryBlob,
  registryManifest,
  ROOT,
  settleAllOrThrow,
  socketRequestScript,
  spawnDocker,
  startRegistry,
  uniqueName,
  waitFor,
  type Registry,
} from "../helpers/containers.mts"
import { blobsWithText } from "../helpers/layers.mts"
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

const SERVICES: readonly ReleaseService[] = ["web", "api", "worker", "rum-gateway", "operations"]
const TARGETS: Record<ReleaseService, string> = {
  web: "runtime-web",
  api: "runtime-api",
  worker: "runtime-worker",
  "rum-gateway": "runtime-rum-gateway",
  operations: "runtime-operations",
}
const UIDS: Record<ReleaseService, number> = {
  web: 10001,
  api: 10002,
  worker: 10003,
  "rum-gateway": 10004,
  operations: 10005,
}
const FIXTURE_COMMIT = "a".repeat(40)
const FIXTURE_CREATED_AT = "2026-12-24T12:00:00Z"
const FIXTURE_CI_RUN_REF = "github-actions:alfredo-petri/portfolio:local:attempt-1"
const TAG = "ci-test"
const CONTAINERS: string[] = []
const NETWORKS: string[] = []
const VOLUMES: string[] = []
const ORG_ID = "0190d5a0-0000-7000-8000-00000000e001"
const CANONICAL = "https://alfredopetri.dev.br"

const SERVICE_PACKAGES: Record<ReleaseService, string> = {
  web: "@portfolio/web",
  api: "@portfolio/api",
  worker: "@portfolio/worker",
  "rum-gateway": "@portfolio/rum-gateway",
  operations: "@portfolio/operations",
}

const productionDependencyNames = (service: ReleaseService): Set<string> => {
  const result = spawnSync(
    "pnpm",
    ["--filter", SERVICE_PACKAGES[service], "list", "--prod", "--depth", "Infinity", "--json"],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env }, maxBuffer: 64 * 1024 * 1024 }
  )
  assert.equal(result.status, 0, result.stderr)
  const names = new Set<string>()
  const visit = (dependencies: Record<string, { dependencies?: Record<string, unknown> }>) => {
    for (const [name, dependency] of Object.entries(dependencies ?? {})) {
      names.add(name)
      visit(
        (dependency.dependencies ?? {}) as Record<
          string,
          { dependencies?: Record<string, unknown> }
        >
      )
    }
  }
  for (const entry of JSON.parse(result.stdout) as {
    dependencies?: Record<string, { dependencies?: Record<string, unknown> }>
  }[]) {
    visit(entry.dependencies ?? {})
  }
  return names
}

const workspaceDevOnlyDependencies = (service: ReleaseService): Set<string> => {
  const development = new Set<string>()
  const manifests: Record<string, unknown>[] = [
    JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, unknown>,
  ]
  for (const group of ["apps", "packages"]) {
    const directory = join(ROOT, group)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(directory, entry.name, "package.json")
      if (!existsSync(path)) continue
      manifests.push(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)
    }
  }
  for (const manifest of manifests) {
    const values = manifest.devDependencies
    if (values && typeof values === "object") {
      for (const name of Object.keys(values as Record<string, unknown>)) development.add(name)
    }
  }
  const production = productionDependencyNames(service)
  const forbidden = new Set<string>()
  for (const name of development) {
    if (!production.has(name) || name.startsWith("@types/")) forbidden.add(name)
  }
  for (const explicit of ["msw", "happy-dom"]) forbidden.add(explicit)
  return forbidden
}

const cleanupContainers = () => {
  for (const container of CONTAINERS.splice(0)) {
    docker(["rm", "-f", container], { allowFailure: true })
  }
  for (const network of NETWORKS.splice(0)) {
    docker(["network", "rm", network], { allowFailure: true })
  }
  for (const volume of VOLUMES.splice(0)) {
    docker(["volume", "rm", volume], { allowFailure: true })
  }
}

type BuiltImage = {
  service: ReleaseService
  layout: string
  digest: string
  ref: string
  metadata: Record<string, unknown>
}

const sha256Hex = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex")

const must = <T,>(value: T | undefined, message = "missing item"): T => {
  if (value === undefined) throw new Error(message)
  return value
}

const first = <T,>(values: readonly T[]): T => must(values[0], "missing item")

// The rule of the operator CLI on what Docker says about the pulled image: its digest and its labels.
const admissionProblem = (
  reference: string,
  image: { RepoDigests: string[]; Config: { Labels?: Record<string, string> } }
): string | undefined =>
  releaseImageProblem(reference, {
    digests: image.RepoDigests,
    labels: image.Config.Labels ?? {},
  })

const startWeb = (
  ref: string,
  mode: "production" | "preview" | "isolated" | "development",
  descriptor: ReleaseDescriptor,
  envOverrides: Record<string, string | undefined> = {}
): string => {
  const name = uniqueName(`web-${mode}`)
  const env: Record<string, string | undefined> = {
    PORTFOLIO_RUNTIME_ENV: mode,
    DEPLOYMENT_ENVIRONMENT: "production",
    SERVICE_VERSION: descriptor.version,
    SERVICE_COMMIT_SHA: descriptor.commit,
    PUBLIC_ORIGIN: descriptor.publicOrigin,
    WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
    ...envOverrides,
  }
  const args = [
    "run",
    "-d",
    "--name",
    name,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--network",
    "none",
    "--tmpfs",
    "/run/portfolio/web:rw,mode=0770,uid=10001,gid=10001",
  ]
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) args.push("-e", `${key}=${value}`)
  }
  args.push(ref)
  docker(args)
  CONTAINERS.push(name)
  return name
}

const stopContainer = (name: string): number => {
  const code = docker(["wait", name]).stdout.trim()
  docker(["rm", "-f", name], { allowFailure: true })
  const index = CONTAINERS.indexOf(name)
  if (index >= 0) CONTAINERS.splice(index, 1)
  return Number(code)
}

const packageInventoryScript = `
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join } from "node:path"
const packages = []
const visited = new Set()
const visit = (directory) => {
  let real
  try { real = realpathSync(directory) } catch { return }
  if (visited.has(real)) return
  visited.add(real)
  let entries
  try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.name === "package.json" && entry.isFile()) {
      try {
        const manifest = JSON.parse(readFileSync(path, "utf8"))
        if (manifest.name) packages.push({ name: manifest.name, version: manifest.version ?? null })
      } catch {}
    }
    if (entry.name === "node_modules" || entry.isDirectory() || entry.isSymbolicLink()) {
      try { if (statSync(path).isDirectory()) visit(path) } catch {}
    }
  }
}
visit("/app/node_modules")
process.stdout.write(JSON.stringify(packages))
`

describe(
  "release images in a disposable loopback registry (P3l/T01/T02/T26/T33/T39)",
  { timeout: 600_000 },
  () => {
    const sandbox = mkdtempSync(join(tmpdir(), "portfolio-images-"))
    const descriptorPath = join(sandbox, "release-descriptor.json")
    const buildDescriptorPath = join(ROOT, "release-descriptor.json")
    const artifactOutputDir = process.env.PORTFOLIO_RELEASE_OUTPUT_DIR
    let previousDescriptor: Buffer | undefined
    let descriptor: ReleaseDescriptor
    let descriptorSha256: string
    let previousReleaseDescriptor: ReleaseDescriptor
    let previousDescriptorSha256: string
    let registry: Registry
    let intermediate: IntermediateManifest
    let intermediateText: string
    let previousImages: ReleaseImages
    const built = {} as Record<ReleaseService, BuiltImage>
    const previousBuilt = {} as Record<ReleaseService, BuiltImage>

    // What the image of the web delivers and has to say, read once for the tests that need it.
    let webFiles: { dist: string; expected: ReturnType<typeof expectedOf> } | undefined
    const filesOfWeb = () => {
      webFiles ??= {
        dist: copyBuild(built.web.ref, sandbox),
        expected: expectedOf(
          readOrigin(ROOT, "site"),
          readOrigin(ROOT, "test"),
          commonTexts(ROOT),
          CANONICAL
        ),
      }
      return webFiles
    }

    before(async () => {
      previousDescriptor = existsSync(buildDescriptorPath)
        ? readFileSync(buildDescriptorPath)
        : undefined
      const product = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        version: string
      }
      const identity = resolveReleaseIdentity({
        artifactOutput: Boolean(artifactOutputDir),
        env: process.env,
        fixture: {
          commit: FIXTURE_COMMIT,
          createdAt: FIXTURE_CREATED_AT,
          ciRunRef: FIXTURE_CI_RUN_REF,
        },
      })
      const generate = spawnSync(
        process.execPath,
        [
          join(ROOT, "scripts/release-descriptor.mts"),
          "generate",
          "--out",
          descriptorPath,
          "--version",
          product.version,
          "--commit",
          identity.commit,
          "--created-at",
          identity.createdAt,
          "--ci-run-ref",
          identity.ciRunRef,
        ],
        { cwd: ROOT, encoding: "utf8" }
      )
      assert.equal(generate.status, 0, generate.stderr)
      const before = readReleaseDescriptor(descriptorPath)
      descriptor = before.descriptor
      descriptorSha256 = before.digest
      assert.equal(descriptorSha256, descriptorDigest(descriptor))
      assert.equal(generate.stdout.trim(), descriptorSha256)
      if (artifactOutputDir) {
        assert.equal(process.env.GITHUB_SHA, identity.commit)
        assert.equal(descriptor.commit, process.env.GITHUB_SHA)
        assert.equal(descriptor.commit, identity.commit)
        assert.equal(descriptor.createdAt, identity.createdAt)
        assert.match(descriptor.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)
        assert.notEqual(descriptor.createdAt, FIXTURE_CREATED_AT)
        assert.equal(
          descriptor.ciRunRef,
          `github-actions:${process.env.GITHUB_RUN_ID}:attempt-${process.env.GITHUB_RUN_ATTEMPT}`
        )
        assert.notEqual(descriptor.ciRunRef, FIXTURE_CI_RUN_REF)
      } else {
        assert.equal(descriptor.commit, FIXTURE_COMMIT)
        assert.equal(descriptor.createdAt, FIXTURE_CREATED_AT)
        assert.equal(descriptor.ciRunRef, FIXTURE_CI_RUN_REF)
      }
      writeFileSync(buildDescriptorPath, readFileSync(descriptorPath))
      const buildSet = async (
        releaseDescriptor: ReleaseDescriptor,
        releaseDescriptorSha256: string,
        layoutRoot: string,
        archivePrefix: string
      ): Promise<Record<ReleaseService, BuiltImage>> => {
        const buildArgs = buildArgsFromDescriptor(releaseDescriptor)
        const images = {} as Record<ReleaseService, BuiltImage>
        const build = async (service: ReleaseService): Promise<void> => {
          const ociArchive = join(sandbox, `${archivePrefix}${service}.oci.tar`)
          const metadataPath = join(sandbox, `${archivePrefix}${service}.metadata.json`)
          const layout = join(sandbox, layoutRoot, service)
          await dockerAsync([
            "buildx",
            "build",
            "--sbom=true",
            "--provenance=mode=max",
            "--output",
            `type=oci,dest=${ociArchive}`,
            "--metadata-file",
            metadataPath,
            "--target",
            TARGETS[service],
            "--build-arg",
            `SERVICE_VERSION=${buildArgs.version}`,
            "--build-arg",
            `SERVICE_COMMIT_SHA=${buildArgs.commit}`,
            "--build-arg",
            `PUBLIC_ORIGIN=${buildArgs.publicOrigin}`,
            "--build-arg",
            `DEPLOYMENT_ENVIRONMENT=${buildArgs.deploymentEnvironment}`,
            "--build-arg",
            `CREATED_AT=${buildArgs.createdAt}`,
            "--build-arg",
            `MIGRATIONS_HASH=${buildArgs.migrationsHash}`,
            "--build-arg",
            `CI_RUN_REF=${buildArgs.ciRunRef}`,
            "--build-arg",
            `DESCRIPTOR_SHA256=${releaseDescriptorSha256}`,
            "--build-arg",
            `WEB_CONTENT_SHA256=${checkoutContentSha256(ROOT)}`,
            "--build-arg",
            `WEB_SEO_SHA256=${checkoutSeoSha256(ROOT)}`,
            "-f",
            join(ROOT, "docker/Dockerfile"),
            ROOT,
          ])
          extractOciArchive(ociArchive, layout)
          // CA-40, CA-48: the marks of the test files are in no layer, not even hidden by a later one.
          for (const mark of [TEST_CONTENT_SENTINEL, TEST_SEO_SENTINEL]) {
            assert.deepEqual(blobsWithText(layout, mark), [], `${service} ${mark}`)
          }
          assert.notDeepEqual(
            blobsWithText(layout, "etc/debian_version"),
            [],
            "it reads the layers"
          )
          const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as Record<string, unknown>
          const digest = String(metadata["containerimage.digest"] ?? "")
          assert.match(digest, /^sha256:[0-9a-f]{64}$/)
          images[service] = { service, layout, digest, ref: "", metadata }
        }
        // The first image builds the stages that all of them share; the others only add their own.
        const [shared, ...others] = SERVICES
        await build(must(shared))
        await settleAllOrThrow(others.map((service) => build(service)))
        return images
      }
      Object.assign(built, await buildSet(descriptor, descriptorSha256, "layouts", ""))
      // The descriptor is immutable across the build and keeps the same bytes and digest.
      assert.equal(readReleaseDescriptor(descriptorPath).digest, descriptorSha256)
      assert.equal(readReleaseDescriptor(buildDescriptorPath).digest, descriptorSha256)
      assert.equal(readFileSync(descriptorPath, "utf8"), serializeReleaseDescriptor(descriptor))

      // Build a distinct previous release with its own descriptor-bound image digests so rollback
      // returns to genuinely different manifests and pulls the previous digests without rebuild.
      previousReleaseDescriptor = createReleaseDescriptor({
        ...descriptor,
        createdAt: "2026-12-23T12:00:00Z",
        ciRunRef: "github-actions:alfredo-petri/portfolio:41:attempt-1",
      })
      const previousDescriptorPath = join(sandbox, "previous-release-descriptor.json")
      writeFileSync(previousDescriptorPath, serializeReleaseDescriptor(previousReleaseDescriptor))
      previousDescriptorSha256 = descriptorDigest(previousReleaseDescriptor)
      writeFileSync(buildDescriptorPath, readFileSync(previousDescriptorPath))
      Object.assign(
        previousBuilt,
        await buildSet(
          previousReleaseDescriptor,
          previousDescriptorSha256,
          "previous-layouts",
          "previous-"
        )
      )
      writeFileSync(buildDescriptorPath, readFileSync(descriptorPath))

      registry = await startRegistry()
      for (const service of SERVICES) {
        const image = built[service]
        const repository = `portfolio-${service}`
        await pushOciLayout(image.layout, image.digest, registry, repository, TAG)
        image.ref = `${registry.address}/${repository}@${image.digest}`
        const previousImage = previousBuilt[service]
        await pushOciLayout(
          previousImage.layout,
          previousImage.digest,
          registry,
          repository,
          `${TAG}-previous`
        )
        previousImage.ref = `${registry.address}/${repository}@${previousImage.digest}`
      }
      const images = Object.fromEntries(
        SERVICES.map((service) => {
          const image = built[service]
          const inspected = inspectServiceFromLayout(image.layout, service, image.digest)
          return [
            service,
            {
              repository: `${registry.address}/portfolio-${service}`,
              digest: image.digest,
              sbom: inspected.sbom,
              provenance: inspected.provenance,
            },
          ]
        })
      ) as ReleaseImages
      previousImages = Object.fromEntries(
        SERVICES.map((service) => {
          const image = previousBuilt[service]
          const inspected = inspectServiceFromLayout(image.layout, service, image.digest)
          return [
            service,
            {
              repository: `${registry.address}/portfolio-${service}`,
              digest: image.digest,
              sbom: inspected.sbom,
              provenance: inspected.provenance,
            },
          ]
        })
      ) as ReleaseImages
      intermediate = createIntermediateManifest({ descriptor, descriptorSha256, images })
      intermediateText = serializeReleaseArtifact(intermediate)

      const merged = join(sandbox, "oci-layout")
      mergeOciLayouts(
        Object.fromEntries(SERVICES.map((service) => [service, built[service].layout])) as Record<
          ReleaseService,
          string
        >,
        merged
      )
      // Push from the disposable registry is enough for promotion; preserve the merged layout for
      // an explicit digest check.
      assert.doesNotThrow(() => validateOciLayout(merged, intermediate, descriptor))

      if (artifactOutputDir) {
        const target = resolve(ROOT, artifactOutputDir)
        rmSync(target, { recursive: true, force: true })
        mkdirSync(target, { recursive: true })
        const productionManifest = createIntermediateManifest({
          descriptor,
          descriptorSha256,
          images: Object.fromEntries(
            SERVICES.map((service) => {
              const entry = intermediate.images[service]
              return [
                service,
                {
                  ...entry,
                  repository: `ghcr.io/alfredo-petri/portfolio-${service}`,
                },
              ]
            })
          ),
        })
        const layoutDir = join(target, "oci-layout")
        cpSync(merged, layoutDir, { recursive: true })
        validateOciLayout(layoutDir, productionManifest, descriptor)
        writeFileSync(
          join(target, "release-descriptor.json"),
          serializeReleaseDescriptor(descriptor)
        )
        writeFileSync(
          join(target, "release-manifest.intermediate.json"),
          serializeReleaseArtifact(productionManifest)
        )
        assert.equal(existsSync(join(layoutDir, "index.json")), true)
        assert.equal(existsSync(join(target, "release-descriptor.json")), true)
        assert.equal(existsSync(join(target, "release-manifest.intermediate.json")), true)
        const storedDescriptor = readReleaseDescriptor(join(target, "release-descriptor.json"))
        assert.equal(storedDescriptor.digest, descriptorSha256)
        assert.equal(storedDescriptor.descriptor.commit, process.env.GITHUB_SHA)
      }
    })

    after(async () => {
      const statePath = process.env.PORTFOLIO_RELEASE_IMAGE_STATE
      const allCurrentImagesBuilt = SERVICES.every((service) => Boolean(built[service]?.ref))
      const tasks = [
        ...(statePath && allCurrentImagesBuilt
          ? [
              {
                name: "write image state",
                run: () => {
                  // From the layout that was built to the image that Docker runs, by the reference
                  // that it pulled: whoever receives an ID also knows its digest.
                  const images: Record<string, string> = {}
                  const digests: Record<string, string> = {}
                  for (const service of SERVICES) {
                    const { ref, digest } = built[service]
                    const inspect = first(
                      dockerJson<{ Id: string; RepoDigests: string[] }[]>(["image", "inspect", ref])
                    )
                    assert.ok(ref.endsWith(`@${digest}`) && inspect.RepoDigests.includes(ref), ref)
                    images[service] = inspect.Id
                    digests[service] = digest
                  }
                  const state = { descriptor, images, digests }
                  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
                },
              },
            ]
          : []),
        {
          name: "cleanup containers",
          run: () => cleanupContainers(),
        },
        {
          name: "stop registry",
          run: () => registry?.stop(),
        },
        {
          name: "remove sandbox",
          run: () => rmSync(sandbox, { recursive: true, force: true }),
        },
        {
          name: "restore descriptor",
          run: () => {
            if (previousDescriptor === undefined) rmSync(buildDescriptorPath, { force: true })
            else writeFileSync(buildDescriptorPath, previousDescriptor)
          },
        },
      ]
      await runReleaseCleanup(tasks)
    })

    it("T01: pushes exact digests and attestations, resolves and pulls only by digest, and keeps promotion/rollback pinned without rebuild", async () => {
      assert.equal(
        validateIntermediateManifest(intermediate, {
          descriptorText: serializeReleaseDescriptor(descriptor),
        }).descriptorSha256,
        descriptorSha256
      )
      const previouslyBuilt = new Map(SERVICES.map((service) => [service, built[service].digest]))
      for (const service of SERVICES) {
        const image = built[service]
        const repository = `portfolio-${service}`
        const manifest = await registryManifest(registry, repository, image.digest)
        assert.equal(manifest.status, 200)
        assert.equal(manifest.digest, image.digest)
        assert.equal(`sha256:${sha256Hex(manifest.bytes)}`, image.digest)
        const index = JSON.parse(manifest.bytes.toString("utf8")) as {
          manifests: { digest: string; annotations?: Record<string, string> }[]
        }
        const attestation = index.manifests.find(
          (entry) => entry.annotations?.["vnd.docker.reference.type"] === "attestation-manifest"
        )
        assert.ok(attestation, `missing attestation manifest for ${service}`)
        const attestationBytes = await registryBlob(registry, repository, attestation.digest)
        assert.equal(`sha256:${sha256Hex(attestationBytes)}`, attestation.digest)
        const attested = JSON.parse(attestationBytes.toString("utf8")) as {
          layers: { digest: string; annotations?: Record<string, string> }[]
        }
        const predicates = attested.layers.map(
          (layer) => layer.annotations?.["in-toto.io/predicate-type"]
        )
        assert.ok(predicates.includes("https://spdx.dev/Document"), `missing SBOM for ${service}`)
        assert.ok(
          predicates.includes("https://slsa.dev/provenance/v1"),
          `missing provenance for ${service}`
        )
        for (const layer of attested.layers) {
          const bytes = await registryBlob(registry, repository, layer.digest)
          assert.equal(`sha256:${sha256Hex(bytes)}`, layer.digest)
        }
        const pulled = docker(["pull", image.ref], { env: registry.dockerEnv })
        assert.match(pulled.stdout + pulled.stderr, /Digest: sha256:[0-9a-f]{64}/)
        const inspect = first(
          dockerJson<
            { Id: string; RepoDigests: string[]; Config: { Labels?: Record<string, string> } }[]
          >(["image", "inspect", image.ref])
        )
        assert.equal(
          inspect.Config.Labels?.["org.opencontainers.image.version"],
          descriptor.version
        )
        assert.equal(
          inspect.Config.Labels?.["org.opencontainers.image.revision"],
          descriptor.commit
        )
        assert.equal(inspect.Config.Labels?.["io.portfolio.descriptor.sha256"], descriptorSha256)
        assert.equal(admissionProblem(image.ref, inspect), undefined)
      }

      // The previous release has genuinely different image digests and its own intermediate
      // manifest; promotion advances to the current release and rollback returns to the previous
      // digest references without rebuilding anything.
      const previousRelease = createIntermediateManifest({
        descriptor: previousReleaseDescriptor,
        descriptorSha256: previousDescriptorSha256,
        images: previousImages,
      })
      // Its references are only used after its own images were read, as the current ones were.
      const previousLayout = join(sandbox, "previous-oci-layout")
      mergeOciLayouts(
        Object.fromEntries(
          SERVICES.map((service) => [service, previousBuilt[service].layout])
        ) as Record<ReleaseService, string>,
        previousLayout
      )
      validateOciLayout(previousLayout, previousRelease, previousReleaseDescriptor)
      const previousText = serializeReleaseArtifact(previousRelease)
      const previousSha = manifestDigest(previousRelease)
      const currentSha = manifestDigest(intermediate)
      assert.notEqual(previousSha, currentSha)
      assert.notEqual(previousText, intermediateText)
      const refs = promotionReferences(intermediate)
      const active = join(sandbox, "active-release.json")
      writeFileSync(active, serializeReleaseArtifact(intermediate))
      assert.equal(JSON.parse(readFileSync(active, "utf8")).kind, "intermediate")
      for (const service of SERVICES) {
        assert.match(refs[service], new RegExp(`@sha256:[0-9a-f]{64}$`))
        assert.ok(refs[service].endsWith(`@${previouslyBuilt.get(service)}`))
        assert.notEqual(previousBuilt[service].digest, built[service].digest)
      }
      const previous = join(sandbox, "previous-release.json")
      writeFileSync(previous, previousText)
      const rollback = promotionReferences(
        validateIntermediateManifest(JSON.parse(readFileSync(previous, "utf8")))
      )
      const assertRollbackIsPrevious = (
        candidate: Record<string, string>,
        current: Record<string, string>
      ): void => {
        for (const service of SERVICES) {
          assert.match(candidate[service] ?? "", new RegExp(`@sha256:[0-9a-f]{64}$`))
          assert.ok(
            candidate[service]?.endsWith(`@${previousBuilt[service].digest}`),
            `${service} rollback must pin the previous digest`
          )
          assert.notEqual(
            candidate[service],
            current[service],
            `${service} rollback must not return the current release`
          )
        }
      }
      assert.doesNotThrow(() => assertRollbackIsPrevious(rollback, refs))
      assert.throws(
        () => assertRollbackIsPrevious(refs, refs),
        /rollback must pin the previous digest|rollback must not return the current release/
      )
      for (const service of SERVICES) {
        assert.equal(built[service].digest, previouslyBuilt.get(service))
        const stillThere = await registryManifest(
          registry,
          `portfolio-${service}`,
          built[service].digest
        )
        assert.equal(stillThere.status, 200)
        assert.equal(stillThere.digest, built[service].digest)
        const previousStillThere = await registryManifest(
          registry,
          `portfolio-${service}`,
          previousBuilt[service].digest
        )
        assert.equal(previousStillThere.status, 200)
        assert.equal(previousStillThere.digest, previousBuilt[service].digest)
        const pulledPrevious = docker(["pull", previousBuilt[service].ref], {
          env: registry.dockerEnv,
        })
        assert.match(pulledPrevious.stdout + pulledPrevious.stderr, /Digest: sha256:[0-9a-f]{64}/)
        const previousInspect = first(
          dockerJson<
            { Id: string; RepoDigests: string[]; Config: { Labels?: Record<string, string> } }[]
          >(["image", "inspect", previousBuilt[service].ref])
        )
        assert.equal(
          previousInspect.Config.Labels?.["org.opencontainers.image.version"],
          previousReleaseDescriptor.version
        )
        assert.equal(
          previousInspect.Config.Labels?.["io.portfolio.descriptor.sha256"],
          previousDescriptorSha256
        )
        assert.equal(
          previousInspect.Config.Labels?.["org.opencontainers.image.created"],
          previousReleaseDescriptor.createdAt
        )
        assert.equal(admissionProblem(previousBuilt[service].ref, previousInspect), undefined)
      }
      // A fixture final manifest binds the intermediate hash and every evidence kind to the digests;
      // it is a disposable test fixture, not a production seal.
      const finalFixture: FinalManifest = createFinalManifest({
        descriptor,
        intermediate,
        evidence: (["ci", "heavy-drill", "t44", "validation"] as const).map((kind) => ({
          kind,
          reference: `ci:fixture:${kind}`,
          recordedAt: "2026-12-24T13:00:00Z",
          imageDigests: Object.fromEntries(
            SERVICES.map((service) => [service, built[service].digest])
          ),
        })),
      })
      assert.doesNotThrow(() =>
        validateFinalManifest(finalFixture, {
          descriptorText: serializeReleaseDescriptor(descriptor),
          intermediateText,
        })
      )
      const mutated = JSON.parse(intermediateText) as Record<string, unknown>
      mutated.version = "9.9.9"
      assert.throws(
        () =>
          validateIntermediateManifest(mutated, {
            descriptorText: serializeReleaseDescriptor(descriptor),
          }),
        /descriptor|manifest/i
      )
    })

    it("T02/T26/T39: runs unprivileged with read-only rootfs, no capabilities, minimal JS inventory, migrations and aligned OTel", () => {
      const otelExpected: Record<string, string> = {
        "@opentelemetry/api": "1.10.0",
        "@opentelemetry/core": "3.2.0",
        "@opentelemetry/resources": "3.2.0",
        "@opentelemetry/sdk-logs": "3.2.0",
        "@opentelemetry/sdk-metrics": "3.2.0",
        "@opentelemetry/sdk-trace": "3.2.0",
        "@opentelemetry/exporter-logs-otlp-http": "0.303.0",
        "@opentelemetry/exporter-metrics-otlp-http": "0.303.0",
        "@opentelemetry/exporter-trace-otlp-http": "0.303.0",
      }
      for (const service of SERVICES) {
        const ref = built[service].ref
        const uid = UIDS[service]
        const inspect = first(
          dockerJson<
            {
              Config: {
                User: string
                Entrypoint: string[]
                Cmd: string[]
                Env?: string[]
                Labels?: Record<string, string>
              }
            }[]
          >(["image", "inspect", ref])
        )
        assert.equal(inspect.Config.User, `${uid}:${uid}`)
        assert.deepEqual(inspect.Config.Entrypoint, ["node"])
        assert.equal(
          inspect.Config.Cmd[0],
          service === "api"
            ? "dist/server.js"
            : service === "web"
              ? "dist/server/main.js"
              : service === "operations"
                ? "dist/cli/prune-local-backups.js"
                : "dist/main.js"
        )
        assert.equal(inspect.Config.Labels?.["io.portfolio.public-origin"], descriptor.publicOrigin)
        assert.equal(
          inspect.Config.Labels?.["io.portfolio.deployment.environment"],
          descriptor.deploymentEnvironment
        )
        for (const entry of inspect.Config.Env ?? []) {
          assert.doesNotMatch(entry.split("=")[0] ?? "", /SECRET|PASSWORD|TOKEN|PRIVATE_KEY/)
        }

        const runtime = docker([
          "run",
          "--rm",
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--network",
          "none",
          "--entrypoint",
          "sh",
          ref,
          "-c",
          "id -u; awk '/^CapEff/{print $2}' /proc/self/status; if touch /forbidden 2>/dev/null; then echo WRITABLE; else echo READONLY; fi",
        ])
          .stdout.trim()
          .split("\n")
        assert.equal(runtime[0], String(uid))
        assert.equal(runtime[1], "0000000000000000")
        assert.equal(runtime[2], "READONLY")

        const listing = docker([
          "run",
          "--rm",
          "--read-only",
          // The same search finds them where they are.
          ...["-v", `${join(ROOT, "apps/web/test/content")}:/control/content:ro`],
          ...["-v", `${join(ROOT, "apps/web/test/seo")}:/control/seo:ro`],
          "--entrypoint",
          "sh",
          ref,
          "-c",
          [
            "test ! -d /app/src && echo no-src",
            service === "api" || service === "worker"
              ? "test -f /app/node_modules/@portfolio/db/migrations/meta/_journal.json && echo migrations"
              : "echo migrations-na",
            "if find -L /app -path '*/node_modules/*' -type f \\( -name '*.ts' -o -name '*.mts' -o -name '*.cts' \\) -print -quit | grep -q .; then echo typescript; else echo no-typescript; fi",
            "if grep -R -E 'TEST_API_SOCKET|TEST_WEB_SOCKET|TEST_RUM_SOCKET|decorateJobs|afterNotificationRecord' /app/dist >/dev/null 2>&1; then echo seam; else echo no-seam; fi",
            service === "web"
              ? "test -f /app/dist/client/index.html && test -f /app/dist/server/main.js && test -f /app/dist/server/entry.mjs && echo web-build"
              : "echo web-build-na",
            // CA-40, CA-48: no mark of the test content or of its SEO texts in any file of the image.
            `if test -e /app/dist/server/${TEST_CONTENT_MARK} || grep -RlaF -e '${TEST_CONTENT_SENTINEL}' -e '${TEST_SEO_SENTINEL}' -e '<meta name="content-source"' /app; then echo test-content; else echo own-content; fi`,
            `test "$(grep -lF '${TEST_CONTENT_SENTINEL}' /control/content/*.json | wc -l)" -eq 4 && test "$(grep -lF '${TEST_SEO_SENTINEL}' /control/seo/*.json | wc -l)" -eq 2 && echo control-found`,
          ].join("; "),
        ]).stdout
        assert.match(listing, /no-src/)
        assert.match(
          listing,
          service === "api" || service === "worker" ? /migrations/ : /migrations-na/
        )
        assert.match(listing, /no-typescript/)
        assert.match(listing, /no-seam/)
        assert.match(listing, service === "web" ? /web-build/ : /web-build-na/)
        assert.match(listing, /own-content/)
        assert.match(listing, /control-found/)
        if (service === "api" || service === "worker") {
          assert.match(listing, /migrations/)
        }
        if (service === "web") {
          // CA-17/RX3: the server reads the list written by the build; the image has no content/ or seo/.
          // Without -L, find also reports a link with that name, even a broken one.
          const pages = docker([
            "run",
            "--rm",
            "--read-only",
            "--entrypoint",
            "sh",
            ref,
            "-ec",
            [
              "for root in /app /src; do if [ -e $root ]; then find $root -name node_modules -prune -o \\( -name content -o -name seo \\) -print; fi; done",
              "test -f /app/dist/server/pages.json",
              "test ! -L /app/dist/server/pages.json",
              "cat /app/dist/server/pages.json",
            ].join("; "),
          ]).stdout
          // Any path found above comes before the list and makes this parse fail.
          assert.deepEqual(JSON.parse(pages), {
            home: { en: "/", "pt-BR": "/pt-br" },
            about: {},
            experience: {},
            projects: {},
            blog: {},
            contact: {},
          })
        }
        if (service === "operations") {
          const tools = docker([
            "run",
            "--rm",
            "--read-only",
            "--entrypoint",
            "sh",
            ref,
            "-c",
            "test -x /opt/pg-tools/bin/pg_dump && test -x /opt/pg-tools/bin/pg_restore && echo pg-tools; grep -E '^Package: (postgresql-client-18|libpq5|libssl3)$' /var/lib/dpkg/status | sort",
          ]).stdout
          assert.match(tools, /pg-tools/)
          assert.match(tools, /Package: libpq5/)
          assert.match(tools, /Package: libssl3/)
          assert.match(tools, /Package: postgresql-client-18/)
        }

        const inventory = JSON.parse(
          docker([
            "run",
            "--rm",
            "--read-only",
            "--entrypoint",
            "node",
            ref,
            "--input-type=module",
            "-e",
            packageInventoryScript,
          ]).stdout
        ) as { name: string; version: string }[]
        const names = new Set(inventory.map((entry) => entry.name))
        const forbiddenDev = workspaceDevOnlyDependencies(service)
        assert.ok(forbiddenDev.has("happy-dom"))
        assert.ok([...forbiddenDev].some((name) => name.startsWith("@types/")))
        for (const name of names) {
          assert.equal(name.startsWith("@types/"), false, `${service} ships type package ${name}`)
          assert.equal(
            forbiddenDev.has(name),
            false,
            `${service} ships workspace devDependency ${name}`
          )
        }
        if (service === "web" || service === "operations") {
          assert.deepEqual(
            [...names].filter(
              (name) => name.startsWith("@opentelemetry/") || name === "@portfolio/telemetry"
            ),
            []
          )
          const scan = docker([
            "run",
            "--rm",
            "--read-only",
            "--entrypoint",
            "sh",
            ref,
            "-c",
            "if grep -R '@opentelemetry' /app/dist >/dev/null 2>&1; then echo otel; else echo no-otel; fi",
          ]).stdout
          assert.match(scan, /no-otel/)
        } else {
          const otel = inventory.filter((entry) => entry.name.startsWith("@opentelemetry/"))
          assert.equal(
            new Set(otel.map((entry) => entry.name)).size,
            otel.length,
            `${service} duplicate OTel package`
          )
          const versions = Object.fromEntries(otel.map((entry) => [entry.name, entry.version]))
          for (const [name, version] of Object.entries(otelExpected)) {
            assert.equal(versions[name], version, `${service} ${name}`)
          }
          assert.equal(versions["@opentelemetry/sdk-node"], undefined)
          const load = docker([
            "run",
            "--rm",
            "--read-only",
            "--entrypoint",
            "node",
            ref,
            "--input-type=module",
            "-e",
            "await import('@portfolio/telemetry')",
          ])
          assert.equal(load.stderr, "")
        }
      }
    })

    it("T03: scans the built images with the pinned scanner and refuses HIGH/CRITICAL fixable findings", async () => {
      // A Docker volume keeps the Trivy cache owned by the scanner container on rootful CI runners,
      // so host cleanup never tries to remove root-owned files.
      const cacheVolume = uniqueName("trivy-cache")
      docker(["volume", "create", cacheVolume])
      VOLUMES.push(cacheVolume)
      const socketPath = dockerSocketPath()
      for (const service of SERVICES) {
        const imageId = first(
          dockerJson<{ Id: string }[]>(["image", "inspect", built[service].ref])
        ).Id
        const outputs = await scanImage({
          imageRef: imageId,
          cacheDir: cacheVolume,
          socketPath,
          run: (args) => docker(args, { allowFailure: true }),
        })
        assert.match(outputs[0] ?? "", /Report Summary/)
        assert.doesNotMatch(outputs[0] ?? "", /CVE-/, service)
      }
    })

    it("has every SEO text of the site in its place and none of the invented ones, in its files, layers and configuration (CA-48)", () => {
      const { dist, expected } = filesOfWeb()
      assert.deepEqual(buildProblems(dist, expected), [])
      const { Id } = first(dockerJson<{ Id: string }[]>(["image", "inspect", built.web.ref]))
      const saved = saveImage(Id, sandbox)
      try {
        // Only the bytes of the pinned base and of the installed packages are known.
        pullPinned(NODE_IMAGE)
        const originals = { base: layerDigests(NODE_IMAGE), candidates: installedPackages(ROOT) }
        assert.deepEqual(imageTextProblems(saved, Id, expected, originals), [])
      } finally {
        rmSync(saved, { recursive: true, force: true })
      }
    })

    it("T33: serves byte-identical HTML in four runtime modes with runtime indexing, canonical metadata and rejected production mismatches", async () => {
      const { dist, expected } = filesOfWeb()
      const wrong: string[] = []
      for (const mode of ["production", "preview", "isolated", "development"] as const) {
        const production = mode === "production"
        const container = startWeb(built.web.ref, mode, descriptor)
        await waitForWeb(container, mode)
        const answers = Object.fromEntries(
          ROUTES.map((route) => [route, askWeb(container, route)])
        ) as Record<Route, Answer>
        const robots = askWeb(container, "/robots.txt")
        const sitemap = askWeb(container, "/sitemap-0.xml")
        // The files and what the process writes are the same in every mode.
        const once = production
          ? [
              ...askDestinations(container, pathsOfPages(dist, CANONICAL)),
              ...placesIn(logsOf(container), expected.sought).map(
                (place) => `${place}, in the log`
              ),
            ]
          : []
        const started = Date.now()
        docker(["kill", "-s", "SIGTERM", container])
        docker(["kill", "-s", "SIGINT", container], { allowFailure: true })
        const exitCode = stopContainer(container)
        assert.equal(exitCode, 0)
        assert.ok(Date.now() - started < 4_000)

        // Each page is, byte by byte, the one of the image, and so the same one in the four modes. What is
        // wrong is only told by its place (CA-48).
        const { version } = descriptor
        const has = ({ body }: Answer, text: string) => body.includes(text)
        const meta = `<meta name="version" content="${webMetaVersion(descriptor)}"`
        const checks: Record<string, boolean> = {
          "/: the version": has(answers["/"], meta),
          "/pt-br: the version": has(answers["/pt-br"], meta),
          "/: the canonical": has(answers["/"], `<link rel="canonical" href="${CANONICAL}/"`),
          "/pt-br: the canonical": has(
            answers["/pt-br"],
            `<link rel="canonical" href="${CANONICAL}/pt-br"`
          ),
          "/: a meta robots": !has(answers["/"], 'name="robots"'),
          "/pt-br: a meta robots": !has(answers["/pt-br"], 'name="robots"'),
          "/missing: no meta robots": has(
            answers["/missing"],
            '<meta name="robots" content="noindex">'
          ),
          "robots.txt: its status": robots.status === 200,
          "robots.txt: its rule": has(robots, production ? "Allow: /" : "Disallow: /"),
          "robots.txt: its sitemap": production
            ? has(robots, `Sitemap: ${CANONICAL}/sitemap-index.xml`)
            : !has(robots, "Sitemap:"),
          "sitemap-0.xml: its status": sitemap.status === (production ? 200 : 404),
        }
        const problems = [
          ...answerProblems(answers, dist, expected, { version, indexed: production }),
          ...once,
          ...Object.entries(checks).flatMap(([name, holds]) => (holds ? [] : [name])),
        ]
        wrong.push(...problems.map((problem) => `${mode} ${problem}`))
      }
      assert.deepEqual(wrong, [])

      const invalidCases: [Record<string, string | undefined>, RegExp][] = [
        [
          { PORTFOLIO_RUNTIME_ENV: "production", DEPLOYMENT_ENVIRONMENT: "staging" },
          /DEPLOYMENT_ENVIRONMENT/,
        ],
        [
          { PORTFOLIO_RUNTIME_ENV: "production", DEPLOYMENT_ENVIRONMENT: "preview" },
          /DEPLOYMENT_ENVIRONMENT/,
        ],
        [
          {
            PORTFOLIO_RUNTIME_ENV: "production",
            DEPLOYMENT_ENVIRONMENT: "production",
            NODE_ENV: "test",
          },
          /NODE_ENV/,
        ],
        [
          {
            PORTFOLIO_RUNTIME_ENV: "production",
            DEPLOYMENT_ENVIRONMENT: "production",
            PUBLIC_ORIGIN: undefined,
          },
          /PUBLIC_ORIGIN/,
        ],
        [
          {
            PORTFOLIO_RUNTIME_ENV: "production",
            DEPLOYMENT_ENVIRONMENT: "production",
            PUBLIC_ORIGIN: "https://evil.example",
          },
          /PUBLIC_ORIGIN/,
        ],
      ]
      for (const [overrides, expected] of invalidCases) {
        const env: Record<string, string | undefined> = {
          PORTFOLIO_RUNTIME_ENV: "production",
          DEPLOYMENT_ENVIRONMENT: "production",
          SERVICE_VERSION: descriptor.version,
          SERVICE_COMMIT_SHA: descriptor.commit,
          PUBLIC_ORIGIN: descriptor.publicOrigin,
          WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
          ...overrides,
        }
        const args = [
          "run",
          "--rm",
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--network",
          "none",
          "--tmpfs",
          "/run/portfolio/web:rw,mode=0770,uid=10001,gid=10001",
        ]
        for (const [key, value] of Object.entries(env)) {
          if (value !== undefined) args.push("-e", `${key}=${value}`)
        }
        args.push(built.web.ref)
        const result = docker(args, { allowFailure: true })
        assert.notEqual(result.status, 0, `invalid ${JSON.stringify(overrides)} must fail`)
        assert.match(result.stderr, expected)
        assert.doesNotMatch(result.stderr, /evil\.example/)
      }
    })

    it("T27: drains in-flight API, worker and RUM gateway work once with repeated signals inside service ceilings", async () => {
      pullPinned(POSTGRES_IMAGE)
      pullPinned(NODE_IMAGE)
      const network = uniqueName("net")
      docker(["network", "create", network])
      NETWORKS.push(network)
      const pgPassword = randomBytes(16).toString("hex")
      const pgName = uniqueName("pg")
      CONTAINERS.push(pgName)
      docker([
        "run",
        "-d",
        "--name",
        pgName,
        "--network",
        network,
        "--network-alias",
        "postgres",
        "-e",
        `POSTGRES_PASSWORD=${pgPassword}`,
        "-e",
        "POSTGRES_DB=portfolio",
        POSTGRES_IMAGE,
      ])
      await waitFor(
        () => {
          const ready = docker(
            ["exec", pgName, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"],
            {
              allowFailure: true,
            }
          )
          return ready.status === 0 ? true : undefined
        },
        30_000,
        "postgres"
      )
      const psql = (sql: string): string =>
        docker([
          "exec",
          pgName,
          "psql",
          "-U",
          "postgres",
          "-d",
          "portfolio",
          "-tAc",
          sql,
        ]).stdout.trim()
      const runOnce = (
        image: string,
        entry: string,
        env: Record<string, string>,
        args: string[] = []
      ): string => {
        const command = ["run", "--rm", "--read-only", "--cap-drop", "ALL"]
        command.push("--security-opt", "no-new-privileges", "--network", network)
        for (const [key, value] of Object.entries(env)) command.push("-e", `${key}=${value}`)
        command.push("--entrypoint", "node", image, entry, ...args)
        return docker(command).stdout
      }
      const migratePassword = randomBytes(16).toString("hex")
      const apiPassword = randomBytes(16).toString("hex")
      const workerPassword = randomBytes(16).toString("hex")
      const backupPassword = randomBytes(16).toString("hex")
      const migrationUrl = `postgres://portfolio_migration:${migratePassword}@postgres:5432/portfolio`
      const apiUrl = `postgres://portfolio_api:${apiPassword}@postgres:5432/portfolio`
      const workerUrl = `postgres://portfolio_worker:${workerPassword}@postgres:5432/portfolio`
      const provision = runOnce(
        built.api.ref,
        "node_modules/@portfolio/db/dist/cli/provision-roles.js",
        {
          DATABASE_ADMIN_URL: `postgres://postgres:${pgPassword}@postgres:5432/portfolio`,
          PORTFOLIO_MIGRATION_PASSWORD: migratePassword,
          PORTFOLIO_API_PASSWORD: apiPassword,
          PORTFOLIO_WORKER_PASSWORD: workerPassword,
          PORTFOLIO_BACKUP_PASSWORD: backupPassword,
        }
      )
      assert.match(provision, /PostgreSQL roles provisioned/)
      const migrate = runOnce(built.api.ref, "node_modules/@portfolio/db/dist/cli/migrate.js", {
        DATABASE_URL: migrationUrl,
      })
      assert.equal(migrate, "Migrations applied.\n")
      const bootstrap = runOnce(
        built.api.ref,
        "node_modules/@portfolio/db/dist/cli/bootstrap-owner.js",
        { DATABASE_URL: migrationUrl, PORTFOLIO_ORGANIZATION_ID: ORG_ID },
        [
          "--email",
          "owner@example.com",
          "--name",
          "Example Owner",
          "--organization-name",
          "Example Organization",
        ]
      )
      assert.match(bootstrap, /owner grant created/)

      const startService = (
        image: string,
        name: string,
        tmpfs: string,
        env: Record<string, string>
      ): void => {
        const command = [
          "run",
          "-d",
          "--name",
          name,
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--network",
          network,
          "--tmpfs",
          tmpfs,
        ]
        for (const [key, value] of Object.entries(env)) command.push("-e", `${key}=${value}`)
        command.push(image)
        docker(command)
        CONTAINERS.push(name)
      }
      const logsOf = (name: string): string => {
        const result = docker(["logs", name], { allowFailure: true })
        return result.stdout + result.stderr
      }
      const collectChild = (child: ReturnType<typeof spawnDocker>) => {
        let stdout = ""
        let stderr = ""
        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
        const done = once(child, "close").then(([code]) => ({
          code: code as number | null,
          stdout,
          stderr,
        }))
        return { child, done }
      }
      const waitExit = async (name: string, timeoutMs: number): Promise<number> =>
        waitFor(
          async () => {
            const state = first(
              dockerJson<{ State: { Running: boolean; ExitCode: number } }[]>(["inspect", name])
            ).State
            return state.Running ? undefined : state.ExitCode
          },
          timeoutMs,
          `${name} exit`
        )
      const lockTable = async (table: string): Promise<{ release: () => Promise<void> }> => {
        const child = spawnDocker(
          ["exec", "-i", pgName, "psql", "-X", "-q", "-U", "postgres", "-d", "portfolio"],
          { stdin: true }
        )
        const captured = collectChild(child)
        captured.child.stdin?.write(`BEGIN;\nLOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE;\n`)
        const relation = table.slice(table.lastIndexOf(".") + 1)
        await waitFor(
          async () => {
            const count = psql(
              `select count(*) from pg_locks l join pg_class c on c.oid = l.relation where c.relname = '${relation}' and l.mode = 'AccessExclusiveLock' and l.granted`
            )
            return count !== "0" ? true : undefined
          },
          5_000,
          `lock ${table}`
        )
        return {
          release: async () => {
            captured.child.stdin?.end("COMMIT;\n\\q\n")
            const done = await captured.done
            assert.equal(done.code, 0, done.stderr)
          },
        }
      }

      // API: a request blocked inside a transaction completes once during the drain.
      const apiName = uniqueName("api")
      const apiSecret = (label: string) => `${label}-${"x".repeat(32)}`
      const apiEnv: Record<string, string> = {
        PORTFOLIO_RUNTIME_ENV: "production",
        DEPLOYMENT_ENVIRONMENT: "production",
        SERVICE_VERSION: descriptor.version,
        SERVICE_COMMIT_SHA: descriptor.commit,
        DATABASE_URL: apiUrl,
        PORTFOLIO_ORGANIZATION_ID: ORG_ID,
        API_SOCKET_PATH: "/run/portfolio/api/a.sock",
        PUBLIC_ORIGIN: CANONICAL,
        BETTER_AUTH_URL: CANONICAL,
        WEB_ORIGINS: CANONICAL,
        OPERATION_HASH_SECRET: apiSecret("operation"),
        BETTER_AUTH_SECRET: apiSecret("auth"),
        CONTACT_RATE_LIMIT_SECRET: apiSecret("rate"),
        GITHUB_CLIENT_ID: "github-client",
        GITHUB_CLIENT_SECRET: "github-secret",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
        SHUTDOWN_TIMEOUT_MS: "4000",
      }
      startService(
        built.api.ref,
        apiName,
        "/run/portfolio/api:rw,mode=0770,uid=10002,gid=10002",
        apiEnv
      )
      await waitFor(
        () => {
          const running = docker(["inspect", "-f", "{{.State.Running}}", apiName]).stdout.trim()
          if (running !== "true") throw fatalProbeError(`API exited early: ${logsOf(apiName)}`)
          const reply = JSON.parse(
            docker([
              "exec",
              apiName,
              "node",
              "--input-type=module",
              "-e",
              socketRequestScript({ socket: "/run/portfolio/api/a.sock", path: "/health/ready" }),
            ]).stdout
          ) as { status: number }
          return reply.status === 200 ? reply : undefined
        },
        20_000,
        "API readiness"
      )
      const apiLock = await lockTable("app.contact_message")
      const apiRequest = collectChild(
        spawnDocker([
          "exec",
          apiName,
          "node",
          "--input-type=module",
          "-e",
          socketRequestScript({
            socket: "/run/portfolio/api/a.sock",
            method: "POST",
            path: "/v1/contact-messages",
            headers: {
              "content-type": "application/json",
              "idempotency-key": "0190d5a0-0000-7000-8000-00000000e101",
              "x-forwarded-for": "127.0.0.1",
            },
            bodyBase64: Buffer.from(
              JSON.stringify({
                name: "Draining API Person",
                email: "draining-api@example.com",
                message: "In-flight API request during image drain.",
                locale: "en",
              })
            ).toString("base64"),
          }),
        ])
      )
      let apiRequestFinished = false
      void apiRequest.done.then(
        () => (apiRequestFinished = true),
        () => (apiRequestFinished = true)
      )
      try {
        await waitFor(
          async () => {
            if (apiRequestFinished) {
              const done = await apiRequest.done
              throw fatalProbeError(
                `API request returned before draining: code=${done.code} stdout=${done.stdout} stderr=${done.stderr} logs=${logsOf(apiName)}`
              )
            }
            const blocked = psql(
              "select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock' and query like '%contact_message%'"
            )
            return blocked !== "0" ? true : undefined
          },
          5_000,
          "API request blocked on the table"
        )
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; activity=${psql("select pid, state, wait_event_type, left(query, 80) from pg_stat_activity where datname = current_database()")}; logs=${logsOf(apiName)}`,
          { cause: error }
        )
      }
      const apiSignaled = Date.now()
      try {
        docker(["kill", "-s", "SIGTERM", apiName])
        await new Promise((resolveWait) => setTimeout(resolveWait, 100))
        docker(["kill", "-s", "SIGTERM", apiName])
        await new Promise((resolveWait) => setTimeout(resolveWait, 100))
        docker(["kill", "-s", "SIGINT", apiName])
        await waitFor(
          () => {
            const probe = docker(
              [
                "exec",
                apiName,
                "node",
                "--input-type=module",
                "-e",
                socketRequestScript({ socket: "/run/portfolio/api/a.sock", path: "/health/live" }),
              ],
              { allowFailure: true }
            )
            return probe.status !== 0 && /ECONNREFUSED|ENOENT/.test(probe.stderr) ? true : undefined
          },
          1_500,
          "API refusing new traffic during drain"
        )
      } finally {
        await apiLock.release()
      }
      const apiReply = await apiRequest.done
      assert.equal(apiReply.code, 0, apiReply.stderr)
      const apiBody = JSON.parse(apiReply.stdout) as { status: number }
      assert.equal(apiBody.status, 202)
      assert.equal(await waitExit(apiName, 6_000), 0)
      assert.ok(Date.now() - apiSignaled < 4_000, "API must leave inside SHUTDOWN_TIMEOUT_MS")
      assert.equal(
        psql("select count(*) from app.contact_message where name = 'Draining API Person'"),
        "1"
      )
      assert.doesNotMatch(logsOf(apiName), /API shutdown failed|uncaughtException/)

      // Worker: a notification job already acquired finishes once during repeated signals.
      const workerEnv: Record<string, string> = {
        PORTFOLIO_RUNTIME_ENV: "production",
        DEPLOYMENT_ENVIRONMENT: "production",
        SERVICE_VERSION: descriptor.version,
        SERVICE_COMMIT_SHA: descriptor.commit,
        DATABASE_URL: workerUrl,
        WORKER_BACKGROUND: "true",
        WORKER_CONCURRENCY: "2",
        WORKER_HEALTH_HOST: "127.0.0.1",
        WORKER_HEALTH_PORT: "9464",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
        SHUTDOWN_TIMEOUT_MS: "12500",
      }
      const workerLock = await lockTable("app.contact_notification")
      const workerName = uniqueName("worker")
      startService(built.worker.ref, workerName, "/tmp:rw,mode=1777,uid=10003,gid=10003", workerEnv)
      await waitFor(
        async () => {
          const running = docker(["inspect", "-f", "{{.State.Running}}", workerName]).stdout.trim()
          if (running !== "true")
            throw fatalProbeError(`Worker exited early: ${logsOf(workerName)}`)
          const blocked = psql(
            "select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock' and query like '%contact_notification%'"
          )
          return blocked !== "0" ? true : undefined
        },
        20_000,
        "worker job blocked on notification table"
      )
      const queuedMessageId = "0190d5a0-0000-7000-8000-00000000e202"
      const workerSignaled = Date.now()
      try {
        docker(["kill", "-s", "SIGTERM", workerName])
        await new Promise((resolveWait) => setTimeout(resolveWait, 100))
        docker(["kill", "-s", "SIGTERM", workerName])
        await new Promise((resolveWait) => setTimeout(resolveWait, 100))
        docker(["kill", "-s", "SIGINT", workerName])
        const queuedEventId = "0190d5a0-0000-7000-8000-00000000e203"
        psql(
          `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at) values ('${ORG_ID}', '${queuedMessageId}', 'en', 'Queued During Drain', 'queued@example.com', 'Queued during drain.', now())`
        )
        psql(
          `insert into pgboss.job (name, data) values ('contact.notify', '${JSON.stringify({
            eventId: queuedEventId,
            organizationId: ORG_ID,
            messageId: queuedMessageId,
            traceparent: null,
          })}'::jsonb)`
        )
        // pg-boss polls every 2 s by default; wait past a full poll interval so a worker that
        // kept acquiring jobs during drain would move this job to active/completed here.
        await new Promise((resolveWait) => setTimeout(resolveWait, 2_500))
        assert.equal(
          psql(
            `select state::text from pgboss.job where name = 'contact.notify' and data->>'messageId' = '${queuedMessageId}'`
          ),
          "created"
        )
      } finally {
        await workerLock.release()
      }
      assert.equal(await waitExit(workerName, 13_000), 0)
      assert.equal(
        psql(
          `select state::text from pgboss.job where name = 'contact.notify' and data->>'messageId' = '${queuedMessageId}'`
        ),
        "created"
      )
      assert.equal(
        psql(
          `select count(*) from app.contact_notification where message_id = '${queuedMessageId}'`
        ),
        "0"
      )
      assert.ok(Date.now() - workerSignaled < 12_500, "worker must leave inside its ceiling")
      await waitFor(
        async () =>
          psql(
            "select count(*) from app.contact_notification n join app.contact_message m on m.id = n.message_id where m.name = 'Draining API Person'"
          ) === "1"
            ? true
            : undefined,
        10_000,
        "contact notification written once"
      )
      assert.equal(
        psql(
          "select count(*) from app.contact_notification n join app.contact_message m on m.id = n.message_id where m.name = 'Draining API Person'"
        ),
        "1"
      )
      assert.doesNotMatch(logsOf(workerName), /Worker shutdown failed|uncaughtException/)

      // RUM gateway: a validated batch is in flight to a slow collector when signals repeat.
      const collectorName = uniqueName("collector")
      const collectorScript = `
import http from "node:http"
const server = http.createServer((req, res) => {
  const chunks = []
  req.on("data", (chunk) => chunks.push(chunk))
  req.on("end", () => {
    const text = Buffer.concat(chunks).toString("utf8")
    const rum = req.url === "/v1/traces" && text.includes("portfolio-web")
    if (rum) console.log("RUM_FORWARDED")
    else console.log("OTEL " + req.url)
    const respond = () => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{}")
    }
    if (rum) setTimeout(respond, 700)
    else respond()
  })
})
server.listen(4318, "0.0.0.0", () => console.log("COLLECTOR_READY"))
`
      docker([
        "run",
        "-d",
        "--name",
        collectorName,
        "--network",
        network,
        "--network-alias",
        "collector",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--tmpfs",
        "/tmp:rw,mode=1777",
        "-e",
        "NODE_DISABLE_COMPILE_CACHE=1",
        "--entrypoint",
        "node",
        NODE_IMAGE,
        "--input-type=module",
        "-e",
        collectorScript,
      ])
      CONTAINERS.push(collectorName)
      await waitFor(
        () => (logsOf(collectorName).includes("COLLECTOR_READY") ? true : undefined),
        10_000,
        "fake collector"
      )
      const gatewayName = uniqueName("rum")
      const gatewayEnv: Record<string, string> = {
        PORTFOLIO_RUNTIME_ENV: "production",
        DEPLOYMENT_ENVIRONMENT: "production",
        SERVICE_VERSION: descriptor.version,
        SERVICE_COMMIT_SHA: descriptor.commit,
        WEB_ORIGINS: CANONICAL,
        RUM_GATEWAY_SOCKET_PATH: "/run/portfolio/rum/a.sock",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
        SHUTDOWN_TIMEOUT_MS: "4000",
        RUM_SAMPLE_RATIO: "1",
      }
      startService(
        built["rum-gateway"].ref,
        gatewayName,
        "/run/portfolio/rum:rw,mode=0770,uid=10004,gid=10004",
        gatewayEnv
      )
      await waitFor(
        () => {
          const running = docker(["inspect", "-f", "{{.State.Running}}", gatewayName]).stdout.trim()
          if (running !== "true")
            throw fatalProbeError(`Gateway exited early: ${logsOf(gatewayName)}`)
          const reply = JSON.parse(
            docker([
              "exec",
              gatewayName,
              "node",
              "--input-type=module",
              "-e",
              socketRequestScript({ socket: "/run/portfolio/rum/a.sock", path: "/health/ready" }),
            ]).stdout
          ) as { status: number }
          return reply.status === 200 ? reply : undefined
        },
        20_000,
        "gateway readiness"
      )
      const nowNs = BigInt(Date.now()) * 1_000_000n
      const rumPayload = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "portfolio-web" } },
                { key: "service.version", value: { stringValue: descriptor.version } },
                { key: "service.instance.id", value: { stringValue: "b".repeat(32) } },
                { key: "vcs.revision", value: { stringValue: descriptor.commit } },
              ],
            },
            scopeSpans: [
              {
                scope: { name: "portfolio.web.rum", version: "1" },
                spans: [
                  {
                    traceId: "c".repeat(32),
                    spanId: "d".repeat(16),
                    name: "web_vitals",
                    kind: 1,
                    startTimeUnixNano: (nowNs - 100_000_000n).toString(),
                    endTimeUnixNano: nowNs.toString(),
                    attributes: [
                      { key: "page.route", value: { stringValue: "home_en" } },
                      { key: "web_vital.name", value: { stringValue: "LCP" } },
                      { key: "web_vital.value", value: { doubleValue: 1234.5 } },
                      { key: "web_vital.rating", value: { stringValue: "good" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }
      const gatewayRequest = collectChild(
        spawnDocker([
          "exec",
          gatewayName,
          "node",
          "--input-type=module",
          "-e",
          socketRequestScript({
            socket: "/run/portfolio/rum/a.sock",
            method: "POST",
            path: "/rum/v1/traces",
            headers: {
              "content-type": "application/json",
              host: "localhost",
              origin: CANONICAL,
            },
            bodyBase64: Buffer.from(JSON.stringify(rumPayload)).toString("base64"),
          }),
        ])
      )
      await waitFor(
        () => (logsOf(collectorName).includes("RUM_FORWARDED") ? true : undefined),
        5_000,
        "RUM batch to reach the collector"
      )
      const gatewaySignaled = Date.now()
      docker(["kill", "-s", "SIGTERM", gatewayName])
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
      docker(["kill", "-s", "SIGTERM", gatewayName])
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
      docker(["kill", "-s", "SIGINT", gatewayName])
      await waitFor(
        () => {
          const probe = docker(
            [
              "exec",
              gatewayName,
              "node",
              "--input-type=module",
              "-e",
              socketRequestScript({ socket: "/run/portfolio/rum/a.sock", path: "/health/live" }),
            ],
            { allowFailure: true }
          )
          return probe.status !== 0 && /ECONNREFUSED|ENOENT/.test(probe.stderr) ? true : undefined
        },
        1_500,
        "gateway refusing new traffic during drain"
      )
      const gatewayReply = await gatewayRequest.done
      assert.equal(gatewayReply.code, 0, gatewayReply.stderr)
      const gatewayBody = JSON.parse(gatewayReply.stdout) as { status: number; bodyBase64: string }
      assert.equal(gatewayBody.status, 200)
      assert.equal(Buffer.from(gatewayBody.bodyBase64, "base64").toString("utf8"), "{}")
      assert.equal(await waitExit(gatewayName, 5_000), 0)
      assert.ok(
        Date.now() - gatewaySignaled < 4_000,
        "gateway must leave inside SHUTDOWN_TIMEOUT_MS"
      )
      assert.equal(logsOf(collectorName).split("RUM_FORWARDED").length - 1, 1)
      assert.doesNotMatch(logsOf(gatewayName), /RUM gateway shutdown failed|uncaughtException/)
    })
  }
)

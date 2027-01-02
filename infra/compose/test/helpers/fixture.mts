// Shared helpers for the Compose integration tests. They use only disposable projects/networks
// built from the versioned production Compose definitions; no host firewall/systemd is touched.
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import {
  readReleaseDescriptor,
  type ReleaseDescriptor,
} from "../../../../scripts/release-descriptor.mts"
import { checkoutContentSha256, checkoutSeoSha256 } from "../../../../scripts/release-content.mts"
import { TEST_CONTENT_IMAGE } from "../../../deploy/image-content.mts"

export const dockerContext = (): string => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (!context) {
    throw new Error("Set PORTFOLIO_DOCKER_CONTEXT to run Compose integration tests.")
  }
  return context
}

export const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env = { ...process.env, ...extra }
  delete env.DOCKER_HOST
  return env
}

export const docker = (
  args: readonly string[],
  options: { allowFailure?: boolean; env?: NodeJS.ProcessEnv; timeout?: number } = {}
): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync("docker", ["--context", dockerContext(), ...args], {
    encoding: "utf8",
    env: cleanEnv(options.env),
    timeout: options.timeout ?? 180_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(
      `docker ${args.join(" ")} failed (${result.status}):\n${result.stderr}\n${result.stdout}`
    )
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

export const dockerText = (args: readonly string[], env?: NodeJS.ProcessEnv): string =>
  docker(args, { env }).stdout.trim()

// Test-only bind-mount owner: rootless containers map uid 0 to the host user, while rootful
// containers need the runner UID/GID to match files created by the test without capabilities.
export const bindMountUser = (): string => {
  const options = dockerText(["info", "--format", "{{json .SecurityOptions}}"])
  const rootless = options.includes("rootless")
  if (rootless) return "0:0"
  return `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`
}

export const compose = (
  file: string,
  project: string,
  args: readonly string[],
  options: { allowFailure?: boolean; env?: NodeJS.ProcessEnv; timeout?: number } = {}
) =>
  docker(
    [
      "compose",
      "--project-name",
      project,
      "--project-directory",
      dirname(file),
      "-f",
      file,
      ...args,
    ],
    options
  )

export const uniqueName = (purpose: string): string =>
  `portfolio-p3m-${purpose}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`

export const waitFor = async <T,>(
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 20_000,
  label = "condition"
): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await Promise.resolve()
      .then(probe)
      .catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

// Subnets of the disposable networks, all free in this Docker: the ones of production may belong to
// another stack of the same machine, or to production itself.
const freeSubnets = (count: number): string[] => {
  const ids = docker(["network", "ls", "--quiet"]).stdout.split("\n").filter(Boolean)
  // A network may disappear between the two commands.
  const inspected = docker(
    ["network", "inspect", "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}", ...ids],
    { allowFailure: true }
  ).stdout
  const used = inspected.split(/\s+/).filter(Boolean)
  const free = new Set<string>()
  while (free.size < count) {
    const prefix = `10.${64 + Math.floor(Math.random() * 64)}.${Math.floor(Math.random() * 256)}`
    // Docker gives /16 or smaller networks out of 10.0.0.0/8, so the first two octets decide.
    if (!used.some((subnet) => subnet.startsWith(`${prefix.split(".", 2).join(".")}.`))) {
      free.add(`${prefix}.0/24`)
    }
  }
  return [...free]
}

// The validator compares the subnets of production with the firewall; here only the rest matters.
export const useFreeSubnets = (networks: Record<string, unknown> = {}): void => {
  const definitions = Object.values(networks) as { ipam?: unknown }[]
  const subnets = freeSubnets(definitions.length)
  for (const [index, network] of definitions.entries()) {
    network.ipam = { config: [{ subnet: subnets[index] }] }
  }
}

export const sandbox = (purpose: string): string =>
  mkdtempSync(join(tmpdir(), `portfolio-${purpose}-`))

export type FixtureDocument = {
  name: string
  services: Record<string, Record<string, unknown>>
  networks?: Record<string, unknown>
  volumes?: Record<string, unknown>
}

export const writeComposeFixture = (directory: string, document: FixtureDocument): string => {
  const file = join(directory, "compose.yml")
  writeFileSync(file, JSON.stringify(document, null, 2))
  return file
}

export const readFixtureFile = (path: string): string => readFileSync(path, "utf8")

export const removeDirectory = (path: string): void =>
  rmSync(path, { recursive: true, force: true })

export const makeDirectory = (path: string): string => {
  mkdirSync(path, { recursive: true })
  return path
}

export const ROOT = resolve(import.meta.dirname, "../../../..")
const FIXTURE_COMMIT = "a".repeat(40)
const FIXTURE_CREATED_AT = "2026-12-24T12:00:00Z"
const FIXTURE_CI_RUN_REF = "github-actions:alfredo-petri/portfolio:local:attempt-1"

/** The folders that only the image with test content is built from, each by a context of its own. */
type TestFiles = { testContent?: string; testSeo?: string }
/** `args` takes the place of the ones of the build, for what has to refuse them. */
type BakeOptions = TestFiles & { args?: Record<string, string> }
type BakeTarget = {
  context: string
  dockerfile: string
  target: string
  tags: string[]
  contexts?: Record<string, string>
  args: Record<string, string>
}

// What Bake receives, by target and tag: one build of all of them, so that they share the common stages
// and run side by side, and the folders that it may read. A context that is not given is not replaced by
// anything: the build has to stop. The hashes of the checkout are only for the images of a release. The
// one with test content has no use for the ones of the content, and refuses the ones of the SEO texts.
export const bakeRequest = (
  images: Record<string, string>,
  { descriptor, digest }: { descriptor: ReleaseDescriptor; digest: string },
  { testContent, testSeo, args = {} }: BakeOptions = {},
  checkout: () => Record<string, string> = () => ({
    WEB_CONTENT_SHA256: checkoutContentSha256(ROOT),
    WEB_SEO_SHA256: checkoutSeoSha256(ROOT),
  })
): { definition: { target: Record<string, BakeTarget> }; reads: string[] } => {
  const contexts = {
    ...(testContent ? { "web-test-content": testContent } : {}),
    ...(testSeo ? { "web-test-seo": testSeo } : {}),
  }
  const folders = Object.values(contexts)
  const target = (name: string, tag: string): BakeTarget => ({
    context: ROOT,
    dockerfile: join(ROOT, "docker/Dockerfile"),
    target: name,
    tags: [tag],
    ...(name === TEST_CONTENT_IMAGE && folders.length > 0 ? { contexts } : {}),
    args: {
      SERVICE_VERSION: descriptor.version,
      SERVICE_COMMIT_SHA: descriptor.commit,
      PUBLIC_ORIGIN: descriptor.publicOrigin,
      DEPLOYMENT_ENVIRONMENT: descriptor.deploymentEnvironment,
      CREATED_AT: descriptor.createdAt,
      MIGRATIONS_HASH: descriptor.migrationsHash,
      CI_RUN_REF: descriptor.ciRunRef,
      DESCRIPTOR_SHA256: digest,
      ...(name === TEST_CONTENT_IMAGE ? {} : checkout()),
      ...args,
    },
  })
  const targets = Object.entries(images).map(([name, tag]) => [name, target(name, tag)] as const)
  return {
    definition: { target: Object.fromEntries(targets) },
    reads: [ROOT, ...folders],
  }
}

// Builds targets of the versioned Dockerfile with a fixture descriptor, by target and tag; the
// descriptor file is restored/removed after the build. Only the target with test content takes the
// contexts of its files, each one only when it is given. `descriptorText` gives them the descriptor
// of other images, so that all of them say the same release.
export const buildReleaseImages = (
  images: Record<string, string>,
  { descriptorText: given, ...options }: BakeOptions & { descriptorText?: string } = {}
): void => {
  const temporary = sandbox("descriptor")
  const descriptorPath = join(temporary, "release-descriptor.json")
  const buildDescriptorPath = join(ROOT, "release-descriptor.json")
  const previous = existsSync(buildDescriptorPath) ? readFileSync(buildDescriptorPath) : undefined
  try {
    if (given === undefined) {
      const generate = spawnSync(
        process.execPath,
        [
          join(ROOT, "scripts/release-descriptor.mts"),
          "generate",
          "--out",
          descriptorPath,
          "--version",
          JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version as string,
          "--commit",
          FIXTURE_COMMIT,
          "--created-at",
          FIXTURE_CREATED_AT,
          "--ci-run-ref",
          FIXTURE_CI_RUN_REF,
        ],
        { cwd: ROOT, encoding: "utf8", env: cleanEnv() }
      )
      if (generate.status !== 0) throw new Error(`descriptor generate failed: ${generate.stderr}`)
    } else writeFileSync(descriptorPath, given)
    const { descriptor, text: descriptorText, digest } = readReleaseDescriptor(descriptorPath)
    writeFileSync(buildDescriptorPath, descriptorText)
    const { definition, reads } = bakeRequest(images, { descriptor, digest }, options)
    const bakeFile = join(temporary, "docker-bake.json")
    writeFileSync(bakeFile, JSON.stringify(definition))
    docker(
      [
        ...["buildx", "bake", "--load", "--file", bakeFile],
        ...reads.flatMap((path) => ["--allow", `fs.read=${path}`]),
        ...Object.keys(images),
      ],
      { timeout: 900_000 }
    )
  } finally {
    if (previous) writeFileSync(buildDescriptorPath, previous)
    else rmSync(buildDescriptorPath, { force: true })
    removeDirectory(temporary)
  }
}

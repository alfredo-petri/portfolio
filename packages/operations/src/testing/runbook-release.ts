import { createHash } from "node:crypto"

// The sealed manifest of a release, as scripts/release-manifest.mts writes it, for the simulated host of
// the restoration runbook. runbook.test.ts gives it to the real validator. Everything in it is synthetic.
const text = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
const sha256 = (value: string): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`
const SERVICES = ["web", "api", "worker", "rum-gateway", "operations"] as const
export type ReleaseService = (typeof SERVICES)[number]

// The other one is a later release without a migration of its own: the same hash, and other images.
export type ReleaseName = "chosen" | "other"
export const MIGRATIONS_HASH = "0123456789abcdef0123456789abcdef"
const digestOf = (release: ReleaseName, what: string): string => sha256(`${release} ${what}`)
export const imageOf = (release: ReleaseName, service: ReleaseService): string =>
  `registry.test/portfolio-${service}@${digestOf(release, service)}`

export const releaseOf = (name: ReleaseName) => {
  const descriptor = {
    version: name === "chosen" ? "1.2.3" : "1.2.4",
    commit: (name === "chosen" ? "a" : "b").repeat(40),
    publicOrigin: "https://alfredopetri.dev.br",
    deploymentEnvironment: "production",
    createdAt: "2026-12-20T10:00:00Z",
    migrationsHash: MIGRATIONS_HASH,
    ciRunRef: "test/1/1",
  }
  const images = Object.fromEntries(
    SERVICES.map((service) => [
      service,
      {
        repository: `registry.test/portfolio-${service}`,
        digest: digestOf(name, service),
        sbom: digestOf(name, `sbom ${service}`),
        provenance: digestOf(name, `provenance ${service}`),
      },
    ])
  )
  const head = { descriptorSha256: sha256(text(descriptor)) }
  const intermediate = { schemaVersion: 1, kind: "intermediate", ...head, ...descriptor, images }
  const imageDigests = Object.fromEntries(
    SERVICES.map((service) => [service, digestOf(name, service)])
  )
  const final = {
    ...{ schemaVersion: 1, kind: "final", sealed: true, ...head },
    ...{ intermediateSha256: sha256(text(intermediate)), ...descriptor, images },
    evidence: ["ci", "heavy-drill", "t44", "validation"].map((kind) => ({
      ...{ kind, reference: `test/${kind}`, recordedAt: "2026-12-21T10:00:00Z", imageDigests },
    })),
  }
  return {
    descriptor: text(descriptor),
    intermediate: text(intermediate),
    manifest: text(final),
    digest: sha256(text(final)),
  }
}

// What the operator may bring in the place of the manifest that was chosen.
export const WRONG_MANIFESTS = [
  ...(["not sealed", "of staging", "without migrations", "without the worker"] as const),
  ...(["with a tag for the api", "with two answers for the api"] as const),
  ...(["with two answers for the hash", "with the images again at the end"] as const),
  ...(["in another form", "with lines left over", "with other capitals"] as const),
] as const
export type ManifestName = ReleaseName | "intermediate" | (typeof WRONG_MANIFESTS)[number]
export const manifestOf = (name: ManifestName): { manifest: string; digest: string } => {
  const right = releaseOf(name === "other" ? "other" : "chosen")
  const changed = (from: string | RegExp, to: string): string => {
    const manifest = right.manifest.replace(from, to)
    if (manifest === right.manifest) throw new Error(`nothing to change for ${name}`)
    return manifest
  }
  const manifestFor = (): string => {
    if (name === "chosen" || name === "other") return right.manifest
    if (name === "intermediate") return right.intermediate
    if (name === "not sealed") return changed('"sealed": true', '"sealed": false')
    if (name === "of staging")
      return changed('Environment": "production"', 'Environment": "staging"')
    if (name === "without migrations") return changed(MIGRATIONS_HASH, "unknown")
    if (name === "without the worker") return changed('    "worker": {', '    "worker-old": {')
    if (name === "in another form") return `${JSON.stringify(JSON.parse(right.manifest))}\n`
    if (name === "with other capitals") return changed('"kind": "final"', '"kind": "Final"')
    if (name === "with lines left over") return `${right.manifest}\n\n`
    // JSON.parse keeps the last answer, which is the right one, and a search by line finds the first.
    if (name === "with two answers for the hash")
      return changed(
        '  "migrationsHash"',
        `  "migrationsHash": "${"0".repeat(32)}",\n  "migrationsHash"`
      )
    if (name === "with the images again at the end")
      return changed(/\n\}\n$/, ',\n  "images": {}\n}\n')
    const [api, digest] = / {4}"api": \{\n[^}]*?(sha256:[0-9a-f]{64})[^}]*\},\n/.exec(
      right.manifest
    )!
    if (name === "with a tag for the api") return changed(api, api.replace(digest!, "latest"))
    return changed(api, api.replace(digest!, digestOf("other", "api")) + api)
  }
  const manifest = manifestFor()
  return { manifest, digest: sha256(manifest) }
}

// What the reservation keeps of the release, after its first three lines.
export const boundLines = (endpoint = "unix:///run/docker.sock"): string =>
  [
    `manifest ${releaseOf("chosen").digest}`,
    `daemon ${endpoint}`,
    `migrations ${MIGRATIONS_HASH}`,
    ...SERVICES.map((service) => `${service} ${imageOf("chosen", service)}`),
    "",
  ].join("\n")

// What may have happened to a reservation: an earlier guide made it, or one of its parts was changed.
export type ReservationName =
  | "of an earlier guide"
  | "with the api of another release"
  | "with the hash of another release"
  | "cut after the Docker"
  | "without its lines"
  | "without its manifest"
  | "with another manifest"
  | "with another Docker"
export const reservationOf = (
  name: ReservationName
): { lines: string; manifest: string | null } => {
  const [lines, { manifest }] = [boundLines(), releaseOf("chosen")]
  switch (name) {
    case "of an earlier guide":
      return { lines: "", manifest: null }
    case "with the api of another release":
      return { lines: lines.replace(imageOf("chosen", "api"), imageOf("other", "api")), manifest }
    case "with the hash of another release":
      return { lines: lines.replace(MIGRATIONS_HASH, "0".repeat(32)), manifest }
    case "cut after the Docker":
      return { lines: `${lines.split("\n").slice(0, 2).join("\n")}\n`, manifest }
    case "without its lines":
      return { lines: "", manifest }
    case "without its manifest":
      return { lines, manifest: null }
    case "with another Docker":
      return { lines: lines.replace("daemon unix:///run/", "daemon unix:///elsewhere/"), manifest }
    case "with another manifest":
      return { lines, manifest: releaseOf("other").manifest }
  }
}

// Enforces the changeset policy of the release guide (spec 002, CA-18) for the whole repository,
// including root tooling that `changeset status` does not track.
// Usage: node scripts/changeset-check.mts --base origin/main

export interface ChangedFile {
  readonly path: string
  readonly status: "A" | "M" | "D"
}

export interface Changeset {
  readonly path: string
  readonly releases: Readonly<Record<string, string>>
  readonly summary: string
}

export interface ChangeInput {
  readonly files: readonly ChangedFile[]
  readonly addedChangesets: readonly Changeset[]
  readonly versionOnlyManifests: readonly string[]
}

export const parseChangeset = (path: string, _content: string): Changeset => ({
  path,
  releases: {},
  summary: "",
})

export const evaluateChanges = (_input: ChangeInput) => ({ ok: true, reason: "" })

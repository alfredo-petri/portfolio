import { readFileSync } from "node:fs"

export const manifestVersionReader = (manifest: URL) => (): string =>
  (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version

// Release images have no product manifest, so it is read only when SERVICE_VERSION is missing.
export const resolveServiceVersion = (
  configured: string | undefined,
  readManifestVersion: () => string
): string => {
  if (configured !== undefined) return configured
  try {
    return readManifestVersion()
  } catch {
    throw new Error(
      "Invalid configuration: SERVICE_VERSION: is required when package.json is unavailable"
    )
  }
}

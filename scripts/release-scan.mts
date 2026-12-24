// Fixed vulnerability scanner invocation (Spec 004, 4.1/T03). HIGH and CRITICAL findings with an
// available fix fail the release build; tool and cache paths are explicit.
export const TRIVY_IMAGE =
  "aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36"

export const trivyImageArguments = (imageRef: string, cacheDir: string): string[] => [
  "image",
  "--image-src",
  "docker",
  "--cache-dir",
  cacheDir,
  "--severity",
  "HIGH,CRITICAL",
  "--ignore-unfixed",
  "--exit-code",
  "1",
  "--no-progress",
  "--scanners",
  "vuln",
  imageRef,
]

export type ScanCommandResult = {
  status: number | null
  stdout: string
  stderr: string
}

export type ScanRunner = (
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv }
) => ScanCommandResult

export const scanImage = async ({
  imageRef,
  cacheDir,
  socketPath,
  run,
}: {
  imageRef: string
  cacheDir: string
  socketPath: string
  run: ScanRunner
}): Promise<string[]> => {
  const args = [
    "run",
    "--rm",
    "-v",
    `${socketPath}:/var/run/docker.sock`,
    "-v",
    `${cacheDir}:/cache`,
    TRIVY_IMAGE,
    ...trivyImageArguments(imageRef, "/cache"),
  ]
  const result = run(args, {})
  if (result.status !== 0) {
    const summary = result.stdout
      .split(/\r?\n/)
      .filter((line) => /Total: |CVE-|FATAL|ERROR/.test(line))
      .slice(0, 8)
      .join("\n")
    throw new Error(
      `vulnerability scan failed for ${imageRef} (exit ${result.status}):\n${summary}\n${result.stderr}`
    )
  }
  return [result.stdout]
}

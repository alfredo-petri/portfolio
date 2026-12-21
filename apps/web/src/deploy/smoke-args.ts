export interface SmokeArgs {
  readonly base: string
  readonly expectedSha?: string
}

export const parseSmokeArgs = (argv: readonly string[]): SmokeArgs => {
  const [base = ""] = argv
  const shaIndex = argv.indexOf("--expect-sha")
  return { base, expectedSha: shaIndex >= 0 ? argv[shaIndex + 1] : undefined }
}

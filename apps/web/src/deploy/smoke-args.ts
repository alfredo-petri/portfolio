export interface SmokeArgs {
  readonly base: string
  readonly expectedSha?: string
}

const COMMIT_SHA = /^[0-9a-f]{40}$/
const FLAG = "--expect-sha"

const fail = (message: string): never => {
  throw new Error(`${message}\nUsage: smoke:redirects <base-url> [--expect-sha <40-char commit>]`)
}

/** Strictly validates the CLI of `smoke:redirects`; nothing is silently ignored. */
export const parseSmokeArgs = (argv: readonly string[]): SmokeArgs => {
  if (argv[0]?.startsWith("-")) fail("The base URL must come before options")
  const operands: string[] = []
  let expectedSha: string | undefined
  let seenFlag = false

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ""
    if (arg === FLAG) {
      if (seenFlag) fail(`${FLAG} was given more than once`)
      seenFlag = true
      const value = argv[++index]
      if (value === undefined || value === "") fail(`${FLAG} requires a commit value`)
      expectedSha = value
    } else if (arg.startsWith(`${FLAG}=`)) {
      if (seenFlag) fail(`${FLAG} was given more than once`)
      seenFlag = true
      const value = arg.slice(FLAG.length + 1)
      if (value === "") fail(`${FLAG} requires a commit value`)
      expectedSha = value
    } else if (arg.startsWith("-")) {
      return fail(`Unknown option ${arg}`)
    } else {
      operands.push(arg)
    }
  }

  const [rawBase, ...extra] = operands
  if (!rawBase) fail("Missing base URL")
  if (extra.length > 0) fail(`Unexpected argument ${extra[0]}`)

  let url: URL
  try {
    url = new URL(rawBase ?? "")
  } catch {
    return fail(`Invalid base URL ${rawBase}`)
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    fail(`Base URL must use http or https: ${rawBase}`)
  }
  if (expectedSha !== undefined && !COMMIT_SHA.test(expectedSha)) {
    fail(`${FLAG} must be a full 40-character lowercase hexadecimal commit, got "${expectedSha}"`)
  }

  const base = (rawBase ?? "").replace(/\/+$/, "")
  return expectedSha === undefined ? { base } : { base, expectedSha }
}

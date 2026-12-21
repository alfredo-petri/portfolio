// Usage: pnpm smoke:redirects <base-url> [--expect-sha <commit>]
// Checks the declared redirect chains over HTTP without following redirects (spec 002, CA-04).
// With --expect-sha, it first confirms that the HTML serves that commit in <meta name="version">.
import { deployedVersion, followHttpChain } from "../src/deploy/smoke.ts"
import { EXPECTED_CHAINS, type ExpectedHop } from "../src/i18n/legacy-redirect-chains.ts"

const OK_PATHS = ["/", "/pt-br", "/sitemap-index.xml"]

const [base] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"))
const shaIndex = process.argv.indexOf("--expect-sha")
const expectedSha = shaIndex >= 0 ? process.argv[shaIndex + 1] : undefined
if (!base) {
  console.error("Usage: smoke-redirects <base-url> [--expect-sha <commit>]")
  process.exit(2)
}

const fetcher = (input: URL) => fetch(input, { redirect: "manual" })

let failures = 0
const report = (ok: boolean, message: string) => {
  if (!ok) failures++
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`)
}

if (expectedSha) {
  const version = deployedVersion(await (await fetch(new URL("/", base))).text())
  report(version?.endsWith(`+${expectedSha}`) ?? false, `version ${version ?? "missing"}`)
}

const format = (hops: readonly ExpectedHop[]) =>
  hops.map(({ status, location }) => `${status} ${location}`).join(" -> ") || "no redirect"

for (const [path, expected] of EXPECTED_CHAINS) {
  const actual = await followHttpChain(fetcher, base, path)
  report(format(actual) === format(expected), `${path}: ${format(actual)}`)
}

for (const path of OK_PATHS) {
  const { status } = await fetcher(new URL(path, base))
  report(status === 200, `${path}: ${status}`)
}

process.exit(failures === 0 ? 0 : 1)

// Usage: pnpm smoke:redirects https://alfredopetri.dev.br
// Checks the declared redirect chains over HTTP without following redirects (spec 002, CA-04).
import { EXPECTED_CHAINS, type ExpectedHop } from "../src/i18n/legacy-redirect-chains.ts"

const OK_PATHS = ["/", "/pt-br", "/sitemap-index.xml"]
const MAX_HOPS = 5

const base = process.argv[2]
if (!base) {
  console.error("Usage: smoke-redirects <base-url>")
  process.exit(2)
}

const request = (path: string) => fetch(new URL(path, base), { redirect: "manual" })

const followChain = async (path: string): Promise<ExpectedHop[]> => {
  const hops: ExpectedHop[] = []
  let current = path
  for (let i = 0; i < MAX_HOPS; i++) {
    const response = await request(current)
    const location = response.headers.get("location")
    if (response.status < 300 || response.status >= 400 || !location) return hops
    const target = new URL(location, new URL(current, base))
    current = `${target.pathname}${target.search}`
    hops.push({ status: response.status, location: current })
  }
  return hops
}

let failures = 0
const report = (ok: boolean, message: string) => {
  if (!ok) failures++
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`)
}

for (const [path, expected] of EXPECTED_CHAINS) {
  const actual = await followChain(path)
  const format = (hops: readonly ExpectedHop[]) =>
    hops.map(({ status, location }) => `${status} ${location}`).join(" -> ") || "no redirect"
  report(format(actual) === format(expected), `${path}: ${format(actual)}`)
}

for (const path of OK_PATHS) {
  const { status } = await request(path)
  report(status === 200, `${path}: ${status}`)
}

process.exit(failures === 0 ? 0 : 1)

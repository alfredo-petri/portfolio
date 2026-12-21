import type { ExpectedHop } from "../i18n/legacy-redirect-chains.ts"

export type Fetcher = (input: URL) => Promise<Response>

const MAX_HOPS = 5

/**
 * Follows redirects one request at a time. Same-origin locations become `path?query`; a location
 * on another origin (for example the Vercel alias leaking through the domain proxy) keeps its full
 * URL, so it can never match a declared hop.
 */
export const followHttpChain = async (
  fetcher: Fetcher,
  base: string,
  path: string
): Promise<ExpectedHop[]> => {
  const origin = new URL(base).origin
  const hops: ExpectedHop[] = []
  let current = new URL(path, base)
  for (let i = 0; i < MAX_HOPS; i++) {
    const response = await fetcher(current)
    const location = response.headers.get("location")
    if (response.status < 300 || response.status >= 400 || !location) return hops
    const target = new URL(location, current)
    const sameOrigin = target.origin === origin
    hops.push({
      status: response.status,
      location: sameOrigin ? `${target.pathname}${target.search}` : target.href,
    })
    if (!sameOrigin) return hops
    current = target
  }
  return hops
}

export const deployedVersion = (html: string): string | undefined =>
  /<meta\s+name="version"\s+content="([^"]+)"/.exec(html)?.[1]

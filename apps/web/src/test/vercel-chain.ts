import { getTransformedRoutes, type Route, type RouteWithSrc } from "@vercel/routing-utils"

export interface ChainHop {
  readonly status: number
  readonly location: string
}

type VercelRoutingConfig = Parameters<typeof getTransformedRoutes>[0]

const MAX_HOPS = 5

const isSourceRoute = (route: Route): route is RouteWithSrc => "src" in route

/**
 * Follows the redirect chain the way the Vercel router orders it: routes are compiled by
 * @vercel/routing-utils (trailingSlash before redirects) and matched case-sensitively.
 * Query strings are carried over unchanged; the HTTP smoke test confirms this at the edge.
 */
export const followVercelChain = (config: VercelRoutingConfig, url: string): ChainHop[] => {
  const { routes, error } = getTransformedRoutes(config)
  if (error) throw new Error(`${error.code}: ${error.message}`)

  const redirects = (routes ?? [])
    .filter(isSourceRoute)
    .flatMap(({ src, status, headers }) =>
      status !== undefined && headers?.Location
        ? [{ pattern: new RegExp(src), status, location: headers.Location }]
        : []
    )

  const hops: ChainHop[] = []
  const [initialPath = "", query] = url.split("?")
  let path = initialPath
  for (let i = 0; i < MAX_HOPS; i++) {
    const rule = redirects.find(({ pattern }) => pattern.test(path))
    if (!rule) return hops
    const match = rule.pattern.exec(path)
    const target = rule.location
      .replace(/\$(\d+)/g, (_token: string, index: string) => match?.[Number(index)] ?? "")
      .replace(/\$([A-Za-z_]\w*)/g, (_token: string, name: string) => match?.groups?.[name] ?? "")
    path = target
    hops.push({ status: rule.status, location: query ? `${target}?${query}` : target })
  }
  throw new Error(`Redirect chain for ${url} exceeds ${MAX_HOPS} hops`)
}

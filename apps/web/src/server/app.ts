import { createReadStream, readFileSync, statSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { extname, resolve, sep } from "node:path"
import { pipeline } from "node:stream"

import { CANONICAL_ORIGIN } from "@portfolio/runtime-config"

import { LOCALES, localizePath } from "../i18n/routes.ts"
import type { WebConfig } from "./config.ts"

export type MiddlewareHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  next?: () => void
) => void | Promise<void>

export type WebHandlerOptions = {
  config: WebConfig
  clientDir: string
  middlewareHandler: MiddlewareHandler
  isReady?: () => boolean
}

const HTML_CACHE = "public, max-age=60"
const ASSET_CACHE = "public, max-age=31536000, immutable"
const SHORT_CACHE = "public, max-age=60"
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>'
const SITEMAP_NAMESPACES =
  'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ' +
  'xmlns:news="http://www.google.com/schemas/sitemap-news/0.9" ' +
  'xmlns:xhtml="http://www.w3.org/1999/xhtml" ' +
  'xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" ' +
  'xmlns:video="http://www.google.com/schemas/sitemap-video/1.1"'

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".map": "application/json; charset=utf-8",
}

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")

const isIndexable = (config: WebConfig): boolean =>
  config.runtimeEnv === "production" && config.deploymentEnvironment === "production"

const siteUrl = (config: WebConfig): URL => new URL(config.publicOrigin ?? CANONICAL_ORIGIN)

const robotsTxt = (site: URL, indexable: boolean): string =>
  indexable
    ? `User-agent: *\nAllow: /\n\nSitemap: ${new URL("sitemap-index.xml", site).href}\n`
    : "User-agent: *\nDisallow: /\n"

const sitemapIndex = (site: URL): string =>
  `${XML_HEADER}<sitemapindex ${SITEMAP_NAMESPACES}><sitemap><loc>${escapeXml(
    new URL("sitemap-0.xml", site).href
  )}</loc></sitemap></sitemapindex>`

const sitemap = (site: URL): string => {
  const entries = LOCALES.map((locale) => {
    const loc = new URL(localizePath("home", locale), site).href
    const alternates = LOCALES.map((other) => {
      const href = new URL(localizePath("home", other), site).href
      return `<xhtml:link rel="alternate" hreflang="${other}" href="${escapeXml(href)}"/>`
    }).join("")
    return `<url><loc>${escapeXml(loc)}</loc>${alternates}</url>`
  }).join("")
  return `${XML_HEADER}<urlset ${SITEMAP_NAMESPACES}>${entries}</urlset>`
}

type ParsedPath = { pathname: string } | { malformed: true } | { traversal: true }

const normalizeServerIslandsPath = (pathname: string): string => {
  let current = pathname
  for (;;) {
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      break
    }
    const normalized = decoded.replace(/^\/+/, "/")
    if (normalized === current) break
    current = normalized
  }
  return current.replace(/^\/+/, "/")
}

const parsePath = (url: string): ParsedPath => {
  if (url.includes("#")) return { malformed: true }
  const raw = url.split("?")[0] ?? "/"
  if (!raw.startsWith("/")) return { malformed: true }
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return { malformed: true }
  }
  if (decoded.includes("\0") || decoded.includes("\\") || decoded.includes("#")) {
    return { malformed: true }
  }
  if (decoded.split("/").some((segment) => segment === "." || segment === "..")) {
    return { traversal: true }
  }
  return { pathname: decoded }
}

type StaticResolution = { kind: "file"; path: string } | { kind: "missing" } | { kind: "error" }

type NotFoundBody = { ok: true; body: Buffer | string } | { ok: false }

const isMissingError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG"
}

const resolveStaticFile = (root: string, pathname: string): StaticResolution => {
  const candidate = pathname === "/" ? root : resolve(root, pathname.slice(1))
  if (candidate !== root && !candidate.startsWith(root + sep)) return { kind: "missing" }
  try {
    const stats = statSync(candidate)
    if (stats.isFile()) return { kind: "file", path: candidate }
    if (stats.isDirectory()) {
      const index = resolve(candidate, "index.html")
      if (!index.startsWith(root + sep)) return { kind: "missing" }
      try {
        return statSync(index).isFile() ? { kind: "file", path: index } : { kind: "missing" }
      } catch (error) {
        return isMissingError(error) ? { kind: "missing" } : { kind: "error" }
      }
    }
    return { kind: "missing" }
  } catch (error) {
    return isMissingError(error) ? { kind: "missing" } : { kind: "error" }
  }
}

const send = (
  res: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: string | Buffer,
  method: string
): void => {
  const payload = typeof body === "string" ? Buffer.from(body) : body
  res.writeHead(status, { ...headers, "content-length": String(payload.byteLength) })
  if (method === "HEAD") {
    res.end()
    return
  }
  res.end(payload)
}

export const createWebHandler = ({
  config,
  clientDir,
  middlewareHandler,
  isReady = () => true,
}: WebHandlerOptions): ((req: IncomingMessage, res: ServerResponse) => void) => {
  const root = resolve(clientDir)
  const indexable = isIndexable(config)
  const site = siteUrl(config)
  const readNotFound = (): NotFoundBody => {
    try {
      return { ok: true, body: readFileSync(resolve(root, "404.html")) }
    } catch (error) {
      return isMissingError(error) ? { ok: true, body: "Not Found" } : { ok: false }
    }
  }
  const sendInternalError = (res: ServerResponse, method: string): void => {
    send(
      res,
      500,
      { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      "Internal Server Error",
      method
    )
  }
  const sendNotFound = (res: ServerResponse, method: string): void => {
    const page = readNotFound()
    if (!page.ok) {
      sendInternalError(res, method)
      return
    }
    send(
      res,
      404,
      { "content-type": "text/html; charset=utf-8", "cache-control": SHORT_CACHE },
      page.body,
      method
    )
  }

  return (req, res) => {
    const method = req.method ?? "GET"
    if (!indexable) res.setHeader("X-Robots-Tag", "noindex")

    const parsed = parsePath(req.url ?? "/")
    if ("malformed" in parsed) {
      send(res, 400, { "content-type": "text/plain; charset=utf-8" }, "Bad Request", method)
      return
    }

    if ("traversal" in parsed) {
      sendNotFound(res, method)
      return
    }

    const { pathname } = parsed
    const isRead = method === "GET" || method === "HEAD"

    // This static site has no server islands; keep Astro's internal endpoint from answering.
    const serverIslandsPath = normalizeServerIslandsPath(pathname)
    if (
      serverIslandsPath === "/_server-islands" ||
      serverIslandsPath.startsWith("/_server-islands/")
    ) {
      sendNotFound(res, method)
      return
    }

    if (pathname === "/health/live" || pathname === "/health/ready") {
      if (method !== "GET") {
        send(
          res,
          404,
          { "content-type": "application/json", "cache-control": "no-store" },
          JSON.stringify({ status: "unavailable", version: config.serviceVersion }),
          method
        )
        return
      }
      const ok = pathname === "/health/live" || isReady()
      send(
        res,
        ok ? 200 : 503,
        { "content-type": "application/json", "cache-control": "no-store" },
        JSON.stringify({ status: ok ? "ok" : "unavailable", version: config.serviceVersion }),
        method
      )
      return
    }

    if (
      pathname === "/robots.txt" ||
      pathname === "/sitemap-index.xml" ||
      pathname === "/sitemap-0.xml"
    ) {
      if (!isRead) {
        send(
          res,
          405,
          { "content-type": "text/plain; charset=utf-8", allow: "GET, HEAD" },
          "Method Not Allowed",
          method
        )
        return
      }
      if (pathname === "/robots.txt") {
        send(
          res,
          200,
          { "content-type": "text/plain; charset=utf-8", "cache-control": SHORT_CACHE },
          robotsTxt(site, indexable),
          method
        )
        return
      }
      if (!indexable) {
        sendNotFound(res, method)
        return
      }
      send(
        res,
        200,
        { "content-type": "application/xml; charset=utf-8", "cache-control": SHORT_CACHE },
        pathname === "/sitemap-index.xml" ? sitemapIndex(site) : sitemap(site),
        method
      )
      return
    }

    // Trailing-slash normalization and legacy redirects belong to Nginx; the wrapper never
    // emits redirects.
    if (pathname !== "/" && pathname.endsWith("/")) {
      sendNotFound(res, method)
      return
    }

    const resolved = resolveStaticFile(root, pathname)
    if (resolved.kind === "error") {
      sendInternalError(res, method)
      return
    }
    if (resolved.kind === "file" && isRead) {
      const file = resolved.path
      if (req.destroyed || req.socket.destroyed || res.destroyed) return
      const headers: Record<string, string> = {
        "content-type": MIME_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
        "cache-control": pathname.startsWith("/_astro/") ? ASSET_CACHE : HTML_CACHE,
      }
      try {
        const stats = statSync(file)
        headers["content-length"] = String(stats.size)
        headers["last-modified"] = stats.mtime.toUTCString()
      } catch (error) {
        if (isMissingError(error)) {
          sendNotFound(res, method)
        } else {
          sendInternalError(res, method)
        }
        return
      }
      if (method === "HEAD") {
        res.writeHead(200, headers)
        res.end()
        return
      }
      const stream = createReadStream(file)
      let opened = false
      const handleReadError = (error: unknown) => {
        if (req.destroyed || req.socket.destroyed) {
          if (!res.destroyed) res.destroy()
          return
        }
        if (!res.headersSent && !res.destroyed) {
          if (isMissingError(error)) {
            sendNotFound(res, method)
          } else {
            sendInternalError(res, method)
          }
        } else if (!res.destroyed) {
          res.destroy()
        }
      }
      stream.once("error", (error) => {
        if (opened) return
        stream.destroy()
        handleReadError(error)
      })
      stream.once("open", () => {
        opened = true
        if (req.destroyed || req.socket.destroyed || res.destroyed || res.writableEnded) {
          stream.destroy()
          return
        }
        res.writeHead(200, headers)
        pipeline(stream, res, (error) => {
          if (error) handleReadError(error)
        })
      })
      return
    }

    // Unknown routes render the prerendered bilingual 404 through the @astrojs/node middleware
    // handler, which reads dist/client/404.html without any external fetch.
    res.setHeader("cache-control", HTML_CACHE)
    Promise.resolve()
      .then(() => middlewareHandler(req, res))
      .catch(() => {
        if (!res.headersSent) {
          sendInternalError(res, method)
        } else {
          res.destroy()
        }
      })
  }
}

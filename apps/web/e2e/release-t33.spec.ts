import { readFileSync } from "node:fs"

import { expect, test } from "./playwright-test"

import { envMode, expectedEnvironment, serviceCommit, serviceVersion } from "./release-helpers"

const MODE = envMode()
const VERSION = serviceVersion()
const COMMIT = serviceCommit()
const CANONICAL = "https://alfredopetri.dev.br"
const referencePath = process.env.PORTFOLIO_E2E_REFERENCE_HTML ?? ""
const reference = referencePath
  ? (JSON.parse(readFileSync(referencePath, "utf8")) as Record<
      string,
      { status: number; bodyBase64: string }
    >)
  : {}

const expectHtml = async (
  request: import("@playwright/test").APIRequestContext,
  path: string
): Promise<Buffer> => {
  const response = await request.get(path)
  const expectedStatus = path === "/missing-page" ? 404 : 200
  expect(response.status(), path).toBe(expectedStatus)
  const body = await response.body()
  const expected = reference[path]
  if (!expected) throw new Error(`missing reference HTML for ${path}`)
  expect(expected.status, path).toBe(expectedStatus)
  expect(Buffer.compare(body, Buffer.from(expected.bodyBase64, "base64")), `${path} bytes`).toBe(0)
  const html = body.toString("utf8")
  expect(html).not.toContain('content="127.0.0.1"')
  if (path === "/" || path === "/pt-br") {
    expect(html).toContain(`<meta name="version" content="${VERSION}+${COMMIT}"`)
    expect(html).toMatch(
      new RegExp(`<link rel="canonical" href="${CANONICAL}${path === "/" ? "/" : "/pt-br"}`)
    )
    expect(html).not.toContain('name="robots"')
    expect(response.headers()["x-robots-tag"]).toBe(MODE === "production" ? undefined : "noindex")
  } else {
    expect(html).toContain('<meta name="robots" content="noindex">')
    expect(response.headers()["x-robots-tag"]).toBe(MODE === "production" ? undefined : "noindex")
  }
  return body
}

test("serves the same release digest HTML with the mode indexing contract (T33)", async ({
  request,
}) => {
  test.skip(test.info().project.name !== "desktop", "mode matrix runs in desktop Chromium")
  const production = MODE === "production"
  for (const path of ["/", "/pt-br", "/missing-page"]) {
    await expectHtml(request, path)
  }
  const robots = await request.get("/robots.txt")
  expect(robots.status()).toBe(200)
  const robotsBody = await robots.text()
  if (production) {
    expect(robotsBody).toContain("Allow: /")
    expect(robotsBody).toContain(`Sitemap: ${CANONICAL}/sitemap-index.xml`)
    expect(robots.headers()["x-robots-tag"]).toBeUndefined()
    const sitemapIndex = await request.get("/sitemap-index.xml")
    expect(sitemapIndex.status()).toBe(200)
    expect(await sitemapIndex.text()).toContain(`${CANONICAL}/sitemap-0.xml`)
    const sitemap = await request.get("/sitemap-0.xml")
    expect(sitemap.status()).toBe(200)
    const sitemapBody = await sitemap.text()
    expect(sitemapBody).toContain(`<loc>${CANONICAL}/</loc>`)
    expect(sitemapBody).toContain(`<loc>${CANONICAL}/pt-br</loc>`)
    expect(sitemapBody).toContain(`hreflang="pt-BR" href="${CANONICAL}/pt-br"`)
    expect(sitemapBody).not.toContain("404")
  } else {
    expect(robotsBody).toBe("User-agent: *\nDisallow: /\n")
    expect(robots.headers()["x-robots-tag"]).toBe("noindex")
    expect((await request.get("/sitemap-index.xml")).status()).toBe(404)
    expect((await request.get("/sitemap-0.xml")).status()).toBe(404)
  }
})

test("browser receives the runtime metadata and indexing headers for its mode (T33)", async ({
  page,
}) => {
  test.skip(test.info().project.name !== "desktop", "mode matrix runs in desktop Chromium")
  const response = await page.goto("/")
  expect(response?.status()).toBe(200)
  expect(response?.headers()["x-robots-tag"]).toBe(MODE === "production" ? undefined : "noindex")
  await expect(page.locator('meta[name="version"]')).toHaveAttribute(
    "content",
    `${VERSION}+${COMMIT}`
  )
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", `${CANONICAL}/`)
  await expect(page.locator('meta[name="robots"]')).toHaveCount(0)
  const missing = await page.goto("/missing-page")
  expect(missing?.status()).toBe(404)
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex")
  expect(expectedEnvironment()).toMatch(/production|preview|isolated|development/)
})

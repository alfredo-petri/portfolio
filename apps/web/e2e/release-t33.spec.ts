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

/** Whether each thing holds. A failure only says which one does not, and never writes an answer (CA-48). */
const expectAll = (checks: Readonly<Record<string, boolean>>) =>
  expect(Object.keys(checks).filter((name) => !checks[name])).toEqual([])

const expectHtml = async (
  request: import("@playwright/test").APIRequestContext,
  path: string
): Promise<void> => {
  const response = await request.get(path)
  const expectedStatus = path === "/missing-page" ? 404 : 200
  expect(response.status(), path).toBe(expectedStatus)
  const answered = await response.body()
  const expected = reference[path]
  if (!expected) throw new Error(`missing reference HTML for ${path}`)
  expect(expected.status, path).toBe(expectedStatus)
  expect(response.headers()["x-robots-tag"], path).toBe(
    MODE === "production" ? undefined : "noindex"
  )
  const has = (part: string) => answered.includes(part)
  const home = path === "/" || path === "/pt-br"
  expectAll({
    [`${path}: the bytes of the reference`]: answered.equals(
      Buffer.from(expected.bodyBase64, "base64")
    ),
    [`${path}: no address of the test`]: !has('content="127.0.0.1"'),
    ...(home
      ? {
          [`${path}: the version`]: has(`<meta name="version" content="${VERSION}+${COMMIT}"`),
          [`${path}: the canonical`]: has(`<link rel="canonical" href="${CANONICAL}${path}"`),
          [`${path}: no meta robots`]: !has('name="robots"'),
        }
      : { [`${path}: the meta robots`]: has('<meta name="robots" content="noindex">') }),
  })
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
  const rules = await robots.body()
  if (production) {
    expect(robots.headers()["x-robots-tag"]).toBeUndefined()
    const index = await request.get("/sitemap-index.xml")
    expect(index.status()).toBe(200)
    const sitemap = await request.get("/sitemap-0.xml")
    expect(sitemap.status()).toBe(200)
    const [indexed, listed] = [await index.body(), await sitemap.body()]
    expectAll({
      "robots.txt: the rule": rules.includes("Allow: /"),
      "robots.txt: the sitemap": rules.includes(`Sitemap: ${CANONICAL}/sitemap-index.xml`),
      "sitemap-index.xml: the sitemap": indexed.includes(`${CANONICAL}/sitemap-0.xml`),
      "sitemap-0.xml: the English home": listed.includes(`<loc>${CANONICAL}/</loc>`),
      "sitemap-0.xml: the Portuguese home": listed.includes(`<loc>${CANONICAL}/pt-br</loc>`),
      "sitemap-0.xml: the alternate": listed.includes(`hreflang="pt-BR" href="${CANONICAL}/pt-br"`),
      "sitemap-0.xml: no page of an error": !listed.includes("404"),
    })
  } else {
    expectAll({
      "robots.txt: the rule": rules.equals(Buffer.from("User-agent: *\nDisallow: /\n")),
    })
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

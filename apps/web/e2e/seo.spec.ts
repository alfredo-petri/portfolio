import { expect, test } from "./playwright-test"

import { envMode } from "./release-helpers"

test("serves the production sitemap with both languages and their alternates (CA-07/T33)", async ({
  request,
}) => {
  const mode = envMode()
  test.skip(mode !== "production", "mode matrix runs in release-t33.spec.ts")
  const index = await request.get("/sitemap-index.xml")
  expect(index.status()).toBe(200)
  // Only which part is missing: a failure does not write an answer (CA-48).
  const sitemap = await (await request.get("/sitemap-0.xml")).body()
  const parts = [
    ...["https://alfredopetri.dev.br/", "https://alfredopetri.dev.br/pt-br"].map(
      (url) => `<loc>${url}</loc>`
    ),
    'hreflang="pt-BR" href="https://alfredopetri.dev.br/pt-br"',
  ]
  expect(parts.filter((part) => !sitemap.includes(part))).toEqual([])
})

test("lets production be crawled and keeps pages without a meta robots tag (CA-07/T33)", async ({
  request,
  page,
}) => {
  const mode = envMode()
  test.skip(mode !== "production", "mode matrix runs in release-t33.spec.ts")
  const robots = await request.get("/robots.txt")
  expect(robots.status()).toBe(200)
  expect((await robots.body()).includes("Allow: /"), "the rule of robots.txt").toBe(true)
  expect(robots.headers()["x-robots-tag"]).toBeUndefined()
  const response = await page.goto("/")
  expect(response?.headers()["x-robots-tag"]).toBeUndefined()
  await expect(page.locator('meta[name="robots"]')).toHaveCount(0)
})

test("exposes exactly one version meta on the homes and the not-found page (R20)", async ({
  page,
}) => {
  for (const path of ["/", "/pt-br", "/missing-page"]) {
    await page.goto(path)
    await expect(page.locator('meta[name="version"]'), path).toHaveCount(1)
  }
})

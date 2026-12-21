import { expect, test } from "@playwright/test"

test("serves the sitemap with both languages and their alternates (CA-07)", async ({ request }) => {
  const index = await request.get("/sitemap-index.xml")
  expect(index.status()).toBe(200)
  const sitemap = await (await request.get("/sitemap-0.xml")).text()
  for (const url of ["https://alfredopetri.dev.br/", "https://alfredopetri.dev.br/pt-br"]) {
    expect(sitemap).toContain(`<loc>${url}</loc>`)
  }
  expect(sitemap).toContain('hreflang="pt-BR" href="https://alfredopetri.dev.br/pt-br"')
})

test("is not indexable outside Vercel production (CA-07)", async ({ request, page }) => {
  expect(await (await request.get("/robots.txt")).text()).toContain("Disallow: /")
  await page.goto("/")
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex")
})

test("exposes exactly one version meta on the homes and the not-found page (R20)", async ({
  page,
}) => {
  for (const path of ["/", "/pt-br", "/missing-page"]) {
    await page.goto(path)
    await expect(page.locator('meta[name="version"]'), path).toHaveCount(1)
  }
})

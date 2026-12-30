// The image with test content behind the test Nginx (Spec 005, CA-40): the same application as the
// release, marked in every page and never indexed.
import { expect, test } from "../e2e/playwright-test"
import { withIsolatedImage } from "./isolated-image"

test.use({ baseURL: withIsolatedImage() })

for (const { path, status, lang } of [
  { path: "/", status: 200, lang: "en" },
  { path: "/pt-br", status: 200, lang: "pt-BR" },
  { path: "/missing-page", status: 404, lang: "en" },
]) {
  test(`marks ${path} once and keeps it out of the search engines`, async ({ page }) => {
    const response = await page.goto(path)
    expect(response?.status()).toBe(status)
    expect(response?.headers()["x-robots-tag"]).toBe("noindex")
    await expect(page.locator("html")).toHaveAttribute("lang", lang)
    await expect(page.locator('meta[name="content-source"]')).toHaveCount(1)
    await expect(page.locator('meta[name="content-source"]')).toHaveAttribute("content", "test")
    // The theme script stays the first one, before the mark.
    expect(await page.locator("script").first().textContent()).toContain('("theme")')
  })
}

test("starts the application of the release: the theme answers the keyboard", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto("/")
  await expect(page.locator("astro-island")).toHaveCount(1)
  await expect(page.locator("astro-island[ssr]")).toHaveCount(0)
  await page.getByRole("button", { name: "Theme" }).focus()
  await page.keyboard.press("Enter")
  await page.getByRole("menuitemradio", { name: "Dark" }).press("Enter")
  await expect(page.locator("html")).toHaveClass(/\bdark\b/)
  expect(errors).toEqual([])
})

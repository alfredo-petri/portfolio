import type { Page } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { addAboutPage, biography, copyApp } from "../src/test/app-copy.ts"
import { type FocusStop, languageStop, walkFocus } from "./fixtures"
import { expect, test } from "./playwright-test"
import {
  BUILD_HOOK_TIMEOUT_MS,
  buildNodeWeb,
  installOriginProxy,
  ORIGIN,
  startTogether,
  startWebProcess,
  tempSocket,
} from "./rum-harness"

/**
 * No published page exists in a single language yet. This builds a disposable copy of the web with an
 * English About page and serves it with the real server on a socket, so the release has no new route.
 */
const startUnevenSite = () =>
  startTogether(async (defer) => {
    // The build goes below the copy, so it leaves with it.
    const root = mkdtempSync(join(tmpdir(), "web-uneven-"))
    defer(() => rmSync(root, { recursive: true, force: true }))
    const { socket, cleanup } = tempSocket("web-uneven-socket-")
    defer(cleanup)
    const app = copyApp(join(root, "copy"), biography(["en"]))
    addAboutPage(app)
    const build = await buildNodeWeb(app)
    const web = await startWebProcess({ mode: "production", socket, build })
    defer(web.stop)
    return { socket }
  })

let site: Awaited<ReturnType<typeof startUnevenSite>> | undefined

test.beforeAll(async () => {
  test.setTimeout(BUILD_HOOK_TIMEOUT_MS)
  site = await startUnevenSite()
})

test.afterAll(async () => {
  await site?.close()
})

test.beforeEach(async ({ context }) => {
  if (!site) throw new Error("the site with uneven menus is not available")
  await installOriginProxy(context, { webSocket: site.socket, posts: [] })
})

const ABOUT: FocusStop = ["link", "About"]
/** The menus differ, and only what comes after the language link and the theme button changes. */
const PAGES: readonly {
  path: string
  current: string
  stops: readonly FocusStop[]
  exit: { href: string; warning: string | undefined }
}[] = [
  {
    path: "/",
    current: "Home",
    stops: [
      ["link", "Skip to content"],
      ["link", "Home"],
      ["link", "Português"],
      ["button", "Theme"],
      ABOUT,
    ],
    exit: { href: "/pt-br", warning: undefined },
  },
  {
    path: "/pt-br",
    current: "Início",
    stops: [
      ["link", "Pular para o conteúdo"],
      ["link", "Início"],
      ["link", "English"],
      ["button", "Tema"],
    ],
    exit: { href: "/", warning: undefined },
  },
  {
    path: "/about",
    current: "About",
    stops: [
      ["link", "Skip to content"],
      ["link", "Home"],
      ["link", "Português: página inicial"],
      ["button", "Theme"],
      ABOUT,
    ],
    exit: { href: "/pt-br", warning: "This page is not available in Portuguese." },
  },
]

const expectUnevenMenus = async (page: Page) => {
  for (const { path, current, stops, exit } of PAGES) {
    const response = await page.goto(`${ORIGIN}${path}`)
    expect(response?.status(), path).toBe(200)
    expect(await languageStop(page), path).toBe(3)
    expect(await page.locator("a[href], button").count(), path).toBe(stops.length)
    await walkFocus(page, stops)
    await expect(page.locator("[aria-current]")).toHaveText([current])
    await expect(page.locator("[tabindex]:not(main)")).toHaveCount(0)

    const language = page.locator("header a[hreflang]")
    await expect(language).toHaveAttribute("href", exit.href)
    await expect(language).toHaveAccessibleDescription(exit.warning ?? "")
    await expect(page.locator("header p")).toHaveText(exit.warning ? [exit.warning] : [])
  }
}

test("keeps the language link third when the menus have different sizes (CA-02)", async ({
  page,
}) => {
  await expectUnevenMenus(page)
})

test("leaves the untranslated page for the other home and never calls it a version (CA-02)", async ({
  page,
}) => {
  await page.goto(`${ORIGIN}/about`)
  const versions = page.locator('link[rel="alternate"]')
  expect(
    await versions.evaluateAll((links) => links.map((link) => link.getAttribute("hreflang")))
  ).toEqual(["en", "x-default"])
  await expect(page.locator('meta[property="og:locale:alternate"]')).toHaveCount(0)
  await page.getByRole("link", { name: "Português: página inicial" }).click()
  await expect(page).toHaveURL(`${ORIGIN}/pt-br`)
  await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR")
  expect((await page.goto(`${ORIGIN}/pt-br/sobre`))?.status()).toBe(404)
})

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false })

  test("keeps the same order with menus of different sizes (CA-02)", async ({ page }) => {
    await expectUnevenMenus(page)
  })
})

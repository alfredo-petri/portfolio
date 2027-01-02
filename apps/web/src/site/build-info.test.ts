import { describe, expect, it } from "vitest"

import { buildVersion, isIndexable, robotsTxt } from "./build-info"
import { discoveryFile } from "./discovery-files"

const SITE = new URL("https://alfredopetri.dev.br")

describe("build info", () => {
  it("indexes only Vercel production builds", () => {
    expect(isIndexable({ VERCEL_ENV: "production" })).toBe(true)
    expect(isIndexable({ VERCEL_ENV: "preview" })).toBe(false)
    expect(isIndexable({})).toBe(false)
  })

  it("exposes the product version with the deployed commit", () => {
    expect(buildVersion({ VERCEL_GIT_COMMIT_SHA: "4f2c9e1" })).toMatch(/^\d+\.\d+\.\d+\+4f2c9e1$/)
    expect(buildVersion({})).toMatch(/\+local$/)
  })

  it("allows crawling and links the sitemap only when indexable", () => {
    expect(robotsTxt(SITE, true)).toBe(
      "User-agent: *\nAllow: /\n\nSitemap: https://alfredopetri.dev.br/sitemap-index.xml\n"
    )
    expect(robotsTxt(SITE, false)).toBe("User-agent: *\nDisallow: /\n")
    const pages = { home: {}, about: {}, experience: {}, projects: {}, blog: {}, contact: {} }
    expect(discoveryFile("robots.txt", SITE.origin, pages)).toBe(robotsTxt(SITE, true))
  })

  it("keeps Node adapter builds indexable in HTML and uses explicit release metadata", () => {
    expect(isIndexable({ WEB_ADAPTER: "node", VERCEL_ENV: "preview" })).toBe(true)
    const sha = "a".repeat(40)
    expect(
      buildVersion({
        WEB_ADAPTER: "node",
        SERVICE_VERSION: "1.2.3",
        SERVICE_COMMIT_SHA: sha,
        VERCEL_GIT_COMMIT_SHA: "b".repeat(40),
      })
    ).toBe(`1.2.3+${sha}`)
    expect(() =>
      buildVersion({ WEB_ADAPTER: "node", SERVICE_VERSION: "1.2.3+local", SERVICE_COMMIT_SHA: sha })
    ).toThrow(/SERVICE_VERSION/)
    expect(() =>
      buildVersion({ WEB_ADAPTER: "node", SERVICE_VERSION: "1.2.3", SERVICE_COMMIT_SHA: "abc" })
    ).toThrow(/SERVICE_COMMIT_SHA/)
    expect(() => buildVersion({ WEB_ADAPTER: "node", SERVICE_VERSION: "1.2.3" })).toThrow(
      /SERVICE_COMMIT_SHA/
    )
  })
})

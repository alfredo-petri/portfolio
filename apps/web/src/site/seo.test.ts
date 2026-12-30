import { describe, expect, it } from "vitest"

import { jsonForScript, socialImage } from "./seo"

const MEDIA = "https://media.example.com"
const IMAGES = {
  en: { key: "site/share.webp", alt: "Example cover" },
  "pt-BR": { key: "site/share.webp", alt: "Capa de exemplo" },
}

describe("social image (RX1, CA-42)", () => {
  it("pairs the same file with the description of each language", () => {
    const url = `${MEDIA}/site/share.webp`
    expect(socialImage(IMAGES, "en", MEDIA)).toEqual({ url, alt: "Example cover" })
    expect(socialImage(IMAGES, "pt-BR", MEDIA)).toEqual({ url, alt: "Capa de exemplo" })
  })

  it("does not borrow the image of the other language", () => {
    expect(socialImage({ ...IMAGES, "pt-BR": null }, "pt-BR", MEDIA)).toBeUndefined()
  })

  it("is absent without an image or without a public address", () => {
    expect(socialImage(undefined, "en", MEDIA)).toBeUndefined()
    expect(socialImage(IMAGES, "en", undefined)).toBeUndefined()
  })
})

describe("JSON inside a script element (RX5)", () => {
  it("cannot close the element and still parses to the same value", () => {
    const value = { name: '</script><script>alert("x")</script><!--' }
    const json = jsonForScript(value)
    expect(json).not.toContain("<")
    expect(JSON.parse(json)).toEqual(value)
  })
})

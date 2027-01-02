import { Window } from "happy-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

import { publicPage } from "./evidence.ts"
import { readPageState } from "./page-state.ts"
import type { Scenario } from "./plan.ts"
import { HEADING_ONLY, proofOfText } from "./proofs.ts"

/**
 * What the browser would give of a page. Only a real one knows what is shown of each heading, `shown`, and
 * which parts nobody sees, here the ones with `data-unseen`.
 */
const read = (html: string, shown: readonly string[] = []) => {
  const { document } = new Window({ url: "http://127.0.0.1:1/" })
  document.write(html)
  for (const part of document.querySelectorAll("h1 *")) {
    Object.defineProperties(part, {
      checkVisibility: { value: () => !part.hasAttribute("data-unseen") },
      getBoundingClientRect: { value: () => ({ height: 1 }) },
    })
  }
  for (const [index, heading] of [...document.querySelectorAll("h1")].entries()) {
    Object.defineProperties(heading, {
      checkVisibility: { value: () => shown[index] !== undefined },
      getBoundingClientRect: { value: () => ({ height: 1 }) },
      innerText: { value: shown[index] ?? "" },
    })
  }
  vi.stubGlobal("document", document)
  vi.stubGlobal("location", { href: "http://127.0.0.1:1/" })
  vi.stubGlobal("performance", {
    getEntriesByType: () => [{ responseStatus: 200, redirectCount: 0 }],
  })
  return readPageState()
}

describe("texts that are read of a page (CA-48)", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("are the ones that it was built with, spaces included", () => {
    const text = " Invented  title &amp; &lt;b&gt; "
    const { title, description } = read(
      `<html><head><title>${text}</title><meta name="description" content="${text}"></head><body></body></html>`
    )
    expect(title).toBe(" Invented  title & <b> ")
    expect(description).toBe(title)
  })

  const stateOf = (inside: string, shown: string | undefined) =>
    read(`<html><head></head><body><main><h1>${inside}</h1></main></body></html>`, [
      ...(shown === undefined ? [] : [shown]),
    ])

  it("are the ones of a heading as it was built, when a person sees all of it", () => {
    const heading = (inside: string, shown: string | undefined) => stateOf(inside, shown).headings
    // What is shown has no spaces around, and only one between words.
    expect(heading(" Invented  <b>big</b>\n heading ", "Invented big heading")).toEqual([
      " Invented  big\n heading ",
    ])
    expect(heading("Invented\u00a0 a", "Invented\u00a0 a")).toEqual(["Invented\u00a0 a"])
    // What nobody sees of it has to have a text to matter.
    expect(heading("Invented<i data-unseen> </i>", "Invented")).toEqual(["Invented "])
    // A part that nobody sees does not prove the text, nor one that is shown in another way.
    expect(heading('Invented<i hidden=""> more</i>', "Invented")).toEqual([null])
    expect(heading("Invented<i data-unseen> more</i>", "Invented more")).toEqual([null])
    expect(heading("Invented", "INVENTED")).toEqual([null])
    expect(heading("In vented", "Invented")).toEqual([null])
    expect(heading("Invented", "")).toEqual([null])
    expect(heading("Invented", undefined)).toEqual([])
  })

  it("prove a heading only when it was built as the plan expects, however it is shown", () => {
    const provenBy = (inside: string, shown: string, planned: string) => {
      const heading = proofOfText("heading", planned)
      const texts = { title: heading, description: heading, heading }
      const expected = { ...texts, islands: [], body: HEADING_ONLY }
      const scenario = { expected } as unknown as Scenario
      const [told, ...more] = publicPage(stateOf(inside, shown), scenario, "").headings
      expect(more).toEqual([])
      return JSON.stringify(told) === JSON.stringify(heading)
    }
    expect(provenBy(" Invented\n  heading", "Invented heading", " Invented\n  heading")).toBe(true)
    // Only what the style shows is the planned one, and then only what it was built with is.
    for (const [inside, shown] of [
      ["invented heading", "INVENTED HEADING"],
      ["Invented<i hidden> more</i>", "Invented"],
      ["Invented  heading", "Invented heading"],
    ] as const) {
      expect(provenBy(inside, shown, shown), inside).toBe(false)
    }
    expect(provenBy("invented heading", "INVENTED HEADING", "invented heading")).toBe(false)
    expect(provenBy("Invented<i hidden> more</i>", "Invented", "Invented more")).toBe(false)
  })

  it("are only the ones of the head, and none stands for an absent one", () => {
    const svg = "<svg><title>Invented drawing</title></svg>"
    const { title, description, body } = read(`<html><head></head><body>${svg}</body></html>`)
    expect([title, description, body]).toEqual(["", null, null])
  })
})

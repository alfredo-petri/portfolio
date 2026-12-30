import { describe, expect, it } from "vitest"

import { runsAs, staticImportsOf, waitsForever } from "./scripts.ts"

const tag = (type: string | null, language: string | null = null, nomodule = false) => ({
  type,
  language,
  nomodule,
})

describe("scripts that the browser runs (RF2)", () => {
  it("are the ones without a type and with any JavaScript type of the HTML standard", () => {
    for (const type of [
      null,
      "",
      "text/javascript",
      "application/javascript",
      "application/ecmascript",
      "application/x-ecmascript",
      "application/x-javascript",
      "text/ecmascript",
      ...["1.0", "1.1", "1.2", "1.3", "1.4", "1.5"].map((version) => `text/javascript${version}`),
      "text/jscript",
      "text/livescript",
      "text/x-ecmascript",
      "text/x-javascript",
      " Application/ECMAScript\n",
    ]) {
      expect(runsAs(tag(type)), String(type)).toBe("classic")
    }
    expect(runsAs(tag("Module"))).toBe("module")
    expect(runsAs(tag(null, "JavaScript1.5"))).toBe("classic")
    expect(runsAs(tag(null, ""))).toBe("classic")
  })

  it("are not the data blocks nor what the browser leaves out", () => {
    for (const type of [
      "application/ld+json",
      "application/json",
      "importmap",
      "speculationrules",
      "text/plain",
      "text/template",
      "text/javascript; charset=utf-8",
      "text/javascript1.6",
      "javascript",
      " module ",
      " ",
    ]) {
      expect(runsAs(tag(type)), type).toBeNull()
    }
    expect(runsAs(tag(null, "vbscript"))).toBeNull()
    expect(runsAs(tag(null, null, true))).toBeNull()
    // Only a classic script obeys that attribute.
    expect(runsAs(tag("module", null, true))).toBe("module")
  })
})

describe("imports that a module needs before it runs", () => {
  it("are the static ones, in any form that a minifier writes", () => {
    const source =
      'import{a as b}from"./a.js";import"./b.js";export*from"./c.js";export{d}from"/_astro/d.js";' +
      'const e=()=>import("./later.js"),f=`import"./text.js"`;import.meta.url;import g,*as h from"./g.js"'
    expect(staticImportsOf(source, "http://127.0.0.1:1/_astro/x.js")).toEqual(
      ["a", "b", "c", "d", "g"].map((name) => `http://127.0.0.1:1/_astro/${name}.js`)
    )
    // The browser does not find a bare name, so neither does the measurement.
    expect(staticImportsOf('import "bare"; import x from "./x.js"', "http://127.0.0.1:1/")).toEqual(
      ["bare", "http://127.0.0.1:1/x.js"]
    )
    // One written in its own address has to run too, and nothing relative starts from it.
    const own = "data:text/javascript,1"
    expect(staticImportsOf(`import "${own}"`, "http://127.0.0.1:1/")).toEqual([own])
    expect(staticImportsOf('import "./a.js"; import "http://[x"', own)).toEqual([
      "./a.js",
      "http://[x",
    ])
    expect(staticImportsOf("void 0", "http://127.0.0.1:1/")).toEqual([])
  })
})

describe("classic scripts that wait for an event", () => {
  it("only run for the load of the page", () => {
    for (const [target, event, waits] of [
      [null, null, false],
      ["window", null, false],
      [null, "onload", false],
      ["window", "onload", false],
      [" Window\n", " OnLoad() ", false],
      ["window", "onunload", true],
      ["document", "onload", true],
      ["", "", true],
    ] as const) {
      expect(waitsForever(target, event), `${target} ${event}`).toBe(waits)
    }
  })
})

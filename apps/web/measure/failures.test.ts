import { spawnSync } from "node:child_process"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

import { failureOf, MeasurementError } from "./failures.ts"

const SECRET = "SENTINEL-7c1e90"
const named = (name: string, message: string, more: object = {}) =>
  Object.assign(new Error(message), { name, ...more })

describe("what an error says outside the measurement", () => {
  it("is what the measurement wrote itself, or a known code", () => {
    for (const [error, said] of [
      [new MeasurementError("the page was not read"), "the page was not read"],
      [named("TimeoutError", `page.goto: Timeout 1ms exceeded ${SECRET}`), "it took too long"],
      [
        new Error(`page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1/${SECRET}`),
        "the browser said ERR_CONNECTION_REFUSED",
      ],
      [
        named("Error", `spawn /home/${SECRET} ENOENT`, { code: "ENOENT" }),
        "the system said ENOENT",
      ],
    ] as const) {
      expect(failureOf(error)).toBe(said)
    }
  })

  it("is nothing else, whatever the error is", () => {
    for (const error of [
      new Error(SECRET),
      new Error(`net::ERR_${SECRET} at /`),
      new Error(`${SECRET} net::ERR_CONNECTION_REFUSED at /`),
      named(SECRET, SECRET),
      named("Error", SECRET, { code: SECRET }),
      new SyntaxError(`Unexpected token 'S', "${SECRET}" is not valid JSON`),
      new Error("x", { cause: new Error(SECRET) }),
      SECRET,
      { message: SECRET },
      undefined,
      null,
    ]) {
      expect(failureOf(error)).toBe("it failed for another reason")
    }
  })

  // Each command ends by itself at once.
  it("is all that a command writes, however it fails", () => {
    const run = (body: string) =>
      spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { MeasurementError, runCommand } from ${JSON.stringify(resolve(import.meta.dirname, "failures.ts"))}
          await runCommand("measurement", async () => { ${body} })`,
        ],
        { encoding: "utf8", timeout: 20_000 }
      )
    const wait = "await new Promise((resolve) => setTimeout(resolve, 2_000))"
    for (const [body, said] of [
      [`throw new Error("${SECRET}")`, "it failed for another reason"],
      [`throw new MeasurementError("no page")`, "no page"],
      [`Promise.reject(new Error("${SECRET}")); ${wait}`, "it failed for another reason"],
      [
        `setTimeout(() => { throw new Error("${SECRET}") }); ${wait}`,
        "it failed for another reason",
      ],
    ] as const) {
      const { status, stdout, stderr } = run(body)
      expect(status, body).toBe(1)
      expect(stdout, body).toBe("")
      expect(stderr, body).toBe(`measurement: ${said}\n`)
    }
    expect(run("console.log(1)")).toMatchObject({ status: 0, stdout: "1\n", stderr: "" })
  })
})

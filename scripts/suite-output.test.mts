// What the log of a job may keep of what Vitest and Node say (Spec 005, CA-48). It starts no process: the streams
// are of the memory, and the real runners are in suite-report.test.mts. No failure here says a text of a file.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { after, describe, it } from "node:test"

import { experienceItem, projectItem } from "../apps/web/src/test/content.ts"
import { closedText, closeOutput, LEFT_OUT, readClose } from "./suite-output.mts"

const ROOT = resolve(import.meta.dirname, "..")
const holder = mkdtempSync(join(tmpdir(), "suite-output-"))
after(() => {
  rmSync(holder, { recursive: true, force: true })
})

const TITLE = "Invented title of a page that nobody has"
const HEADING = "Quokka"
const DESCRIPTION = 'First wombat line\nSecond of the wombats, with "signs" & more'
const copyOf = (): string => {
  const root = mkdtempSync(join(holder, "checkout-"))
  for (const folder of ["content", "seo", "test/content", "test/seo", "src/i18n/messages"]) {
    cpSync(join(ROOT, "apps/web", folder), join(root, "apps/web", folder), { recursive: true })
  }
  for (const locale of ["en", "pt-BR"]) {
    // The other language has a word of the interface, which is of every page.
    const heading = locale === "en" ? HEADING : "About"
    const home = { heading, title: TITLE, description: DESCRIPTION }
    writeFileSync(join(root, `apps/web/seo/${locale}.json`), JSON.stringify({ locale, home }))
  }
  return root
}
const root = copyOf()
const close = readClose(root)
const testHome = (
  JSON.parse(readFileSync(join(root, "apps/web/test/seo/en.json"), "utf8")) as {
    home: { heading: string; title: string; description: string }
  }
).home
const isClosed = (line: string, own = close): boolean => own(line) !== line

describe("lines of the runners with a text of the pages (CA-48)", () => {
  it("are left out in every form in which a runner writes a value", () => {
    const unmarked = testHome.heading.replace(/ \(.*/, "")
    const wrong: Record<string, string> = {
      "a message of Vitest": `AssertionError: expected '${TITLE}' to match /fictional/i`,
      "a cut value": `AssertionError: expected '${TITLE.slice(0, 12)}…' to be 'a'`,
      "a cut value of Node": `+ '${TITLE.slice(0, 14)}...`,
      "a value cut at its start": `expected '${TITLE.slice(9)}' to be 'a'`,
      "a side of a difference": `- ${TITLE}`,
      "the colors inside a difference": `\u001b[32m- ${TITLE.slice(0, 9)}\u001b[7m${TITLE.slice(9)}\u001b[27m\u001b[39m`,
      "the colors of each word": `+ ${TITLE.replaceAll(" ", " \u001b[7m")}`,
      "a part of an address": `/?a=${encodeURIComponent(TITLE.slice(9))}`,
      "a line of a text of two": "+   First wombat line",
      "a JSON inside a string": JSON.stringify(JSON.stringify({ a: DESCRIPTION })),
      "a part between two marks": `[ '{ "heading": "${unmarked} (', '-en-heading)" }' ]`,
      "an invented text": `actual: '${testHome.description}',`,
      "the mark": "found fixture-5e0a47-en",
      "a command of the CI": `::error file=/a/b.test.ts,title=a,line=1,column=2::expected '${encodeURIComponent(TITLE)}'%0A`,
      "a single word as a value": `expected '${HEADING}' to be 'a'`,
      "a single word in a difference": `+ ${HEADING}`,
      "a single word as a name of Node": `✔ ${HEADING} (0.12ms)`,
      "a single word as a group of Vitest": ` × a group > ${HEADING} > a title 3ms`,
    }
    for (const [name, line] of Object.entries(wrong)) {
      assert.equal(isClosed(line), true, name)
      const said = close(line)
      assert.equal(said.includes(LEFT_OUT), true, name)
      assert.equal(/Invented|Quokka|wombat|Fictional|fixture/.test(said), false, name)
    }
  })

  it("still say the file and the place", () => {
    const file = "apps/web/src/site/seo-origin.test.ts"
    for (const [line, said] of [
      [` FAIL  |functional| ${file} > a group > ${TITLE}`, `${LEFT_OUT} ${file}`],
      [`    at a (file:///home/a/${file}:12:3) ${TITLE}`, `${LEFT_OUT} ${file}:12:3`],
      [
        `::error file=/home/a/${file},title=${TITLE},line=55,column=22::expected '${TITLE}'%0A`,
        `::error file=/home/a/${file},line=55,column=22::${LEFT_OUT}`,
      ],
      [`::error file=/a/${TITLE},line=5::a`, `::error line=5::${LEFT_OUT}`],
      [`::error title=${TITLE}::a`, `::error::${LEFT_OUT}`],
      [TITLE, LEFT_OUT],
    ] as const) {
      assert.equal(close(line) === said, true, said)
    }
  })

  it("leave out distinctive technology and stack phrases while keeping ordinary labels", () => {
    const checkout = copyOf()
    const technology = "Invented scheduler for copper clocks"
    const stack = "Invented renderer for paper lanterns"
    const shared = "Shared Database"
    const interfaceText = "Skip to content"
    const write = (file: string, value: unknown) =>
      writeFileSync(join(checkout, "apps/web", file), JSON.stringify(value))
    write("content/experience.json", [
      experienceItem({ technologies: ["PostgreSQL", technology, shared] }),
    ])
    write("test/content/projects.json", [
      projectItem({ stack: ["TypeScript", stack, shared, interfaceText] }),
    ])
    const own = readClose(checkout)
    const file = "file=/home/a/scripts/suite-output.test.mts,line=5"
    const annotation = (value: string) => `::error ${file},title=check::expected '${value}'`
    for (const [key, value] of [
      ["technologies", technology],
      ["stack", stack],
    ] as const) {
      assert.equal(own(annotation(value)) === `::error ${file}::${LEFT_OUT}`, true, key)
      const name = `✔ a check of ${value} (0.12ms)`
      assert.equal(own(name) === LEFT_OUT, true, key)
    }
    for (const value of ["PostgreSQL", "TypeScript", shared, interfaceText, "paper lanterns"]) {
      const line = annotation(value)
      assert.equal(own(line) === line, true, "ordinary label")
    }
  })

  it("are left out of an annotation by each of its parts, which only keeps its place", () => {
    const file = "apps/web/src/site/seo-origin.test.ts"
    const place = `file=/home/a/${file}`
    const name = `[functional] ${file} > a group > ${HEADING}`
    const closed = `::error ${place},line=55,column=22::${LEFT_OUT}`
    for (const [line, said] of [
      // The name is before the place, and the message says nothing of it.
      [`::error ${place},title=${name},line=55,column=22::Error: a safe reason%0A`, closed],
      [`  ::error ${place},title=${name},line=55,column=22::a`, closed],
      [`::error ${place},title=${HEADING},line=55,column=22::a`, closed],
      [`::error ${place},title=a %2C b > ${HEADING} > c%3A d,line=55,column=22::a`, closed],
      // Each line of the message is one of a difference.
      [`::error ${place},title=a,line=55,column=22::Error: a%0A%0A- a%0A+ ${HEADING}%0A`, closed],
      [`::error ${place},title=a,line=55,column=22::- ${HEADING}%0D%0A+ a`, closed],
      [
        `::notice ${place},line=5,column=2,title=${HEADING}::a`,
        `::notice ${place},line=5,column=2::${LEFT_OUT}`,
      ],
      // What is not a place of this repository is not repeated.
      [`::error file=/a/b.txt,title=${HEADING},line=5::a`, `::error line=5::${LEFT_OUT}`],
      [`::error file=${HEADING},line=${HEADING},col=5::${TITLE}`, `::error col=5::${LEFT_OUT}`],
      [`::error line=5 ${HEADING},title=${HEADING}::a`, `::error::${LEFT_OUT}`],
    ] as const) {
      assert.equal(close(line) === said, true, said)
    }
    // A legitimate one stays as it came, also with a word of the interface or one inside another name.
    for (const title of [
      "a group > a title",
      "a group > About",
      "a group > pt-BR",
      `a group > opens ${HEADING}`,
    ]) {
      const named = `title=[functional] ${file} > ${title}`
      const line = `::error ${place},${named},line=55,column=22::Error: a safe reason%0A - a%0A + b`
      assert.equal(isClosed(line), false, title)
    }
  })

  it("are left out when a single word is a name with what a runner says after it", () => {
    for (const line of [
      `- \`a group > ${HEADING}\` (**passed on retry 1 out of 1**)`,
      `- [\`a group > ${HEADING}\`](https://example.com/a) (passed on retry 1 out of 3)`,
      ` × ${HEADING} 3ms (retry x1)`,
      ` ✓ ${HEADING} (retry x1) (repeat x2)`,
      ` ✓ ${HEADING} (12)`,
      `﹣ ${HEADING} (0.1ms) # SKIP`,
    ]) {
      assert.equal(isClosed(line), true)
    }
    for (const line of [` ✓ ${HEADING}s (12)`, ` × opens ${HEADING} 3ms (retry x1)`]) {
      assert.equal(isClosed(line), false)
    }
  })

  it("are left out when what an error says is only a single word, and its other lines stay", () => {
    const file = "apps/web/src/site/seo-origin.test.ts"
    const place = `file=/home/a/${file}`
    const end = `,title=[functional] ${file} > a title,line=55,column=22::`
    const stack = `    at a (/home/a/${file}:55:22)`
    for (const line of [
      `Error: opens ${HEADING} by the keys`,
      `Error: ${HEADING}s`,
      "Error: About",
      "Error: a safe reason",
      `::error ${place}${end}Error: opens ${HEADING} by the keys%0A ❯ ${file}:55:22%0A`,
      stack,
    ]) {
      assert.equal(isClosed(line), false)
    }
    const message = (said: string) => `Error: ${said}\n${stack}\n\nError: a safe reason`
    const forms: Record<string, boolean> = {
      "an error": isClosed(`Error: ${HEADING}`),
      "an error inside a runner": isClosed(
        `\u001b[31m   \u001b[1mError\u001b[22m: ${HEADING}\u001b[39m`
      ),
      "an error with a code": isClosed(`AssertionError [ERR_ASSERTION]: ${HEADING}`),
      "a cause": isClosed(`  [cause]: Error: ${HEADING}`),
      "an error without its stack": isClosed(`  [cause]: [Error: ${HEADING}] {`),
      "a received value": isClosed(`Received: ${HEADING}`),
      "an annotation with a neutral title":
        close(`::error ${place}${end}Error: ${HEADING}%0A ❯ ${file}:55:22%0A`) ===
        `::error ${place},line=55,column=22::${LEFT_OUT}`,
      "a message of a summary or a report":
        closedText(message(HEADING), close) === message("").replace("Error: ", LEFT_OUT),
    }
    // Only the names of the forms: a failure here does not say a line.
    const open = Object.keys(forms).filter((name) => !forms[name])
    assert.deepEqual(open, [])
  })

  it("cost little when a long line has many signs of a value, and still have the last one", () => {
    const many = 512 * 1024 - 64
    const started = performance.now()
    assert.equal(isClosed(`${": ".repeat(many)}${HEADING}`), true)
    assert.equal(isClosed(`Error: ${HEADING}${"]".repeat(many)}`), true)
    assert.equal(isClosed(`${": ]".repeat(many / 2)}a`), false)
    assert.ok(performance.now() - started < 10_000)
  })

  it("are left out for a short sentence wherever it is, and not for its words", () => {
    const short = copyOf()
    const home = { heading: "Rá Ix", title: TITLE, description: DESCRIPTION }
    writeFileSync(join(short, "apps/web/seo/en.json"), JSON.stringify({ locale: "en", home }))
    const own = readClose(short)
    assert.equal(isClosed("✔ shows Rá Ix in dark (1ms)", own), true)
    assert.equal(isClosed("✔ shows DeRá Ixion, Rá and Ix (1ms)", own), false)
  })

  // A checkout whose English home has these texts.
  const closeWith = (home: { heading: string; title?: string; description?: string }) => {
    const own = copyOf()
    const texts = { title: TITLE, description: DESCRIPTION, ...home }
    const file = join(own, "apps/web/seo/en.json")
    writeFileSync(file, JSON.stringify({ locale: "en", home: texts }))
    return readClose(own)
  }
  const openIn = (lines: Readonly<Record<string, string>>, own: typeof close): string[] =>
    Object.entries(lines).flatMap(([name, line]) => (isClosed(line, own) ? [] : [name]))

  it("are left out when a text has no letter, and the signs of a runner are not one", () => {
    const signs = "\u{1F680}\u2728"
    const own = closeWith({ heading: signs })
    for (const line of [
      `✔ launches ${signs} at the end (1ms)`,
      `✔ ${signs} launches (1ms)`,
      "✔ \u{1F680} (1ms)",
      "✔ (1ms)",
      "✔",
      " × a group > \u2728\u{1F680} 3ms",
      "Error: ",
      "expected '' to be 'a'",
      "",
    ]) {
      assert.equal(isClosed(line, own), false, line)
    }
    const annotation = `::error file=/a/apps/web/a.test.ts,title=a > ${signs},line=5,column=2::a`
    const lines = {
      "a line": signs,
      "a value": `expected '${signs}' to be 'a'`,
      "a side of a difference": `- ${signs}`,
      "the other side, with its colors": `\u001b[31m+ ${signs}\u001b[39m`,
      "an error": `AssertionError [ERR_ASSERTION]: ${signs}`,
      "a cause": `  [cause]: [Error: ${signs}] {`,
      "a message under a name": `   → ${signs}`,
      "a name of Node": `✔ ${signs} (0.12ms)`,
      "a group of Node": `▶ ${signs}`,
      "a name of Vitest": ` × a group > ${signs} 3ms (retry x1)`,
      "a name of a summary": `- \`a group > ${signs}\` (passed on retry 1 out of 3)`,
      "an escape": `"\\ud83d\\ude80\\u2728"`,
      "an annotation": annotation,
    }
    assert.deepEqual(openIn(lines, own), [])
    const place = `::error file=/a/apps/web/a.test.ts,line=5,column=2::${LEFT_OUT}`
    assert.equal(own(annotation) === place, true)
    const message = `Error: ${signs}\n    at a.ts:1:2\nError: a safe reason`
    const said = `${LEFT_OUT}\n    at a.ts:1:2\nError: a safe reason`
    assert.equal(closedText(message, own) === said, true)
  })

  it("are left out with or without the sequences of a terminal that a text has", () => {
    const [red, bold, end] = ["\u001b[31m", "\u001b[1m", "\u001b[0m"]
    const heading = `${red}Quo${bold}kka${end}`
    const title = `Invented ${bold}title${end} of a page that nobody has`
    // The last one is nothing once it is read, and every line with colors has its sequences.
    const own = closeWith({ heading, title, description: "\u001b[32m \u001b[39m" })
    const neutral = [
      "\u001b[32m✔\u001b[39m shows the title of its language (0.3ms)",
      "\u001b[32m \u001b[39m",
      "a \u001b[32m \u001b[39m b",
      String.raw`expected '\u001b[32m \u001b[39m' to be 'a'`,
      "expected '' to be 'a'",
      `${red}opens Quokka by the keys${end}`,
      `${bold}Error: a safe reason${end}`,
      " ",
      "",
    ]
    const lines = {
      "a value without them": "expected 'Quokka' to be 'a'",
      "a value with them": `expected '${heading}' to be 'a'`,
      "a value with other ones": `expected 'Quo${red}kka${end}' to be 'a'`,
      "a value of JSON": `expected ${JSON.stringify(heading)} to be 'a'`,
      "a value of Node": String.raw`actual: '\x1B[31mQuo\x1B[1mkka\x1B[0m',`,
      "a side of a difference": `- ${heading}`,
      "the other side, escaped": String.raw`+ \u001b[31mQuo\u001b[1mkka\u001b[0m`,
      "an error": `Error: ${heading}`,
      "an error, escaped": String.raw`Error: \x1B[31mQuo\x1B[1mkka\x1B[0m`,
      "a name": `✔ ${heading} (0.12ms)`,
      "a sentence without them": `shows ${TITLE} in dark`,
      "a sentence with them": `shows ${title} in dark`,
      "a sentence of JSON": `shows ${JSON.stringify(title)} in dark`,
      "a part of a sentence": `[ 'e of a page that nobody' ]`,
      "a cut sentence": "expected 'Invented titl…' to be 'a'",
      "an annotation": `::error file=/a/b.ts,line=1::Error: ${heading}%0A`,
    }
    const closed = neutral
      .filter((line) => isClosed(line, own))
      .map((line) => neutral.indexOf(line))
    assert.deepEqual({ open: openIn(lines, own), closed }, { open: [], closed: [] })
    for (const line of Object.values(lines)) {
      assert.equal(/Invented|Quo|kka|nobody/.test(own(line)), false)
    }
  })

  it("are the only ones: a safe line stays as it is, with its colors", () => {
    const messages = JSON.parse(
      readFileSync(join(root, "apps/web/src/i18n/messages/en.json"), "utf8")
    ) as Record<string, Record<string, string>>
    const words = Object.values(messages).flatMap((group) =>
      Object.values(group).filter((text) => typeof text === "string")
    )
    assert.ok(words.length > 10)
    for (const line of [
      ...words.flatMap((text) => [text, `✔ ${text} (1ms)`, `expected '${text}' to be 'a'`]),
      "\u001b[32m✔\u001b[39m shows the title of its language (0.3ms)",
      `opens ${HEADING} by the keys, and the ${HEADING}s`,
      "Invented title of another page",
      'AssertionError: expected \'{"locale":"en","home":{"headi…\' to be \'a\'',
      "    at Object.<anonymous> (/a/scripts/a.test.mts:1:2)",
      "::error file=/a/b.ts,line=1::expected 1 to be 2%0A",
      "https://example.com/another?a=1%20b",
      "",
      "  ",
    ]) {
      assert.equal(isClosed(line), false, line)
    }
  })

  it("are known without a file of the texts, and by its bytes when it is not JSON", () => {
    const broken = copyOf()
    writeFileSync(join(broken, "apps/web/seo/en.json"), `{ "home": { "title": "${TITLE} not JSON`)
    rmSync(join(broken, "apps/web/seo/pt-BR.json"))
    rmSync(join(broken, "apps/web/test/content/site.json"))
    writeFileSync(join(broken, "apps/web/src/i18n/messages/en.json"), "{")
    const own = readClose(broken)
    assert.equal(isClosed(`expected '${TITLE} not JSON' to be 'a'`, own), true)
    assert.equal(isClosed(`actual: '${testHome.description}'`, own), true)
    assert.equal(isClosed("expected 1 to be 2", own), false)
    const none = mkdtempSync(join(holder, "none-"))
    assert.equal(isClosed("expected 1 to be 2", readClose(none)), false)
    assert.equal(isClosed("the mark fixture-7c1e90-site", readClose(none)), true)
  })

  it("leave the other lines of a message, and a text that is over many lines leaves none", () => {
    const text = closedText(`AssertionError: a\n- ${TITLE}\n+ b\n    at a.ts:1:2`, close)
    assert.equal(text === `AssertionError: a\n- ${TITLE}\n+ b\n    at a.ts:1:2`, false)
    assert.equal(text, `AssertionError: a\n${LEFT_OUT}\n+ b\n    at a.ts:1:2`)
    const safe = "AssertionError: a\n+ b\n\n    at a.ts:1:2\n"
    assert.equal(closedText(safe, close), safe)
    const wrapped = TITLE.replaceAll(" ", "\n")
    assert.equal(closedText(`a\n${wrapped}\nb`, close) === LEFT_OUT, true)
  })

  it("cost little for all the names of a run", () => {
    const started = performance.now()
    for (let index = 0; index < 20_000; index += 1) {
      close(`✔ says what the case number ${index} of a long list of cases does (0.12ms)`)
    }
    assert.ok(performance.now() - started < 10_000)
  })
})

describe("streams of a runner (CA-48)", { timeout: 10_000 }, () => {
  type Said = { stdout: string; stderr: string }
  const start = (grace?: number) => {
    const [stdout, stderr] = [new PassThrough(), new PassThrough()]
    const child = Object.assign(new EventEmitter(), { stdout, stderr })
    const said: Said = { stdout: "", stderr: "" }
    const sink = (name: keyof Said) =>
      new Writable({
        write: (chunk: Buffer, _, done) => {
          said[name] += chunk.toString()
          done()
        },
      })
    const to = { stdout: sink("stdout"), stderr: sink("stderr") }
    return { child, stdout, stderr, said, to, end: closeOutput(child, close, to, grace) }
  }
  const turn = () => new Promise((done) => setImmediate(done))

  it("say each line when it ends, whatever the pieces in which it comes", async () => {
    const { stdout, stderr, said, to, end } = start()
    const bytes = Buffer.from(`ação ${TITLE}\nsafe ação`)
    for (const byte of bytes) stdout.write(Buffer.from([byte]))
    stderr.write(`${DESCRIPTION}\n`)
    await turn()
    // The line that has not ended yet may still have a text.
    assert.equal(said.stdout === `${LEFT_OUT}\n`, true)
    stdout.write("\n")
    await turn()
    assert.equal(said.stdout === `${LEFT_OUT}\nsafe ação\n`, true)
    stdout.end(TITLE)
    stderr.end("the end")
    await end
    assert.equal(said.stdout === `${LEFT_OUT}\nsafe ação\n${LEFT_OUT}`, true)
    assert.equal(said.stderr === `${LEFT_OUT}\n${LEFT_OUT}\nthe end`, true)
    // The ones of this process go on.
    assert.deepEqual([to.stdout.writableEnded, to.stderr.writableEnded], [false, false])
  })

  it("keep no more than a line, and leave out one without an end", async () => {
    const { stdout, stderr, said, end } = start()
    const piece = "a".repeat(64 * 1024)
    for (let index = 0; index < 40; index += 1) {
      if (!stdout.write(piece)) await new Promise((done) => stdout.once("drain", done))
      await turn()
    }
    stdout.end(`${TITLE}\nnext\n`)
    stderr.end()
    await end
    assert.equal(said.stdout, "(a line that is too long was left out)\nnext\n")
  })

  it("wait for whoever reads, instead of keeping what was not read yet", async () => {
    const stdout = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, stderr: null })
    let read: (() => void) | undefined
    const slow = new Writable({ highWaterMark: 1, write: (_chunk, _, done) => void (read = done) })
    const end = closeOutput(child, close, { stdout: slow, stderr: slow })
    let refused = 0
    for (let index = 0; index < 50; index += 1) {
      if (!stdout.write(`${"safe ".repeat(4_000)}\n`)) refused += 1
      await turn()
    }
    assert.ok(refused > 0)
    assert.ok(slow.writableLength < 200_000)
    stdout.end()
    const reading = setInterval(() => read?.(), 0)
    try {
      await end
    } finally {
      clearInterval(reading)
    }
  })

  it("end with their process, also when another one that it started still has them", async () => {
    const { child, stdout, stderr, said, end } = start(20)
    stdout.write("safe\n")
    await turn()
    const started = performance.now()
    child.emit("exit")
    // Without it, a test that fails here would leave the streams open and never end.
    const late = setTimeout(() => {
      stdout.destroy(new Error("still open"))
      stderr.destroy()
    }, 2_000)
    await end.finally(() => clearTimeout(late))
    assert.ok(performance.now() - started < 1_500)
    assert.equal(said.stdout, "safe\n")
  })

  it("say that they could not be written", async () => {
    const stdout = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, stderr: null })
    const broken = new Writable({ write: (_chunk, _, done) => done(new Error("closed")) })
    const end = closeOutput(child, close, { stdout: broken, stderr: broken })
    stdout.write("safe\n")
    await assert.rejects(end, /closed/)
  })
})

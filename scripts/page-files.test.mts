// What is said of a malformed file with the texts of the pages before Prettier could quote it (Spec 005, CA-48). The
// files are invented ones in a folder of their own, and no failure here says what they have.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { after, describe, it } from "node:test"
import { check } from "prettier"

import { checkPageFiles, PAGE_FILES } from "./page-files.mts"

const ROOT = resolve(import.meta.dirname, "..")
const SECRET = "Quokka sentinel"
const SEO = "apps/web/seo/en.json"
const holder = mkdtempSync(join(tmpdir(), "page-files-"))
after(() => {
  rmSync(holder, { recursive: true, force: true })
})

const copyWith = (files: Readonly<Record<string, string | Buffer>>): string => {
  const root = mkdtempSync(join(holder, "checkout-"))
  for (const file of PAGE_FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), files[file] ?? "{}\n")
  }
  return root
}
const run = (root: string, asked: readonly string[] = []) => {
  const said: string[] = []
  const isRight = checkPageFiles(root, asked, (line) => said.push(line))
  return { isRight, said }
}

describe("files with the texts of the pages, before their format is checked (CA-48)", () => {
  it("are the ones of the site and the invented ones, and the ones of the checkout are right", () => {
    assert.equal(PAGE_FILES.length, 12)
    for (const file of PAGE_FILES) readFileSync(join(ROOT, file))
    assert.deepEqual(run(ROOT), { isRight: true, said: [] })
  })

  it("are refused by their name and place when they are malformed, without a word of them", () => {
    const malformed: Record<string, [text: string | Buffer, problem: string]> = {
      "a word without quotes": [
        `{\n  "home": { "title": ${SECRET} }\n}`,
        "is not valid JSON at line 2, column 22",
      ],
      "a text without its end": [
        `{\n  "title": "${SECRET}\n}`,
        "is not valid JSON at line 2, column 28",
      ],
      "a comma too many": [`{ "title": "${SECRET}", }`, "is not valid JSON at line 1, column 31"],
      "a comment": [`// ${SECRET}\n{}`, "is not valid JSON at line 1, column 1"],
      "a repeated key": [`{ "a": "${SECRET}", "a": 1 }`, "has a repeated key at line 1, column 27"],
      "bytes that are not a text": [
        Buffer.concat([Buffer.from(`"${SECRET}`), Buffer.from([0xff, 0x22])]),
        "cannot be read",
      ],
    }
    for (const file of [SEO, "apps/web/test/content/projects.json"]) {
      for (const [name, [text, problem]] of Object.entries(malformed)) {
        const { isRight, said } = run(copyWith({ [file]: text }))
        assert.equal(isRight, false, name)
        assert.equal(said.join("\n").includes("Quokka"), false, name)
        assert.equal(said.join("\n").includes(holder), false, name)
        assert.equal(said[0] === `${file}: ${problem}`, true, name)
        assert.equal(said.length, 1, name)
      }
    }
    const root = copyWith({ [SEO]: "{" })
    rmSync(join(root, "apps/web/seo/pt-BR.json"))
    assert.deepEqual(run(root).said, [
      `${SEO}: is not valid JSON at line 1, column 2`,
      "apps/web/seo/pt-BR.json: cannot be read",
    ])
  })

  it("are only the ones of a commit when it names its files, by any kind of path", () => {
    const root = copyWith({ [SEO]: "{" })
    const others = ["apps/web/tsconfig.json", "README.md", "apps/web/seo/pt-BR.json"]
    assert.deepEqual(run(root, others), { isRight: true, said: [] })
    assert.equal(run(root, [...others, join(root, SEO)]).isRight, false)
    assert.equal(run(root, [SEO]).isRight, false)
  })

  it("can be read by Prettier once they are accepted, so it has nothing to quote", async () => {
    for (const text of [
      `{ "title": "${SECRET} </script> \\u0061 \\" \u2028 \u{1F600}" }`,
      `\r\n{"a":[1e5,-0,null,true,{"a":""}]}\t`,
      `"${SECRET}"`,
      "0",
    ]) {
      assert.equal(run(copyWith({ [SEO]: text })).isRight, true)
      assert.equal(typeof (await check(text, { parser: "json" })), "boolean")
    }
  })
})

describe("the format of the repository in the CI and in a commit (CA-48)", () => {
  it("is still checked for every file, and only after these ones are read", () => {
    const workflows = ["ci", "docs", "release"].map((name) =>
      readFileSync(join(ROOT, `.github/workflows/${name}.yml`), "utf8")
    )
    const steps = workflows
      .flatMap((text) => text.split("\n"))
      .filter((line) => /prettier|\bformat\b|page-files/.test(line) && !/^\s*#/.test(line))
      .map((line) => line.trim())
    assert.deepEqual(steps, ["- run: node scripts/page-files.mts", "- run: pnpm format:check"])
    const [product = ""] = workflows
    // One right after the other: a step that fails stops its job.
    assert.match(product, /- run: node scripts\/page-files\.mts\n {6}- run: pnpm format:check\n/)

    const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>
    }
    assert.equal(scripts["format:check"], "prettier --check .")
    const ignored = readFileSync(join(ROOT, ".prettierignore"), "utf8").split("\n")
    assert.deepEqual(
      ignored.filter((line) => /json|seo|content/.test(line)),
      ["apps/web/src/deploy/vercel.schema.json"]
    )

    // The nearest configuration is the one of these files, and it runs in its own folder, in this order.
    const staged = JSON.parse(
      readFileSync(join(ROOT, "apps/web/.lintstagedrc.json"), "utf8")
    ) as Record<string, string[]>
    const ofJson = Object.entries(staged).filter(([glob]) => glob.includes("json"))
    assert.deepEqual(
      ofJson.map(([, commands]) => commands),
      [["node ../../scripts/page-files.mts", "prettier --write"]]
    )
  })
})

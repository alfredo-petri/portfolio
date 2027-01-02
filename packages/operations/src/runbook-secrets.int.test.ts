import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { functionsOf } from "./testing/runbook-mutants.ts"

const SENTINEL = "SENTINEL"
const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)
const COMPOSE = fileURLToPath(new URL("../../../infra/compose/", import.meta.url))
const FILE = "infra/compose/compose.production.yml"
const production = readFileSync(join(COMPOSE, "compose.production.yml"), "utf8")
// What the production file asks for, with values that name no image and no secret.
const REQUIRED = [...new Set([...production.matchAll(/\$\{(\w+):\?/g)].map(([, name]) => name!))]
  .map((name) => `${name}=${name.endsWith("_IMAGE") ? "none.invalid/none" : "x"}\n`)
  .join("")

// The real Docker CLI and Compose, behind the real guard: both read the files before anything else.
// When a version stops repeating a line, its control below fails, and the guide can be simpler.
describe("secrets in what Docker says of the files of the host (Spec 004, 8.2)", () => {
  let root: string
  const bash = (text: string, ...args: string[]) => {
    const names = [
      "docker_known",
      "dk",
      "refuse",
      "exists",
      "absent",
      "read_project",
      "run_job",
      "env_ok",
    ]
    const functions = functionsOf(guide, names)
      .replaceAll("/etc/portfolio", join(root, "etc"))
      .replaceAll("/opt/portfolio", root)
    const { status, stdout, stderr } = spawnSync(
      "bash",
      [
        "-c",
        `STACK=p PROJECT= PROJECT_VOLUME=\nENDPOINT=unix:///nonexistent.sock\n${functions}\n${text}`,
        "bash",
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 60_000,
        env: { PATH: process.env.PATH, HOME: root, DOCKER_HOST: "unix:///nonexistent.sock" },
      }
    )
    return { status, stdout, said: `${stdout}${stderr}` }
  }
  const write = (files: Record<string, string>): void => {
    for (const [name, text] of Object.entries(files)) {
      // Without what the project requires, that would be the only thing to refuse.
      const whole = name === "portfolio.env" ? REQUIRED + text : text
      writeFileSync(join(root, "etc", name), whole)
    }
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "portfolio-secrets-"))
    mkdirSync(join(root, "etc"))
    mkdirSync(join(root, "infra/compose"), { recursive: true })
    for (const name of ["release-images.sh", "frozen-config.py"]) {
      copyFileSync(join(COMPOSE, name), join(root, "infra/compose", name))
    }
    // The production file. The job has a file with another name, which no message may tell.
    writeFileSync(
      join(root, FILE),
      production
        .replaceAll("/etc/portfolio/erasure-export.env", "/etc/portfolio/job.env")
        .replaceAll("/etc/portfolio/", `${join(root, "etc")}/`)
    )
    write({ "portfolio.env": "ONE=1\n", "api.env": "TWO='pa$$word'\n", "job.env": "THREE=3\n" })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  // The project comes by its own channel to a variable of Bash, and only Bash looks for a text in it. The
  // test gets one word or none, so a failure shows nothing of the project either.
  const readsWith = (...texts: string[]) => {
    const { status, said } = bash(
      `read_project || exit 4
for text; do [[ $PROJECT == *"$text"* ]] || exit 3; done
echo found`,
      ...texts
    )
    return { status, isOnlyTheWord: said === "found\n", isSilent: said === "" }
  }
  const FOUND = { status: 0, isOnlyTheWord: true, isSilent: false }
  const MISSING = { status: 3, isOnlyTheWord: false, isSilent: true }
  const ONLY = "só a exportação final e os dois backups rodam por aqui\n"

  it("says nothing of the files that Compose accepts, and goes on", () => {
    // Compose writes two for each $, so this is the value as the file has it.
    expect(readsWith("THREE", "pa$$$$word")).toEqual(FOUND)
    expect(readsWith("THREE", "from-signoz")).toEqual(MISSING)
    write({ "signoz.env": "PORTFOLIO_POSTGRES_ADMIN_USER=from-signoz\n" })
    expect(readsWith("THREE", "from-signoz")).toEqual(FOUND)
  })

  it("gives no other command to Compose, with the real files and before reading them", () => {
    write({ "api.env": `TWO='${SENTINEL}'\n` })
    for (const args of [
      ...["", "config", "config --format json", "run -T --rm --no-deps erasure-export"],
      ...["pre-migration-backup", "erasure-export config", "backup local-backup"],
    ]) {
      const { status, said } = bash(`run_job ${args} && exit 5; [ -z "$PROJECT" ] && echo unread`)
      expect({ status, isOnlyTheRefusal: said === `unread\n${ONLY}` }, args).toEqual({
        ...{ status: 0, isOnlyTheRefusal: true },
      })
    }
    // The same files are read by the function that keeps them.
    expect(readsWith(SENTINEL)).toEqual(FOUND)
  })

  // What each one repeats today, or null for what it does not.
  it.each([
    ["portfolio.env", `ONE=1\n!TOKEN=${SENTINEL}\n`, true, /: portfolio\.env, line \d/],
    ["portfolio.env", `ONE="${SENTINEL}\nTWO=2\n`, true, /: portfolio\.env, line \d/],
    ["portfolio.env", `ONE=pa$${SENTINEL}\n`, true, /a value has a \$ outside single quotes/],
    [
      "portfolio.env",
      `ONE=pa\${${SENTINEL}\n`,
      true,
      /: a line of an environment file is not valid$/m,
    ],
    ["portfolio.env", `ONE=1\nBROKEN ${SENTINEL}\n`, false, /: portfolio\.env, line \d/],
    ["signoz.env", `!TOKEN=${SENTINEL}\n`, true, /: signoz\.env, line \d/],
    ["api.env", `!TOKEN=${SENTINEL}\n`, true, /: api\.env, line \d/],
    ["job.env", `THREE='${SENTINEL}\n`, true, /: a file of the configuration, line \d/],
    [
      "job.env",
      `KEY=-----BEGIN\n${SENTINEL}+/==\n`,
      true,
      /: a file of the configuration, line \d/,
    ],
  ])("does not repeat what Compose says of %s with %j", (file, text, isRepeated, says) => {
    write({ [file]: text })
    const raw = bash(
      `dk compose --env-file "$1/etc/portfolio.env" ${file === "signoz.env" ? '--env-file "$1/etc/signoz.env"' : ""} -f "$1/${FILE}" --profile jobs config --quiet`,
      root
    )
    expect(raw.said.includes(SENTINEL)).toBe(isRepeated)
    for (const command of ["read_project", "run_job erasure-export"]) {
      const { status, said } = bash(command)
      expect(
        {
          ...{ fails: status !== 0, tells: says.test(said) },
          ...{ hides: !said.includes(SENTINEL), namesNoFile: !said.includes("job.env") },
        },
        command
      ).toEqual({ fails: true, tells: true, hides: true, namesNoFile: true })
    }
  })

  // Why the guard gives no line for the template that does not end. A failure here says only which part of
  // the form is different, and never the words of Compose.
  it("is told the file and no line by Compose for a template that does not end", () => {
    write({ "portfolio.env": `ONE=pa\${${SENTINEL}\n` })
    const { status, said } = bash(
      `dk compose --env-file "$1/etc/portfolio.env" -f "$1/${FILE}" --profile jobs config --quiet`,
      root
    )
    expect({
      fails: status !== 0,
      namesTheFile: said.includes(`failed to read ${join(root, "etc/portfolio.env")}: `),
      tellsTheKind: said.includes("Invalid template"),
      hasALine: /\bline \d/.test(said),
    }).toEqual({ fails: true, namesTheFile: true, tellsTheKind: true, hasALine: false })
  })

  it.each([
    `=${SENTINEL}\n`,
    `A=1\nTWO WORDS ${SENTINEL}\n`,
    `A=1\n${SENTINEL} WORD=1\n`,
    Buffer.concat([Buffer.from(`A=${SENTINEL}`), Buffer.from([0xff, 0x0a])]),
  ])("does not let docker run read %j", (text) => {
    const file = join(root, "etc", "job.env")
    writeFileSync(file, text)
    // It stops at the file, before any image.
    const raw = spawnSync(
      "docker",
      [
        ...["--context", process.env.PORTFOLIO_DOCKER_CONTEXT ?? "default"],
        ...["run", "--rm", "--network", "none", "--env-file", file, "none.invalid/none"],
      ],
      { encoding: "utf8", timeout: 60_000 }
    )
    expect(raw.status).not.toBe(0)
    // Of bytes that are not text it shows the line as numbers.
    const repeated = typeof text === "string" ? SENTINEL : "invalid utf8 bytes"
    expect(raw.stderr.includes(repeated)).toBe(true)
    const { status, said } = bash('env_ok "$1"', file)
    expect({
      ...{ status, tells: /linha \d: use NOME=valor/.test(said), hides: !said.includes(SENTINEL) },
    }).toEqual({ status: 1, tells: true, hides: true })
  })

  it("accepts the files of the guide, and an unreadable one is not an empty one", () => {
    const file = join(root, "etc", "job.env")
    for (const text of ["", "# comment\n\nA=1\nB_2=x y = $z 'ç'\nC=\n", "A=1"]) {
      writeFileSync(file, text)
      expect(bash('env_ok "$1"', file).said, text).toBe("")
    }
    expect(bash('env_ok "$1"', join(root, "missing")).said).toContain("não deu para ler")
  })
})

import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { readRunbook } from "./testing/runbook.ts"

const SENTINEL = "SENTINEL"
const guide = readFileSync(
  fileURLToPath(new URL("../../../aicontext/infraestrutura.md", import.meta.url)),
  "utf8"
)

// The real Docker CLI and Compose: both read the files before anything else.
// When a version stops repeating a line, its control below fails, and the guide can be simpler.
describe("secrets in what Docker says of the files of the host (Spec 004, 8.2)", () => {
  let root: string
  const script = readRunbook(guide).sh[0]!
  const functionOf = (name: string): string => {
    const found = new RegExp(`^${name}\\(\\) \\{(?:.*\\}|[^]*?\\n\\})`, "m").exec(script)
    if (!found) throw new Error(`the guide has no function ${name}`)
    return found[0]
  }
  const bash = (text: string, ...args: string[]) => {
    const names = ["refuse", "exists", "absent", "compose", "compose_refused", "env_ok"]
    const functions = names
      .map(functionOf)
      .join("\n")
      .replaceAll("/etc/portfolio", join(root, "etc"))
      .replaceAll("/opt/portfolio/infra/compose/compose.production.yml", join(root, "compose.yml"))
      .replaceAll("/opt/portfolio", root)
    const { status, stdout, stderr } = spawnSync(
      "bash",
      ["-c", `STACK=p\ndk() { docker "$@"; }\n${functions}\n${text}`, "bash", ...args],
      {
        encoding: "utf8",
        timeout: 60_000,
        env: { PATH: process.env.PATH, HOME: root, DOCKER_HOST: "unix:///nonexistent.sock" },
      }
    )
    return { status, stdout, said: `${stdout}${stderr}` }
  }
  const write = (files: Record<string, string>): void => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, "etc", name), text)
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "portfolio-secrets-"))
    mkdirSync(join(root, "etc"))
    writeFileSync(
      join(root, "compose.yml"),
      `services:
  api:
    image: x
    environment: { ONE: "\${ONE:-default}" }
    env_file: [{ path: ${join(root, "etc/api.env")}, required: false }]
  job:
    image: x
    profiles: [jobs]
    env_file: [{ path: ${join(root, "etc/job.env")}, required: false }]
`
    )
    write({ "portfolio.env": "ONE=1\n", "api.env": "TWO='pa$$word'\n", "job.env": "THREE=3\n" })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("says nothing of the files that Compose accepts, and goes on", () => {
    const { status, stdout } = bash("compose config")
    expect(status).toBe(0)
    expect(stdout).toContain("THREE")
    write({ "signoz.env": "ONE=from-signoz\n" })
    expect(bash("compose config").stdout).toContain("from-signoz")
  })

  // What each one repeats today, or null for what it does not.
  it.each([
    ["portfolio.env", `ONE=1\n!TOKEN=${SENTINEL}\n`, true, /portfolio\.env, perto da linha \d/],
    ["portfolio.env", `ONE="${SENTINEL}\nTWO=2\n`, true, /portfolio\.env, perto da linha \d/],
    ["portfolio.env", `ONE=pa$${SENTINEL}\n`, true, /um valor com \$/],
    ["portfolio.env", `ONE=pa\${${SENTINEL}\n`, true, /mensagem dele foi omitida/],
    ["portfolio.env", `ONE=1\nBROKEN ${SENTINEL}\n`, false, /portfolio\.env, perto da linha \d/],
    ["signoz.env", `!TOKEN=${SENTINEL}\n`, true, /signoz\.env, perto da linha \d/],
    ["api.env", `!TOKEN=${SENTINEL}\n`, true, /api\.env, perto da linha \d/],
    ["job.env", `THREE='${SENTINEL}\n`, true, /job\.env, perto da linha \d/],
    ["job.env", `KEY=-----BEGIN\n${SENTINEL}+/==\n`, true, /job\.env, perto da linha \d/],
  ])("does not repeat what Compose says of %s with %j", (file, text, isRepeated, says) => {
    write({ [file]: text })
    const raw = bash(
      `dk compose --env-file "$1/etc/portfolio.env" ${file === "signoz.env" ? '--env-file "$1/etc/signoz.env"' : ""} -f "$1/compose.yml" --profile jobs config --quiet`,
      root
    )
    expect(raw.said.includes(SENTINEL)).toBe(isRepeated)
    for (const command of ["config", "run --rm job"]) {
      const { status, said } = bash(`compose ${command}`)
      expect(status, command).not.toBe(0)
      expect(said, command).not.toContain(SENTINEL)
      expect(said, command).toMatch(says)
    }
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
    expect(raw.stderr).toMatch(typeof text === "string" ? SENTINEL : /invalid utf8 bytes/)
    const checked = bash('env_ok "$1"', file)
    expect(checked.status).toBe(1)
    expect(checked.said).toMatch(/linha \d: use NOME=valor/)
    expect(checked.said).not.toContain(SENTINEL)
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

// Real nftables validation of infra/firewall/portfolio.nft in a disposable network namespace
// (Compose job; Spec 004, 3.1 and review round 1). The container is the isolated netns; no host
// firewall state is touched.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"

import { docker, removeDirectory, sandbox } from "../helpers/fixture.mts"

const ROOT = resolve(import.meta.dirname, "../../../..")
const RULES = join(ROOT, "infra/firewall/portfolio.nft")
const NFT_DOCKERFILE = join(ROOT, "infra/compose/test/fixtures/nft/Dockerfile")
const IMAGE = `portfolio-p3m-nft-test:${process.pid}`

const runNft = (
  directory: string,
  script: string
): { status: number | null; stdout: string; stderr: string } =>
  docker(
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--cap-add",
      "NET_ADMIN",
      "-v",
      `${directory}:/rules`,
      "--entrypoint",
      "sh",
      IMAGE,
      "-c",
      script,
    ],
    { allowFailure: true, timeout: 60_000 }
  )

describe(
  "firewall ruleset and atomic reload in a disposable netns (T02/T07/T44)",
  {
    timeout: 180_000,
  },
  () => {
    it("passes nft -c, replaces the table atomically, removes deleted destinations and is idempotent", () => {
      docker(["build", "-t", IMAGE, "-f", NFT_DOCKERFILE, dirname(NFT_DOCKERFILE)])
      const directory = sandbox("nft-rules")
      try {
        const source = readFileSync(RULES, "utf8")
        writeFileSync(join(directory, "portfolio.nft"), source)
        const removedDestination = "159.69.66.229/32"
        assert.ok(source.includes(removedDestination))
        writeFileSync(
          join(directory, "modified.nft"),
          source.replace(`      ${removedDestination}, `, "")
        )
        writeFileSync(join(directory, "broken.nft"), `${source}\nthis is not nft syntax\n`)

        const result = runNft(
          directory,
          [
            "set -eu",
            "nft -c -f /rules/portfolio.nft",
            "nft -f /rules/portfolio.nft",
            "nft list ruleset > /rules/first.rules",
            "nft -f /rules/portfolio.nft",
            "nft list ruleset > /rules/second.rules",
            "cmp /rules/first.rules /rules/second.rules",
            "nft -f /rules/modified.nft",
            "nft list ruleset > /rules/modified.rules",
            "if grep -q '159.69.66.229' /rules/modified.rules; then exit 11; fi",
            "if [ \"$(grep -c 'table inet portfolio {' /rules/modified.rules)\" != 1 ]; then exit 12; fi",
            "nft -f /rules/broken.nft >/dev/null 2>&1 && exit 13 || true",
            "nft list ruleset > /rules/after-broken.rules",
            "nft -f /rules/portfolio.nft",
            "nft list ruleset > /rules/restored.rules",
            "cmp /rules/first.rules /rules/restored.rules",
          ].join("\n")
        )
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
        const restored = readFileSync(join(directory, "restored.rules"), "utf8")
        assert.equal((restored.match(/table inet portfolio \{/g) ?? []).length, 1)
        assert.equal((restored.match(/chain input \{/g) ?? []).length, 1)
        const broken = readFileSync(join(directory, "after-broken.rules"), "utf8")
        assert.equal(broken, readFileSync(join(directory, "modified.rules"), "utf8"))
      } finally {
        removeDirectory(directory)
        docker(["rmi", "-f", IMAGE], { allowFailure: true })
      }
    })

    it("rejects syntactically invalid mutations with nft -c", () => {
      docker(["build", "-t", IMAGE, "-f", NFT_DOCKERFILE, dirname(NFT_DOCKERFILE)])
      const directory = sandbox("nft-invalid")
      try {
        const source = readFileSync(RULES, "utf8")
        writeFileSync(join(directory, "portfolio.nft"), source)
        writeFileSync(
          join(directory, "invalid.nft"),
          source.replace("chain input {", "chain input")
        )
        const result = runNft(
          directory,
          "nft -c -f /rules/portfolio.nft && ! nft -c -f /rules/invalid.nft"
        )
        assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
      } finally {
        removeDirectory(directory)
        docker(["rmi", "-f", IMAGE], { allowFailure: true })
      }
    })
  }
)

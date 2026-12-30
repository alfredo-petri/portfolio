import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { PRODUCT_SERVICES, REQUIRED_UNITS } from "../../../systemd/validate.mts"
import { productionSource, ROOT } from "../helpers/compose.mts"

const GUIDE = readFileSync(join(ROOT, "aicontext/infraestrutura.md"), "utf8")
const OPERATOR = "Preenchido pelo operador"

type Entry = { source: string; target: string }

const readInventory = (guide: string): Entry[] =>
  [...guide.matchAll(/^\| (?:`(infra\/[^`]+)`|(Preenchido pelo operador)) \| `([^`]+)` \|$/gm)].map(
    ([, file, operator, target]) => ({ source: file ?? operator ?? "", target: target ?? "" })
  )

const units = REQUIRED_UNITS.map((name): [string, string] => [
  name,
  readFileSync(join(ROOT, "infra/systemd", name), "utf8"),
])

// Host files that the Compose file and the units read.
const required = [
  ...REQUIRED_UNITS.map((name) => `/etc/systemd/system/${name}`),
  "/etc/tmpfiles.d/portfolio.conf",
  // Called by release-images.sh, which looks for it beside itself.
  "/opt/portfolio/infra/compose/postgres-volume.sh",
  ...new Set(
    [productionSource(), ...units.map(([, text]) => text)]
      .join("\n")
      .match(/\/(?:opt|etc)\/portfolio\/[\w./-]*\w/g)
  ),
]

const inventoryErrors = (entries: Entry[]): string[] => {
  const covers = ({ target }: Entry, path: string) =>
    target === path || target === `${path}/` || (target.endsWith("/") && path.startsWith(target))
  return [
    ...required
      .filter((path) => !entries.some((entry) => covers(entry, path)))
      .map((path) => `the inventory misses ${path}`),
    ...entries
      .filter(({ source }) => source !== OPERATOR && !existsSync(join(ROOT, source)))
      .map(({ source }) => `the inventory lists the missing file ${source}`),
    // A repository file mounted from /opt must exist under the copied path.
    ...required
      .filter((path) => path.startsWith("/opt/portfolio/"))
      .filter((path) => !existsSync(join(ROOT, path.replace("/opt/portfolio/", ""))))
      .map((path) => `${path} has no file in the repository`),
  ]
}

describe("preparation of the images in the infrastructure guide (CA-40)", () => {
  it("checks the same Compose command and services as portfolio.service", () => {
    const section = /^### Imagens antes de iniciar.*?(?=^### )/ms.exec(GUIDE)?.[0] ?? ""
    const joined = section.replace(/\\\n\s*/g, "")
    assert.ok(joined.includes(`services="${PRODUCT_SERVICES.join(" ")}"`))
    const stack = units.find(([name]) => name === "portfolio.service")?.[1] ?? ""
    const [, check = ""] = /^ExecStart=\/bin\/(sh \S*release-images\.sh .*)$/m.exec(stack) ?? []
    // The unit has the second file in its environment, and the operator gives it to Compose.
    const byHand = check
      .replace("release-images.sh up ", "release-images.sh check ")
      .replace("/usr/bin/docker --context ${PORTFOLIO_DOCKER_CONTEXT}", "docker --context default")
      .replace(" -f ", " --env-file /etc/portfolio/signoz.env -f ")
      .replace(PRODUCT_SERVICES.join(" "), "$services")
    assert.ok(byHand.startsWith("sh /opt/"), check)
    assert.ok(joined.includes(byHand), byHand)
    assert.ok(joined.indexOf("compose pull $services") < joined.indexOf(byHand))
  })
})

describe("deployment inventory of the infrastructure guide (T44)", () => {
  const entries = readInventory(GUIDE)

  it("lists every host file that the Compose file and the units use", () => {
    assert.deepEqual(inventoryErrors(entries), [])
  })

  it("fails when any entry is removed", () => {
    for (const removed of entries) {
      // The Nginx tree is loaded by the vhost of the host, which is not versioned as a unit.
      if (removed.target === "/etc/nginx/portfolio/") continue
      const errors = inventoryErrors(entries.filter((entry) => entry !== removed))
      assert.notDeepEqual(errors, [], `${removed.target} must be required`)
    }
  })
})

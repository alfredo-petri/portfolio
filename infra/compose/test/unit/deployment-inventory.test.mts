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
  // Called by release-images.sh, which looks for them beside itself.
  "/opt/portfolio/infra/compose/start-guard.py",
  "/opt/portfolio/infra/compose/frozen-config.py",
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
  const section = /^### Imagens antes de iniciar.*?(?=^### )/ms.exec(GUIDE)?.[0] ?? ""
  const examples = [...section.matchAll(/```sh\n([^]*?)```/g)]
    .map(([, code = ""]) => code.replace(/\\\n\s*/g, ""))
    .join("\n")
  const stack = units.find(([name]) => name === "portfolio.service")?.[1] ?? ""
  const starts = [
    ...stack.matchAll(/^Exec(Start|Reload)=\/bin\/(sh \S*release-images\.sh up .*)$/gm),
  ]
  const manualCompose = (command: string) =>
    // The unit has the second file in its environment, and the operator gives it to Compose.
    command
      .replace(
        "/usr/bin/docker --context ${PORTFOLIO_DOCKER_CONTEXT}",
        'docker --context "$context"'
      )
      .replace(" -f ", " --env-file /etc/portfolio/signoz.env -f ")

  it("checks the same Compose command and services as portfolio.service", () => {
    assert.deepEqual(
      starts.map(([, entry]) => entry),
      ["Start", "Reload"]
    )
    assert.equal(starts[0]?.[2], starts[1]?.[2])
    assert.doesNotMatch(stack, /^Exec.*\brelease-images\.sh[ \t]+prepare\b/m)
    assert.equal([...examples.matchAll(/^ *context=default$/gm)].length, 1)
    const [beforeCommands = ""] = section.split(/^ *```sh$/m)
    assert.match(beforeCommands, /não está liberada para uso em produção antes do M2/)
    assert.match(beforeCommands, /`pronto` confirma apenas o preparo das imagens/)
    assert.match(examples, new RegExp(`^\\s*services="${PRODUCT_SERVICES.join(" ")}"\\s*$`, "m"))
    const byHand = manualCompose(starts[0]?.[2] ?? "")
      .replace("release-images.sh up ", "release-images.sh prepare ")
      .replace(` -- ${PRODUCT_SERVICES.join(" ")}`, " -- $services")
    assert.equal([...examples.matchAll(/\brelease-images\.sh[ \t]+prepare\b/g)].length, 1)
    const preparations = [...examples.matchAll(/^ *(\S.*release-images\.sh prepare .+)$/gm)].map(
      ([, command = ""]) => command.split(/\s+&&\s+/)[0]
    )
    assert.deepEqual(preparations, [byHand])
    assert.doesNotMatch(examples, /(?:^|\s)pull(?:\s|$)/m, "no separate pull in the examples")
  })

  it("keeps the Compose function that the first installation uses to start just postgres", () => {
    const command = starts[0]?.[2]?.split("release-images.sh up ")[1]?.split(" -- ")[0]
    assert.ok(command, "the product unit supplies the Compose command")
    const [, body] = /^ *compose\(\) \{\n *([^\n]+)\n *\}$/m.exec(examples) ?? []
    assert.equal(body, `${manualCompose(command)} "$@"`)

    const [, notice = "", bootstrap] =
      /^\*\*Primeira instalação\.\*\*([^\n]*)\n\n```sh\n([^]*?)```/m.exec(GUIDE) ?? []
    assert.match(notice, /bloqueada em produção até o M2/)
    assert.match(notice, /`pronto` não autoriza criar o volume, subir o banco nem ativar a unidade/)
    assert.ok(bootstrap, "the guide has a separate first-installation example")
    assert.deepEqual(bootstrap.trim().split("\n"), [
      'docker --context "$context" volume create portfolio_postgres-data',
      "compose up --detach --wait postgres",
    ])
  })
})

describe("a start that waits for the operator, in the infrastructure guide (B2)", () => {
  const section = /^### Partida sem confirmação \(B2\).*?(?=^### )/ms.exec(GUIDE)?.[0] ?? ""
  const guard = "/usr/bin/python3 -I -B /opt/portfolio/infra/compose/start-guard.py"
  const part = (title: string): string =>
    new RegExp(`^#### ${title}\n.*?(?=^#{3,4} |(?![^]))`, "ms").exec(section)?.[0] ?? ""
  const shell = [...section.matchAll(/```sh\n([^]*?)```/g)].map(([, code = ""]) => code).join("")

  it("says that none of it is in production", () => {
    assert.match(section, /nada disto está instalado nem ativo em host/i)
    assert.match(section, /a unidade continua \[bloqueada em produção\]/)
  })

  it("uses only the two commands of the guard, and never removes its record by hand", () => {
    const calls = [...section.matchAll(/start-guard\.py (\w+)/g)].map(([, verb]) => verb)
    assert.deepEqual([...new Set(calls)].sort(), ["reconcile", "status"])
    assert.ok(shell.includes(`${guard} status\n`))
    assert.ok(shell.includes(`${guard} reconcile <attempt>\n`))
    assert.doesNotMatch(shell, /\b(?:rm|mv|truncate|restart)\b|start-guard\//)
    assert.match(section, /Nunca apague[^.]*à mão/)
  })

  it("tells what to do in each stage and with each answer that the guard has", () => {
    const source = readFileSync(join(ROOT, "infra/compose/start-guard.py"), "utf8")
    const rows = (title: string) =>
      [...part(title).matchAll(/^\| `(\w+)` \|/gm)].map(([, name = ""]) => name)
    const stages = /^STAGES = [({]([^)}]*)[)}]/m.exec(source)?.[1]?.match(/\w+/g) ?? []
    assert.ok(stages.length === 5, "the stages of the guard")
    assert.deepEqual(rows("O que fazer em cada etapa").sort(), [...stages].sort())
    assert.deepEqual(rows("O que a consulta responde"), ["0", "76", "75", "1"])
  })

  it("installs the unit, the scripts, tmpfiles.d and the runbook together, without a record", () => {
    const text = part("Instalar ou trocar a guarda")
    const files = [...text.matchAll(/`(\/[^`]+|~\/[^`]+)`/g)].map(([, file]) => file)
    for (const file of [
      ...["release-images.sh", "start-guard.py", "frozen-config.py", "postgres-volume.sh"].map(
        (name) => `/opt/portfolio/infra/compose/${name}`
      ),
      ...["/etc/systemd/system/portfolio.service", "/etc/tmpfiles.d/portfolio.conf"],
      "~/portfolio-restore.sh",
    ]) {
      assert.ok(files.includes(file), file)
    }
    assert.match(text, /não está liberada para produção/)
    assert.match(text, /sem restauração em andamento/)
    assert.match(text, /É proibido voltar a uma guarda anterior com marcador pendente/)
    const order = [
      ...[`${guard} status`, "systemd-tmpfiles --create /etc/tmpfiles.d/portfolio.conf"],
      "systemctl daemon-reload",
    ].map((command) => text.indexOf(command))
    assert.ok(
      order.every((at, index) => at > (order[index - 1] ?? 0)),
      order.join()
    )
    assert.doesNotMatch(text, /systemctl (?:start|reload|restart|enable)\b/)
  })

  it("stops by hand the eight services that a failed start left, and looks again after the boot", () => {
    const text = part("Parada manual")
    assert.ok(text.includes(`compose stop ${PRODUCT_SERVICES.join(" ")}\n`))
    assert.match(text, /depois do novo boot/)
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

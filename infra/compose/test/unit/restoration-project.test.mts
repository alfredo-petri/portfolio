// How the restoration runbook takes the project that release-images.sh gives it, and uses it (Spec 004, 8.5).
// The functions are the ones of the guide, by name: no block of it runs, and neither does the whole script.
// Everything around them is a stand-in: the functions that ask the host, the guard and Docker. Before Bash
// starts, their text is refused if it has a path out of the folder of the test or a program that is not one
// of these. What the guard itself does is proved in release-render.test.mts.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"

const GUIDE = readFileSync(
  resolve(import.meta.dirname, "../../../../aicontext/infraestrutura.md"),
  "utf8"
)
const VARS = GUIDE.slice(GUIDE.indexOf("<<'VARS'\n") + 9, GUIDE.indexOf("\nVARS\n") + 1)

// The functions that this file runs, and no other one.
const TESTED = [
  ...["refuse", "docker_known", "dk", "read_project", "run_job"],
  ...["stack_uses", "backup_restored", "release", "back_to_origin"],
]
const functionOf = (name: string): string | undefined =>
  new RegExp(`^${name}\\(\\) \\{(?:.*\\}(?: #.*)?$|[^]*?^\\}$)`, "m").exec(VARS)?.[0]
const functions = TESTED.flatMap((name) => functionOf(name) ?? [])
// Where the script empties what it keeps of the project, as it does with its other values.
const HEADER = VARS.split("\n").filter((line) => /^PROJECT(?:_VOLUME)?=(?:\s+#.*)?$/.test(line))

// What stands for the rest of the script. Each one writes down its call, and says this.
const NEIGHBORS: Record<string, string> = {
  ...{ chosen: "echo chosen", is_current: "", reserved_here: "", mine: "", claimed: "" },
  start_confirmed: "",
  ...{ origin_gone: "echo gone", new_volume_free: "", verified: "", open_stack: "" },
  ...{ unreleased: "", take_host: "", can_unseal: "", drop_restored: "", unseal_origin: "" },
  ...{ leave_host: "", healthy: "echo id-postgres" },
  // Programs of the host, which are functions here.
  ...{ date: "echo now", sync: "", mv: "", cat: "echo released" },
}
// These only answer, with Bash alone.
const ANSWERS = ["exists", "absent"]
const BUILTINS = ["[", "[[", ":", "echo", "export", "local", "printf", "return", "set"]
const ALLOWED = new Set([
  ...[...BUILTINS, ...TESTED, ...Object.keys(NEIGHBORS), ...ANSWERS],
  ...["docker", "/bin/sh"],
])

const PIECES = /"(?:[^"\\]|\\.)*"|'[^']*'|(?<=^|\s)#[^\n]*/g
// The first word of each command. What this does not understand ends as a word that is not allowed.
const commandsOf = (text: string): string[] =>
  text
    .replace(PIECES, (piece) => {
      if (piece.startsWith("#")) return ""
      assert.ok(!piece.startsWith('"') || !/\$\(|`/.test(piece), "a command inside quotes")
      return "Q"
    })
    .replace(/\\\n/g, " ")
    .replace(/^\w+\(\) \{/gm, "{ ")
    .replace(/\$\{[^}]*\}/g, "V")
    .replace(/\[\[.*?\]\]/g, "[[ Q")
    .replace(/\w+\+?=\([^()]*\)/g, "A=1")
    .split(/\n|;|&&|\|\||\||\$\(|\(|\)/)
    .flatMap((part) => {
      let rest = part.trim()
      const skipped = /^(?:(?:[{}!]|if|then|else|elif|fi|while|do|done)(?=\s|$)|\w+=\S*)\s*/
      while (skipped.test(rest)) rest = rest.replace(skipped, "")
      const word = /^\S+/.exec(rest)?.[0]
      return word === undefined || /^\d*[<>]/.test(word) ? [] : [word]
    })
// Refuses a text that could reach the host, before anything runs.
const assertClosed = (text: string, root: string): void => {
  const code = text.replace(PIECES, (piece) => (piece.startsWith("#") ? "" : piece))
  for (const [path] of code.matchAll(/(?<![\w}*.$%-])\/[A-Za-z][^\s"'();|&]*/g)) {
    const isKnown = path.startsWith(`${root}/`) || path === "/bin/sh" || path === "/dev/null"
    assert.ok(isKnown, `a path of the host: ${path}`)
  }
  assert.doesNotMatch(code, /(?<!=)~|\.\.\/|\$\{?(?:HOME|PATH)\b|`|<\(/, "another way to the host")
  assert.doesNotMatch(code, /(?<![&<>])&(?!&)/, "a command in the background")
  assert.doesNotMatch(
    code,
    /(?<=^|[\s;])(?:export\b(?! -n )|set\b(?! \+ax))/,
    "another option or export"
  )
  for (const word of commandsOf(text)) assert.ok(ALLOWED.has(word), `a program: ${word}`)
}
const placed = (text: string, root: string): string =>
  text
    .replaceAll("/etc/portfolio", `${root}/etc/portfolio`)
    .replaceAll("/opt/portfolio", `${root}/opt/portfolio`)

const SENTINEL = "SENTINEL"
const NEW = "portfolio-restored-2026-12-25"
const OLD = "portfolio_postgres-data"
const DIVERGES =
  "release images: the volume of the project is not the one that portfolio.env names\n"
const quote = (text: string): string => `'${text.replaceAll("'", String.raw`'\''`)}'`

// A project whose bytes a shell, printf or a second reading would change. Each reading has its number.
const VALUE = SENTINEL + ' $$x $${y} "quoted" \\n %s \\\\ *'
type Names = { network?: string; telemetry?: string }
const projectOf = (reading: number, volume = NEW, names: Names = {}): string => `name: portfolio
services:
  backup:
    environment:
      NUMBER: "${reading}"
      TOKEN: '${VALUE}'
networks:
  net-api-pg:
    name: ${names.network ?? "portfolio-net-api-pg"}
volumes:
  postgres-data:
    name: ${volume}
    external: true
  signoz-metadata-data:
    name: ${names.telemetry ?? "portfolio_signoz-metadata-data"}


`

type Scene = {
  // The volume of the database in the project, the one that portfolio.env names, which is the same unless
  // the test says another, and the other names of the project.
  volume?: string
  active?: string
  names?: Names
  // What comes by the descriptor 9 in the place of the whole answer, and the status of the guard.
  answer?: string
  status?: number
  says?: string
  // The neighbors that refuse, whether the restoration was released, and the files of the host.
  fails?: readonly string[]
  released?: boolean
  files?: readonly string[]
  endpoint?: string
  // What the shell of the operator brings.
  options?: string
  inherited?: (root: string) => Record<string, string>
  job?: { out?: string; err?: string; status?: number }
  // A mistake in the copy of the functions that this test runs.
  change?: (text: string) => string
}
const JOB = { out: "external backup completed: 20261226T030000Z-x\nno end", err: "job: why\nmore" }

const run = (body: string, scene: Scene = {}) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-restoration-"))
  try {
    const compose = join(root, "opt/portfolio/infra/compose")
    for (const path of ["bin", "home", "tmp", "etc/portfolio"]) {
      mkdirSync(join(root, path), { recursive: true })
    }
    mkdirSync(compose, { recursive: true })
    for (const name of scene.files ?? []) writeFileSync(join(root, "etc/portfolio", name), "")
    if (scene.released ?? true) writeFileSync(join(root, "done"), "")
    const { volume = NEW, names, endpoint = `unix://${root}/none` } = scene
    const active = scene.active ?? volume
    // As the real guard, it gives nothing when the project and portfolio.env name different volumes. With
    // an answer of its own, the test takes that check away, so the functions have to look by themselves.
    const refuses = active !== volume && scene.answer === undefined
    const { status, says = "" } = refuses ? { status: 1, says: DIVERGES } : { status: 0, ...scene }
    const calls = join(root, "calls")

    // Every opening of the files has a number, and the project of each one is another.
    const count = `n=1
while [ -e ${root}/read.$n ]; do n=$((n + 1)); done
: > ${root}/read.$n`
    const project = (to: string, first: string) => `case $n in
${[1, 2, 3, 4, 5, 6, 7, 8, 9]
  .map((number) => {
    const text = scene.answer ?? `${first}${projectOf(number, volume, names)}`
    return `  ${number}) printf '%s' ${quote(text)} ${to} ;;`
  })
  .join("\n")}
esac`
    writeFileSync(
      join(compose, "release-images.sh"),
      `echo guard >> ${calls}
printf '%s\\n' "$@" > ${root}/asked
export -p >> ${root}/exported
[ -p /proc/self/fd/9 ] || echo "the channel is not a pipe" >> ${root}/probes
echo "${SENTINEL} out of the channel"
${count}
${refuses ? ":" : project(">&9", `${volume}\n`)}
printf '%s' ${quote(says)} >&2
exit ${status}
`
    )
    const job = { ...JOB, status: 0, ...scene.job }
    writeFileSync(
      join(root, "bin/docker"),
      `#!/bin/sh
printf 'docker %s\\n' "$*" >> ${calls}
export -p >> ${root}/exported
[ ! -e /proc/self/fd/9 ] || echo "the client has the channel" >> ${root}/probes
case " $* " in
  *" -f - "*)
    { while IFS= read -r line; do printf '%s\\n' "$line"; done; printf '%s' "$line"; } > ${root}/given ;;
  *)
    # Without the project on its input, it opens the files again, whatever it is asked.
    ${count} ;;
esac
case " $* " in
  *" config --quiet "*) : ;;
  *" config "*) ${project("", "")} ;;
  *" run "*) printf '%s' ${quote(job.out)}; printf '%s' ${quote(job.err)} >&2; exit ${job.status} ;;
  *) echo unexpected >> ${calls}; exit 97 ;;
esac
`,
      { mode: 0o700 }
    )

    const original = functions.join("\n")
    const changed = scene.change?.(original) ?? original
    if (scene.change) assert.notEqual(changed, original, "the change is in the functions")
    const text = placed(changed, root)
    assertClosed(text, root)
    const neighbors = Object.entries(NEIGHBORS).map(([name, answer]) => {
      const ends = scene.fails?.includes(name) ? "return 1" : answer || ":"
      return `${name}() { printf '%s\\n' "${name} $*" >> ${calls}; ${ends}; }`
    })
    writeFileSync(
      join(root, "run.sh"),
      `FUNCNEST=20
enable -n . source eval exec kill trap command builtin
enable -n enable
STACK=portfolio ID=2026-12-25 LOST=no opening=
OLD=${OLD} NEW=${NEW} DONE=${root}/done ENDPOINT=${quote(endpoint)}
${HEADER.join("\n")}
${text}
${neighbors.join("\n")}
exists() { [ -e "$1" ]; }
absent() { [ ! -e "$1" ]; }
set -eu
${scene.options ?? ":"}
${body}
`
    )
    // -p: Bash takes no function, option or start file from the environment, which has nothing of the host.
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-p", join(root, "run.sh")], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...scene.inherited?.(root),
        ...{ PATH: join(root, "bin"), HOME: join(root, "home"), TMPDIR: join(root, "tmp") },
      },
    })
    const read = (name: string): string =>
      existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : ""
    const lines = (name: string): string[] =>
      read(name)
        .split("\n")
        .slice(0, -1)
        .map((line) => line.trim())
    const known =
      /^(?:bin|home|tmp|opt|etc|done|calls|asked|exported|probes|given|(?:run|start)\.sh|read\.\d)$/
    return {
      ...{ root, status: result.status, stdout: result.stdout, stderr: result.stderr },
      ...{ calls: lines("calls"), asked: lines("asked"), given: read("given") },
      ...{ exported: read("exported"), probes: read("probes") },
      readings: readdirSync(root).filter((name) => name.startsWith("read.")).length,
      // Anything that the functions left on the disk.
      left: [
        ...readdirSync(root).filter((name) => !known.test(name)),
        ...["home", "tmp"].flatMap((name) => readdirSync(join(root, name))),
      ],
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
type Result = ReturnType<typeof run>

// The only way to the client: the text of the reading, on the standard input.
const asks = (root: string, command: string): string =>
  `docker --host unix://${root}/none compose --project-name portfolio --project-directory ${root}/opt/portfolio --env-file /dev/null -f - --profile jobs ${command}`
const RUN = "run -T --rm --no-deps"
// The texts are synthetic, and a failure still says only what is wrong.
const tellsNothing = (result: Result, name: string): void => {
  for (const [place, text] of Object.entries({
    ...{ stdout: result.stdout, stderr: result.stderr, environment: result.exported },
    ...{ arguments: [...result.calls, ...result.asked].join("\n") },
  })) {
    assert.ok(!text.includes(SENTINEL), `${name}: nothing of the project in ${place}`)
  }
  assert.equal(result.probes, "", name)
  assert.deepEqual(result.left, [], `${name}: nothing on the disk`)
}

describe("the closed place where the functions of the runbook run", () => {
  it("has each function of the guide once, and none of its blocks", () => {
    for (const name of TESTED) {
      assert.ok(functionOf(name), `${name} is in the guide`)
      assert.equal(VARS.split(`\n${name}() {`).length, 2, `${name} is there once`)
    }
    assert.ok(functions.every((text) => /^\w+\(\) \{/.test(text) && text.trimEnd() === text))
    // The only lines out of a function: they empty what the script keeps of the project.
    assert.deepEqual(
      HEADER.map((line) => line.split("=")[0]),
      ["PROJECT", "PROJECT_VOLUME"]
    )
  })

  it("refuses a text with a path or a program of the host, without running it", () => {
    const root = "/private/of-the-test"
    assertClosed(placed(functions.join("\n"), root), root)
    for (const text of [
      ...["f() { /usr/bin/docker ps; }", "f() { cat </etc/passwd; }", "f() { : >/dev/tcp/x/1; }"],
      ...["f() { rm -r x; }", "f() { : && curl x; }", "f() { x=$(id); }", "f() { : | sudo x; }"],
      ...['f() { echo "$(id)"; }', "f() { echo `id`; }", "f() { : & }", "f() { : <(id); }"],
      ...["f() { eval x; }", "f() { exec x; }", "f() { . x; }", "f() { kill 1; }"],
      ...["f() { echo ~/x; }", "f() { echo ../x; }", "f() { PATH=/bin; }", "f() { command id; }"],
      ...["f() { if id; then :; fi; }", "f() { ! id; }", "f() { A=1 id; }", "f() {\n  id\n}"],
      ...["f() { case x in x) : ;; esac; }", "f() { /opt/portfolio/x; }", "f() { python3 x; }"],
      ...["f() { export X; }", "f() { set -x; }", "f() { active_volume; }", "f() { grep x y; }"],
    ]) {
      assert.throws(() => assertClosed(text, root), text)
    }
  })

  it("takes no function, option or start file from the environment", () => {
    // Each of these would leave a file, or a trace, if Bash took it.
    const inherited = (root: string) => {
      writeFileSync(join(root, "start.sh"), `: > ${root}/evil\n`)
      return {
        ...{ BASH_ENV: join(root, "start.sh"), ENV: join(root, "start.sh"), SHELLOPTS: "xtrace" },
        ...{ "BASH_FUNC_echo%%": `() { : > ${root}/evil; }`, PS4: "evil " },
      }
    }
    const result = run('refuse "only this"', { inherited })
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, "", "only this\n"])
    assert.deepEqual([result.calls, result.left], [[], []])
  })
})

describe("the project in the restoration runbook (Spec 004, 8.5)", () => {
  it("reads once, and gives the job the same bytes that were checked", () => {
    for (const [body, job] of [
      ["backup_restored backup", "backup"],
      ["backup_restored local-backup", "local-backup"],
      ["run_job erasure-export", "erasure-export"],
    ] as const) {
      const result = run(body)
      assert.equal(result.readings, 1, `${job}: one reading in the execution`)
      assert.ok(result.given === projectOf(1), `${job}: every byte, also the last line breaks`)
      assert.equal(result.calls.at(-1), asks(result.root, `${RUN} ${job}`))
      assert.equal(result.calls.filter((call) => call.startsWith("docker ")).length, 1, job)
      assert.equal(result.status, 0, job)
      tellsNothing(result, job)
    }
  })

  it("uses the project only in the shell that read it, so nothing reads it again", () => {
    // In a substitution or after a pipe, the reading would end with that shell.
    const uses = /(?:\$\(|[^|]\|)\s*(?:read_project|run_job|stack_uses|backup_restored)\b/
    assert.doesNotMatch(functions.join("\n"), uses)
    for (const [block] of GUIDE.matchAll(/^```sh\n\(\nset -eu\n[^]*?^\)\n```$/gm)) {
      assert.ok(!uses.test(block), "no block of the guide does it")
    }
  })

  it("keeps that reading for every later use in the same execution", () => {
    const again = "run_job erasure-export"
    const result = run(`stack_uses "$NEW"\nstack_uses "$NEW"\n${again} >/dev/null\n${again}`)
    assert.equal(result.readings, 1)
    assert.ok(result.given === projectOf(1), "the last job has the text of the only reading")
    assert.equal(result.calls.filter((call) => call.startsWith("docker ")).length, 2)
    tellsNothing(result, "four uses")
  })

  it("asks the guard by the address of the Docker, with the files of the units in their order", () => {
    for (const files of [["portfolio.env"], ["portfolio.env", "signoz.env"]]) {
      const { root, asked } = run('stack_uses "$NEW"', { files })
      const compose = `${root}/opt/portfolio/infra/compose/compose.production.yml`
      const given = asked.filter((_, at) => asked[at - 1] === "--env-file")
      assert.deepEqual(
        given,
        files.map((name) => `${root}/etc/portfolio/${name}`)
      )
      assert.deepEqual(asked.slice(0, 5), [
        "project",
        "docker",
        "--host",
        `unix://${root}/none`,
        "compose",
      ])
      for (const [option, value] of [
        ["--project-name", "portfolio"],
        ["--project-directory", `${root}/opt/portfolio`],
        ["-f", compose],
      ] as const) {
        assert.equal(asked[asked.indexOf(option) + 1], value, option)
      }
      assert.deepEqual(asked.slice(asked.indexOf("--")), [
        "--",
        "erasure-export",
        "backup",
        "local-backup",
      ])
    }
  })

  it("asks nothing without a Docker that the block chose", () => {
    for (const body of ['stack_uses "$NEW"', "run_job backup"]) {
      const { status, calls, stdout } = run(body, { endpoint: "" })
      assert.deepEqual([status, calls, stdout], [1, [], ""], body)
    }
  })

  for (const [side, volume, other] of [
    ["destination", NEW, OLD],
    ["origin", OLD, NEW],
  ] as const) {
    const body = `stack_uses ${volume}`
    it(`takes the ${side} by the volume of the database, and no other one`, () => {
      assert.equal(run(body, { volume }).status, 0, "the right one")
      // A longer or shorter name is another volume, in the file too.
      for (const near of [other, `${volume}-2`, volume.slice(0, -1)]) {
        assert.notEqual(run(body, { volume: near }).status, 0, near)
      }
    })

    for (const [name, names] of Object.entries<Names>({
      "nothing else": {},
      "a network": { network: volume },
      "another volume": { telemetry: volume },
    })) {
      // portfolio.env names the right volume, and the database of the project is on the other one.
      const scene: Scene = { volume: other, active: volume, names }
      it(`does not take the ${side} when the project has its name only in ${name}`, () => {
        const result = run(body, scene)
        assert.notEqual(result.status, 0, "the database is not there")
        tellsNothing(result, name)
      })

      it(`sees by itself that the ${side} is only in ${name}, after a guard that did not look`, () => {
        const answer = `${other}\n${projectOf(1, other, names)}`
        const result = run(body, { ...scene, answer })
        assert.notEqual(result.status, 0, "the database is not there")
        assert.ok(result.calls.includes("guard"), "the guard gave its answer")
        tellsNothing(result, name)
      })
    }
  }

  it("shows the refusal of the guard when the project and portfolio.env differ", () => {
    const result = run('stack_uses "$NEW"', { volume: OLD, active: NEW })
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, "", DIVERGES])
    assert.deepEqual(result.calls, ["guard"])
  })

  for (const [name, scene] of Object.entries<Scene>({
    "a failure with the whole answer": { status: 1 },
    "a failure in the middle": { status: 1, answer: `${NEW}\n${projectOf(1).slice(0, 90)}` },
    "a failure with nothing": { status: 3, answer: "" },
    "nothing, as if it ended well": { answer: "" },
    "only the volume": { answer: NEW },
    "the volume without a project": { answer: `${NEW}\n` },
    "the volume and blank lines": { answer: `${NEW}\n \n\n` },
    "a project without the volume": { answer: `\n${projectOf(1)}` },
  })) {
    it(`uses nothing of ${name}`, () => {
      const job = "run_job backup"
      // Neither at once, nor in a second use after the first one was refused.
      for (const body of ['stack_uses "$NEW"', job, `stack_uses "$NEW" || ${job}`]) {
        const result = run(body, scene)
        assert.notEqual(result.status, 0, body)
        assert.ok(result.calls.includes("guard"), `${body}: the guard was asked`)
        assert.ok(!result.calls.some((call) => call.startsWith("docker ")), `${body}: no client`)
        assert.equal(result.stdout, "", body)
        tellsNothing(result, body)
      }
    })
  }

  it("shows the refusal of the guard once, and nothing else", () => {
    const says = "release images: a synthetic refusal\n"
    for (const body of ['stack_uses "$NEW"', "backup_restored backup"]) {
      const { status, stdout, stderr } = run(body, { status: 1, answer: "", says })
      assert.deepEqual([status, stdout, stderr], [1, "", says], body)
    }
  })

  // The order in which each function asks, and that nothing comes after a refusal.
  const MANIFEST = ["chosen manifest", "is_current"]
  const HEALTHY = `healthy postgres --filter volume=${NEW}`
  it("runs a backup only after the owner, the release, the volume and the health, in this order", () => {
    const whole = [...MANIFEST, "guard", HEALTHY]
    const good = run("backup_restored backup")
    assert.deepEqual(good.calls, [...whole, asks(good.root, `${RUN} backup`)])
    for (const [name, scene, count] of [
      ["the reservation", { fails: ["chosen"] }, 1],
      ["another restoration", { fails: ["is_current"] }, 2],
      ["no release", { released: false }, 2],
      ["the guard", { status: 1 }, 3],
      ["another volume", { volume: OLD }, 3],
      ["the health", { fails: ["healthy"] }, 4],
    ] as const) {
      const { status, calls } = run("backup_restored backup", scene)
      assert.notEqual(status, 0, name)
      assert.deepEqual(calls, whole.slice(0, count), name)
    }
  })

  it("releases only after the owner and the volume, in this order", () => {
    const first = [...MANIFEST, "reserved_here", "start_confirmed", "mine volume", "guard"]
    const opens = (root: string) => [`sync ${root}`, `open_stack ${NEW}`, `cat ${root}/done`]
    const again = run("release")
    assert.deepEqual([again.status, again.calls], [0, [...first, ...opens(again.root)]])
    const fresh = run("release", { released: false })
    const writes = (root: string) => [
      ...["claimed", "new_volume_free", "verified", "date -u +%FT%TZ"],
      ...[`sync ${root}/done.new`, `mv ${root}/done.new ${root}/done`],
    ]
    assert.deepEqual(fresh.calls, [...first, ...writes(fresh.root), ...opens(fresh.root)])
    for (const [name, scene, count] of [
      ["a start in doubt", { fails: ["start_confirmed"] }, 4],
      ["another owner", { fails: ["mine"] }, 5],
      ["the guard", { status: 1 }, 6],
      ["another volume", { volume: OLD }, 6],
    ] as const) {
      for (const released of [true, false]) {
        const { status, calls } = run("release", { ...scene, released })
        assert.notEqual(status, 0, name)
        assert.deepEqual(calls, first.slice(0, count), name)
      }
    }
  })

  it("goes back to the origin only after its volume, and deletes nothing before that", () => {
    const whole = [
      "unreleased",
      "start_confirmed",
      "guard",
      "take_host",
      "can_unseal",
      "drop_restored",
    ]
    const { status, calls } = run("back_to_origin", { volume: OLD })
    const rest = ["unseal_origin", "leave_host", `open_stack ${OLD}`]
    assert.deepEqual([status, calls], [0, [...whole, ...rest]])
    for (const [name, scene, count] of [
      ["the phase", { volume: OLD, fails: ["unreleased"] }, 1],
      ["a start in doubt", { volume: OLD, fails: ["start_confirmed"] }, 2],
      ["the guard", { volume: OLD, status: 1 }, 3],
      ["another volume", { volume: NEW }, 3],
    ] as const) {
      const refused = run("back_to_origin", scene)
      assert.notEqual(refused.status, 0, name)
      assert.deepEqual(refused.calls, whole.slice(0, count), name)
    }
  })

  it("leaves the output and the status of the job as they are", () => {
    for (const status of [0, 1, 7, 125]) {
      const result = run("backup_restored local-backup", { job: { status } })
      assert.deepEqual([result.status, result.stdout, result.stderr], [status, JOB.out, JOB.err])
      const exported = run("run_job erasure-export", { job: { status } })
      assert.deepEqual(
        [exported.status, exported.stdout, exported.stderr],
        [status, JOB.out, JOB.err]
      )
    }
  })

  // Names that these functions use or could use. A variable that comes exported stays so with a new value.
  const NAMES = ["PROJECT", "PROJECT_VOLUME", "answer", "project", "config", "said", "options"]
  const inherited = () => Object.fromEntries(NAMES.map((name) => [name, NEW]))
  for (const [name, scene] of Object.entries<Scene>({
    "set -a": { options: "set -a" },
    "set -x": { options: "set -x" },
    "set -a and set -x": { options: "set -ax" },
    "names that come exported": { inherited },
    "all of it": { options: "set -ax", inherited },
  })) {
    it(`tells nothing of the project with ${name}`, () => {
      for (const body of ["backup_restored backup", 'stack_uses "$NEW"\nrun_job backup']) {
        const result = run(body, scene)
        tellsNothing(result, `${name}, ${body}`)
        assert.equal(result.status, 0, body)
        assert.ok(result.given === projectOf(1), `${body}: the job still has the project`)
        const refused = run(body, { ...scene, status: 1 })
        tellsNothing(refused, `${name}, ${body}, refused`)
        assert.notEqual(refused.status, 0, body)
      }
    })
  }

  it("does not take from the environment a project or a volume that nobody checked", () => {
    for (const body of ['stack_uses "$NEW"', "backup_restored backup"]) {
      const result = run(body, { inherited, volume: OLD })
      assert.notEqual(result.status, 0, body)
      assert.ok(result.calls.includes("guard"), `${body}: the guard was asked`)
      assert.ok(!result.calls.some((call) => call.startsWith("docker ")), `${body}: no client`)
    }
  })

  for (const name of TESTED) {
    it(`has no here-string in ${name}, which Bash may write to a file`, () => {
      const text = functionOf(name)
      assert.ok(text, `${name} is in the guide`)
      assert.ok(!text.includes("<<"), name)
    })
  }

  it("takes the export from every name that gets the project, before it gets it", () => {
    // A local variable takes the export of an exported one with its name. No program runs while the answer
    // is there, so only the text shows this one.
    const text = functionOf("read_project") ?? ""
    const at = (part: string): number => {
      assert.ok(text.includes(part), part)
      return text.indexOf(part)
    }
    const order = [
      "local - answer",
      "set +ax",
      "export -n answer PROJECT PROJECT_VOLUME",
      "answer=$(",
    ]
    assert.deepEqual(
      order.map(at).toSorted((a, b) => a - b),
      order.map(at)
    )
  })

  it("starts each job of the guide without a terminal, because its input is the project", () => {
    const jobs = [...GUIDE.matchAll(/^ {0,2}(run_job (?!#).*)$/gm)].map(([, line]) => line)
    assert.deepEqual(jobs, ['run_job "$1"', "run_job erasure-export"])
    // Only this function starts one, and its command has only the name of the job to choose.
    const clients = functions.join("\n").match(/\bdk compose (?:.*\\\n)*.*/g) ?? []
    assert.equal(clients.length, 1)
    assert.ok(functionOf("run_job")?.includes(clients[0] ?? "?"))
    assert.ok(clients[0]?.endsWith(` --env-file /dev/null -f - --profile jobs ${RUN} "$1"`))
  })

  // The project has secrets, and another command, such as config, would print it.
  const ONLY = "só a exportação final e os dois backups rodam por aqui\n"
  it("keeps the three literal job names with nocasematch enabled", () => {
    for (const name of ["erasure-export", "backup", "local-backup"]) {
      const scene = { options: "shopt -s nocasematch" }
      const exact = run(`run_job ${name}\nshopt -q nocasematch`, scene)
      assert.deepEqual([exact.status, exact.readings], [0, 1], name)
      assert.deepEqual(exact.calls, ["guard", asks(exact.root, `${RUN} ${name}`)], name)
      const upper = run(`run_job ${name.toUpperCase()}`, scene)
      assert.deepEqual([upper.status, upper.readings, upper.calls], [1, 0, []], name)
      assert.deepEqual([upper.stdout, upper.stderr], ["", ONLY], name)
    }
  })
  for (const args of [
    ...["", "config", "config --format json", `${RUN} erasure-export`, "pre-migration-backup"],
    ...["postgres", "erasure-export config", "backup backup", "backup local-backup", "'backup '"],
    ...["' backup'", "'backup|local-backup'", "--help", "'backup\n'", "BACKUP", '""'],
  ]) {
    it(`runs nothing and reads nothing for ${JSON.stringify(args)}`, () => {
      const result = run(`run_job ${args}`)
      assert.deepEqual([result.calls, result.readings], [[], 0], "nobody is asked")
      assert.deepEqual([result.status, result.stdout, result.stderr], [1, "", ONLY])
      // Nor with a project that was already read, in a place where set -e does not stop.
      const later = run(`stack_uses "$NEW"\nrun_job ${args} || echo refused`)
      assert.deepEqual([later.calls, later.readings], [["guard"], 1], "no client")
      assert.deepEqual([later.status, later.stdout, later.stderr], [0, "refused\n", ONLY])
      tellsNothing(later, "after a reading")
    })
  }
})

// Each mistake is only in the copy that runs here, and what it shows is only the text of this file. The same
// scene without the mistake is the control.
describe("the mistakes that these tests see", () => {
  const without = (line: RegExp) => (text: string) => text.replaceAll(line, "")
  const jobAdmission = /^ {2}\[ "\$#" = 1 \] && \{ .* \} \|\| refuse .* \|\| return 1\n/gm
  const TRACE = without(/^ {2}set \+ax.*\n/gm)
  const inherited = () => ({ PROJECT: NEW, PROJECT_VOLUME: NEW, answer: NEW })
  const twice = 'stack_uses "$NEW"\nrun_job backup'
  type Mistake = { scene: Scene; body?: string; sees: (result: Result) => boolean }
  for (const [name, { scene, body = "backup_restored backup", sees }] of Object.entries<Mistake>({
    "a trace that nobody turns off": {
      scene: { options: "set -x", change: TRACE },
      sees: ({ stderr }) => stderr.includes(SENTINEL),
    },
    // With one use only: a second one takes the export away before its client runs, as the test below shows.
    "a shell that exports all": {
      scene: { options: "set -a", change: TRACE },
      body: "run_job backup",
      sees: ({ exported }) => exported.includes(SENTINEL),
    },
    "names that come exported": {
      scene: { inherited, change: without(/^ {2}export -n .*\n/gm) },
      sees: ({ exported }) => exported.includes(SENTINEL),
    },
    "a reading for each use": {
      scene: { change: without(/^ {2}\[ -z "\$PROJECT" \] \|\| return 0\n/gm) },
      body: twice,
      sees: ({ readings }) => readings > 1,
    },
    "the answer of a guard that failed": {
      scene: {
        status: 1,
        change: (text) => text.replace("} && printf .) || return 1", "}; printf .)"),
      },
      sees: ({ calls }) => calls.some((call) => call.startsWith("docker ")),
    },
    "a job that is not one of the three": {
      scene: { change: without(jobAdmission) },
      body: "run_job pre-migration-backup",
      sees: ({ calls }) => calls.some((call) => call.startsWith("docker ")),
    },
    "a regex that follows the operator's nocasematch": {
      scene: {
        options: "shopt -s nocasematch",
        change: (text) =>
          text.replace(
            jobAdmission,
            "  [[ $#-${1:-} =~ ^1-(erasure-export|backup|local-backup)$ ]] || return 1\n"
          ),
      },
      body: "run_job BACKUP",
      sees: ({ calls }) => calls[0] === "guard" && calls[1]?.endsWith(`${RUN} BACKUP`) === true,
    },
    "an answer with no project": {
      scene: { answer: NEW, change: without(/^ {2}\[\[ \$answer .*\n.*\n/gm) },
      body: 'stack_uses "$NEW"',
      sees: ({ status }) => status === 0,
    },
  })) {
    it(`sees ${name}`, () => {
      const { change, ...right } = scene
      assert.ok(change && !sees(run(body, right)), "the functions of the guide do not do it")
      assert.ok(sees(run(body, scene)), "and the mistake is seen")
    })
  }

  it("leaves the project exported between two uses with that mistake, and never without it", () => {
    // Only the attributes of the variable, and never its value: x is the one of the export.
    const look = 'echo "attributes:${PROJECT@a}"'
    const body = `stack_uses "$NEW"\n${look}\nrun_job backup >/dev/null 2>&1\n${look}`
    for (const [change, first] of [
      [undefined, ""],
      [TRACE, "x"],
    ] as const) {
      const { status, stdout, calls, readings } = run(body, { options: "set -a", change })
      const name = change ? "with the mistake" : "without it"
      assert.deepEqual([status, readings, calls.length, calls[0]], [0, 1, 2, "guard"], name)
      assert.ok(calls[1]?.startsWith("docker "), name)
      assert.equal(stdout, `attributes:${first}\nattributes:\n`, name)
    }
  })
})

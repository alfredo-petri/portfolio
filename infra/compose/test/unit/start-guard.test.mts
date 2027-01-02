// The record of a start that was not confirmed: the commands of the operator, and how it is written
// and removed (Spec 004, 8.5, B2).
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { describe, it } from "node:test"

import {
  BOOT,
  end,
  type Guard,
  install,
  LIMIT,
  python,
  PYTHON,
  result,
} from "../helpers/start-guard.mts"

const OTHER_BOOT = "0a1b2c3d-0000-4000-8000-00000000000b"
const SENTINEL = "SENTINEL-of-the-record"

const RECORD = {
  version: 1,
  attempt: "a1".repeat(16),
  boot: BOOT,
  invocation: "0f".repeat(16),
  createdAt: "2027-01-01T03:04:05Z",
  stage: "start",
}

const UNREADABLE = "start guard: the record of the last start cannot be read: nothing was started\n"
const UNSAFE =
  "start guard: the directory of the record is missing or unsafe: nothing was started\n"
const READING = "start guard: another command is reading the record: nothing was started\n"
const BUSY = "start guard: another start or reconciliation is running: nothing was started\n"

const write = ({ record }: Guard, content: string | Buffer, mode = 0o600) => {
  writeFileSync(record, content)
  chmodSync(record, mode)
}

const run = (
  guard: Guard,
  args: readonly string[] = ["status"],
  before: readonly string[] = []
) => {
  const child = python(guard, [...before, guard.script, ...args])
  child.stdin.end()
  return result(child)
}

const snapshot = ({ directory }: Guard) =>
  readdirSync(directory).map((name) => {
    const { mode, size, mtimeMs, ctimeMs, ino } = lstatSync(join(directory, name))
    return { name, mode, size, mtimeMs, ctimeMs, ino }
  })

const refused = async (guard: Guard, label: string) =>
  assert.deepEqual(await run(guard), { status: 76, stdout: "", stderr: UNREADABLE }, label)

describe("status of the record of a start (Spec 004, 8.5, B2)", { timeout: 60_000 }, () => {
  it("tells the attempt of a valid record, and whether this is its boot", async (t) => {
    const guard = install(t)
    const told = (boot: string, invocation = RECORD.invocation, stage = RECORD.stage) => ({
      status: 76,
      stdout: `attempt: ${RECORD.attempt}\nstage: ${stage}\ncreated: ${RECORD.createdAt}\ninvocation: ${invocation}\nboot: ${boot}\n`,
      stderr: "",
    })
    for (const stage of ["probe", "start", "protection", "ended", "unknown"]) {
      write(guard, JSON.stringify({ ...RECORD, stage }))
      assert.deepEqual(await run(guard), told("same", undefined, stage), stage)
    }
    write(guard, `${JSON.stringify({ ...RECORD, invocation: null }, null, 2)}\n`)
    assert.deepEqual(await run(guard), told("same", "none"), "by hand, and with spaces")
    write(guard, JSON.stringify({ ...RECORD, boot: OTHER_BOOT }))
    assert.deepEqual(await run(guard), told("another"))

    write(guard, JSON.stringify(RECORD))
    for (const content of ["", "not a boot\n", `${BOOT}\n${BOOT}\n`]) {
      writeFileSync(guard.boot, content)
      assert.deepEqual(await run(guard), told("unknown"), JSON.stringify(content))
    }
    rmSync(guard.boot)
    assert.deepEqual(await run(guard), told("unknown"), "no boot to compare with")
  })

  it("ends well only when there is no record", async (t) => {
    const guard = install(t)
    const none = { status: 0, stdout: "no pending start\n", stderr: "" }
    assert.deepEqual(await run(guard), none)
    // What a cut writing leaves is not a record.
    writeFileSync(`${guard.record}.new`, "{")
    assert.deepEqual(await run(guard), none)
  })

  it("takes no damaged record for an absent one, and tells nothing of it", async (t) => {
    const guard = install(t)
    const text = JSON.stringify(RECORD)
    const without = (name: keyof typeof RECORD) =>
      JSON.stringify(Object.fromEntries(Object.entries(RECORD).filter(([key]) => key !== name)))
    const changed = (values: Record<string, unknown>) => JSON.stringify({ ...RECORD, ...values })
    const cases: Record<string, string | Buffer> = {
      "an empty file": "",
      "only spaces": " \n",
      "a cut in the middle": text.slice(0, text.length / 2),
      "a cut of the last byte": text.slice(0, -1),
      "no JSON": SENTINEL,
      "text after it": `${text}${SENTINEL}`,
      "two records": `${text}\n${text}`,
      "a list": `[${text}]`,
      "a null": "null",
      "a deep list": "[".repeat(4096),
      "a repeated key": text.replace("{", '{"stage":"ended",'),
      "a repeated key with the same value": text.replace("{", '{"version":1,'),
      "an unknown key": changed({ note: SENTINEL }),
      "a byte that is not UTF-8": Buffer.concat([Buffer.from(text), Buffer.from([0xff])]),
      "another encoding": Buffer.from(text, "utf16le"),
      "a byte order mark": `\ufeff${text}`,
      "more than 4 KiB": text + " ".repeat(4097 - text.length),
      "a later version": changed({ version: 2 }),
      "a version in text": changed({ version: "1" }),
      "a version that is true": changed({ version: true }),
      "a version with a fraction": text.replace('"version":1', '"version":1.0'),
      "a short attempt": changed({ attempt: "a1" }),
      "an attempt in capitals": changed({ attempt: "A1".repeat(16) }),
      "an attempt with a line break": changed({ attempt: `${RECORD.attempt}\n` }),
      "an attempt that is a number": changed({ attempt: 1 }),
      "a boot that is not one": changed({ boot: SENTINEL }),
      "a boot that is null": changed({ boot: null }),
      "an invocation that is not one": changed({ invocation: SENTINEL }),
      "an invocation that is empty": changed({ invocation: "" }),
      "a date of another zone": changed({ createdAt: "2027-01-01T03:04:05+00:00" }),
      "a date that does not exist": changed({ createdAt: "2027-02-30T03:04:05Z" }),
      "a date with other digits": changed({ createdAt: "٢027-01-01T03:04:05Z" }),
      "a stage that is not known": changed({ stage: SENTINEL }),
      "a stage that is a list": changed({ stage: ["start"] }),
    }
    for (const name of Object.keys(RECORD) as (keyof typeof RECORD)[]) {
      cases[`no ${name}`] = without(name)
    }
    for (const [name, content] of Object.entries(cases)) {
      write(guard, content)
      await refused(guard, name)
    }
    // The control: the largest file, which only has more spaces.
    write(guard, text + " ".repeat(4096 - text.length))
    assert.equal((await run(guard)).stderr, "")
  })

  it("takes only a regular file of its own with the mode 0600", async (t) => {
    const guard = install(t)
    const text = JSON.stringify(RECORD)
    for (const mode of [0o000, 0o400, 0o640, 0o604, 0o700, 0o4600]) {
      write(guard, text, mode)
      await refused(guard, mode.toString(8))
      rmSync(guard.record)
    }

    const target = join(guard.root, "target.json")
    writeFileSync(target, text)
    chmodSync(target, 0o600)
    for (const [name, place] of [
      ["a link to a valid record", target],
      ["a link to nothing", join(guard.root, "absent")],
      ["a link to itself", guard.record],
    ] as const) {
      symlinkSync(place, guard.record)
      await refused(guard, name)
      rmSync(guard.record)
    }

    mkdirSync(guard.record)
    chmodSync(guard.record, 0o600)
    await refused(guard, "a directory")
    rmSync(guard.record, { recursive: true })

    // Without a writer, a reader that waits would never end.
    assert.equal(spawnSync("mkfifo", ["-m", "600", guard.record], LIMIT).status, 0)
    await refused(guard, "a named pipe")
    const pipe = openSync(guard.record, "r+")
    try {
      writeFileSync(pipe, text)
      await refused(guard, "a named pipe with a valid record in it")
    } finally {
      closeSync(pipe)
    }
  })

  it("takes neither a record nor a directory of another user", async (t) => {
    const guard = install(t)
    write(guard, JSON.stringify(RECORD))
    // Only root can give a file away, so the answer of the system changes instead.
    const ownedByOther = (kind: string) => [
      "-c",
      `import os, runpy, stat, sys
real = os.fstat
def fstat(descriptor):
    own = list(real(descriptor))
    if stat.${kind}(own[0]):
        own[4] += 1
    return os.stat_result(own)
os.fstat = fstat
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")`,
    ]
    assert.deepEqual(await run(guard, ["status"], ownedByOther("S_ISREG")), {
      status: 76,
      stdout: "",
      stderr: UNREADABLE,
    })
    assert.deepEqual(await run(guard, ["status"], ownedByOther("S_ISDIR")), {
      status: 1,
      stdout: "",
      stderr: UNSAFE,
    })
    assert.match((await run(guard, ["status"], ownedByOther("S_ISFIFO"))).stdout, /^attempt: /)
  })

  it("refuses a directory that is missing or unsafe, and never creates it", async (t) => {
    const guard = install(t)
    const unsafe = async (label: string) =>
      assert.deepEqual(await run(guard), { status: 1, stdout: "", stderr: UNSAFE }, label)
    for (const mode of [0o755, 0o750, 0o701, 0o1700, 0o500]) {
      chmodSync(guard.directory, mode)
      await unsafe(mode.toString(8))
    }
    chmodSync(guard.directory, 0o700)
    rmSync(guard.directory, { recursive: true })
    await unsafe("missing")
    assert.throws(() => lstatSync(guard.directory), { code: "ENOENT" })

    const elsewhere = join(guard.root, "elsewhere")
    mkdirSync(elsewhere)
    chmodSync(elsewhere, 0o700)
    symlinkSync(elsewhere, guard.directory)
    await unsafe("a link to a safe one")
    rmSync(guard.directory)
    writeFileSync(guard.directory, "")
    chmodSync(guard.directory, 0o700)
    await unsafe("a file")
  })

  it("tells that a start runs while another process has the lock", async (t) => {
    const guard = install(t)
    const holder = python(guard, [
      "-c",
      "import fcntl, os, sys\nfcntl.flock(os.open(sys.argv[1], os.O_RDONLY), fcntl.LOCK_EX)\nprint('locked', flush=True)\nsys.stdin.read()",
      guard.directory,
    ])
    const ended = once(holder, "close")
    t.after(() => end(holder))
    await once(holder.stdout, "data")
    const busy = { status: 75, stdout: "", stderr: BUSY }
    assert.deepEqual(await run(guard), busy)
    write(guard, JSON.stringify(RECORD))
    assert.deepEqual(await run(guard), busy, "the record may change until it ends")
    holder.stdin.end()
    await ended
    assert.equal((await run(guard)).status, 76, "the lock ends with its process")
  })

  it("answers two readers at the same time", async (t) => {
    const guard = install(t)
    write(guard, JSON.stringify(RECORD))
    const first = drive(guard)
    t.after(() => end(first.child))
    const { status, stdout, stderr } = await first.perform({
      do: "command",
      args: ["status"],
      holds: true,
    })
    const second = await run(guard)
    assert.equal(second.status, 76, "the first one still has its lock")
    assert.deepEqual({ status, stdout, stderr }, second)
    await first.close()
  })

  it("only reads, and calls no program", async (t) => {
    const guard = install(t)
    for (const content of [JSON.stringify(RECORD), "{"]) {
      write(guard, content)
      const before = snapshot(guard)
      await run(guard)
      assert.deepEqual(snapshot(guard), before)
      assert.equal(readFileSync(guard.record, "utf8"), content)
    }
    assert.throws(() => lstatSync(join(guard.root, "calls")), { code: "ENOENT" })
  })

  it("takes no other command, and does not repeat it", async (t) => {
    const guard = install(t)
    write(guard, JSON.stringify({ ...RECORD, boot: OTHER_BOOT }))
    const before = snapshot(guard)
    for (const args of [
      ...[[], [SENTINEL], ["status", SENTINEL], ["--help"]],
      ...[["reconcile"], ["reconcile", SENTINEL], ["reconcile", ""], ["reconcile", "--force"]],
      ["reconcile", RECORD.attempt, "--force"],
      ["reconcile", "--force", RECORD.attempt],
      ["reconcile", RECORD.attempt.toUpperCase()],
      ["reconcile", RECORD.attempt.slice(1)],
      ["reconcile", `${RECORD.attempt}\n`],
    ]) {
      assert.deepEqual(
        await run(guard, args),
        {
          status: 1,
          stdout: "",
          stderr: "start guard: usage: status | reconcile <attempt>|unreadable\n",
        },
        args.join(" ")
      )
    }
    assert.deepEqual(snapshot(guard), before)
  })

  it("never ends well when its answer does not get out", async (t) => {
    const guard = install(t)
    const script = `exec ${PYTHON} -I -B "$1" status > /dev/full 2> "$2"`
    const errors = join(guard.root, "errors")
    const { status } = spawnSync("/bin/sh", ["-c", script, "sh", guard.script, errors], LIMIT)
    assert.ok(status !== null && status !== 0)
    assert.ok(!readFileSync(errors, "utf8").includes(guard.root), "no path is told")
  })
})

// Loads the script as a module, because no command creates a record, and does one plan for each line of its
// input. Every call to the system is listed, with what is in the directory after it, and a reader without
// the lock looks at the record each time. A fault is an error, a signal, or the end of the process, before or
// after the real call; a lasting one is a disk that takes no more changes, or a signal at
// every later call too. What a plan opened is closed after
// it, as at the end of a process, unless the plan holds it.
const DRIVER = `
import errno, importlib.util, json, os, signal, stat, sys
spec = importlib.util.spec_from_file_location("guard", sys.argv[1])
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
mask = os.umask(0o022)
os.umask(mask)
SIGNALS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
handlers = {number: signal.getsignal(number) for number in SIGNALS}

class Crash(BaseException):
    pass

real = {name: getattr(os, name) for name in ("open", "fstat", "read", "write", "fsync", "close", "rename", "unlink")}
watching = False

def opened():
    # Without the one that listed them, whose number the next file may get.
    return {name for name in os.listdir("/proc/self/fd") if os.path.lexists(f"/proc/self/fd/{name}")}

def look():
    global watching
    watching = False
    reader = real["open"](guard.DIRECTORY, os.O_RDONLY)
    try:
        record = guard.read_record(reader)
        told["seen"].append(None if record is None else record["attempt"])
    except guard.Unreadable:
        told["seen"].append("unreadable")
    told["listed"].append(sorted(os.listdir(reader)))
    for name in told["listed"][-1]:
        try:
            own = os.lstat(name, dir_fd=reader)
        except FileNotFoundError:  # Another process of the test has the lock, and removed it.
            continue
        told["modes"].append([stat.S_IMODE(own.st_mode), own.st_uid == os.geteuid()])
    real["close"](reader)
    watching = True

def watch(name):
    def call(*arguments, **options):
        if not watching:
            return real[name](*arguments, **options)
        target = arguments[0]
        output = target in (1, 2)
        if output:
            target = "output"
        elif not isinstance(target, str):
            target = names.get(target, "directory")
        elif target == guard.DIRECTORY:
            target = "directory"
        number = len(told["calls"])
        told["calls"].append(f"{name} {target}")
        changes = not output and (name in ("write", "fsync", "rename", "unlink") or name == "open" and arguments[1] & os.O_CREAT)
        hit = fault.get("at") == number
        if fault.get("lasts") and number > fault["at"]:
            if fault["kind"].startswith("SIG"):
                os.kill(os.getpid(), getattr(signal, fault["kind"]))
            elif changes:
                raise OSError(errno.EROFS, "SENTINEL-of-the-system")
        def fail():
            if fault["kind"] == "crash":
                raise Crash
            if fault["kind"].startswith("SIG"):
                return os.kill(os.getpid(), getattr(signal, fault["kind"]))
            raise OSError(getattr(errno, fault["kind"]), "SENTINEL-of-the-system")
        if hit and fault["when"] == "before":
            fail()
        if output:
            told["stdout" if arguments[0] == 1 else "stderr"] += bytes(arguments[1]).decode()
            answer = len(arguments[1])
        else:
            if name == "write" and plan.get("short"):
                arguments = (arguments[0], bytes(arguments[1])[:7])
            answer = real[name](*arguments, **options)
        if name == "open":
            names[answer] = target
        look()
        if hit and fault["when"] == "after":
            fail()
        return answer
    return call

def perform():
    global watching
    try:
        if plan["do"] == "command":
            sys.argv[1:] = plan["args"]
            watching = True
            told["status"] = guard.main()
            return
        directory = guard.open_directory()
        watching = True
        if plan["do"] == "create":
            told["attempt"] = guard.create_record(directory)
        elif plan["do"] == "advance":
            guard.advance(directory, plan["attempt"], plan["stage"])
            told["advanced"] = True
        else:
            guard.remove_record(directory, plan["attempt"])
            told["removed"] = True
    except guard.Refusal as refusal:
        told["refused"] = [refusal.status, str(refusal)]
    except guard.NotRemoved:
        told["refused"] = "not removed"
    except guard.Unreadable:
        told["refused"] = "unreadable"
    except OSError:
        told["refused"] = "not written"
    except Crash:
        told["crashed"] = True
        told["status"] = None
    finally:
        watching = False

for name in real:
    setattr(os, name, watch(name))
for line in sys.stdin:
    plan = json.loads(line)
    fault = plan.get("fault", {})
    names = {}
    told = {"calls": [], "seen": [], "modes": [], "listed": [], "stdout": "", "stderr": ""}
    os.umask(plan.get("umask", mask))
    os.environ.update(plan.get("environment", {}))
    before = opened()
    perform()
    for number, handler in handlers.items():
        signal.signal(number, handler)
    for name in plan.get("environment", {}):
        del os.environ[name]
    if not plan.get("holds"):
        for descriptor in opened() - before:
            os.close(int(descriptor))
    print(json.dumps(told), flush=True)
`

type Fault = {
  at: number
  when: "before" | "after"
  kind: "ENOSPC" | "EIO" | "crash" | "SIGTERM" | "SIGINT" | "SIGHUP"
  lasts?: boolean
}
type Plan = {
  do: "create" | "advance" | "remove" | "command"
  stage?: string
  args?: readonly string[]
  attempt?: string
  fault?: Fault
  umask?: number
  short?: boolean
  holds?: boolean
  environment?: Record<string, string>
}
type Told = {
  attempt?: string
  removed?: boolean
  advanced?: boolean
  refused?: [number, string] | "not removed" | "not written" | "unreadable"
  crashed?: boolean
  calls: string[]
  seen: (string | null)[]
  modes: [number, boolean][]
  listed: string[][]
  status?: number | null
  stdout: string
  stderr: string
}

type Driver = {
  child: ReturnType<typeof python>
  perform: (plan: Plan) => Promise<Told>
  close: () => Promise<void>
}

const drive = (guard: Guard): Driver => {
  const child = python(guard, ["-c", DRIVER, guard.script])
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let said = ""
  child.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()))
  const ended = once(child, "close")
  return {
    child,
    perform: async (plan) => {
      child.stdin.write(`${JSON.stringify(plan)}\n`)
      const { value, done } = await answers.next()
      assert.ok(!done, `the driver ended: ${said}`)
      return JSON.parse(value) as Told
    },
    close: async () => {
      child.stdin.end()
      await ended
    },
  }
}

// One process for the plans of a test that wait for each other.
const drivers = new WeakMap<Guard, Driver>()
const act = (guard: Guard, plan: Plan): Promise<Told> => {
  const driver = drivers.get(guard) ?? drive(guard)
  if (!drivers.has(guard)) {
    drivers.set(guard, driver)
    guard.after(() => end(driver.child))
  }
  return driver.perform(plan)
}

// A command of the operator, with what it did and what was in the directory after each call.
const command = async (guard: Guard, args: readonly string[], fault?: Fault) => {
  const told = await act(guard, { do: "command", args, ...(fault && { fault }) })
  const { status, stdout, stderr } = told
  return { status, stdout, stderr, told }
}

// The same in the process of the test, for the ones that ask many times. The others use `run`.
const ask = async (guard: Guard, args: readonly string[] = ["status"]) => {
  const { status, stdout, stderr } = await command(guard, args)
  return { status, stdout, stderr }
}

const clear = ({ directory }: Guard) => {
  for (const name of readdirSync(directory)) rmSync(join(directory, name), { recursive: true })
}

const NEW = "attempt.json.new"
const NOT_CONFIRMED = [1, "the record was not confirmed on disk: nothing was started"]
const NOT_READ = [76, "the record of the last start cannot be read: nothing was started"]
const CREATION = [
  "open attempt.json",
  `unlink ${NEW}`,
  `open ${NEW}`,
  `fstat ${NEW}`,
  `write ${NEW}`,
  `fsync ${NEW}`,
  `close ${NEW}`,
  `rename ${NEW}`,
  "fsync directory",
]
const REMOVAL = [
  "open attempt.json",
  "fstat attempt.json",
  "read attempt.json",
  "read attempt.json",
  "close attempt.json",
  "unlink attempt.json",
  "fsync directory",
]
const RENAMED = CREATION.indexOf(`rename ${NEW}`)
const UNLINKED = REMOVAL.indexOf("unlink attempt.json")

describe("writing the record of a start (Spec 004, 8.5, B2)", { timeout: 120_000 }, () => {
  it("writes it whole and on disk before its name, and the name on disk before it ends", async (t) => {
    const guard = install(t)
    const before = Date.now()
    const told = await act(guard, {
      do: "create",
      environment: { INVOCATION_ID: RECORD.invocation },
    })
    assert.deepEqual(told.calls, CREATION)
    const record = JSON.parse(readFileSync(guard.record, "utf8")) as typeof RECORD
    const { attempt, createdAt, ...rest } = record
    assert.deepEqual(rest, {
      version: 1,
      boot: BOOT,
      invocation: RECORD.invocation,
      stage: "probe",
    })
    assert.match(attempt, /^[0-9a-f]{32}$/)
    assert.equal(told.attempt, attempt)
    assert.ok(Math.abs(Date.parse(createdAt) - before) < 60_000, createdAt)
    assert.deepEqual(readdirSync(guard.directory), ["attempt.json"])
    assert.match((await run(guard)).stdout, new RegExp(`^attempt: ${attempt}\nstage: probe\n`))
    // A reader without the lock sees no record until the whole one. The second call finds nothing
    // to remove, so nobody looks after it.
    assert.deepEqual(
      told.seen,
      CREATION.slice(2).map((_, index) => (index + 2 < RENAMED ? null : attempt))
    )

    clear(guard)
    const other = await act(guard, {
      do: "create",
      environment: { INVOCATION_ID: SENTINEL },
    })
    assert.notEqual(other.attempt, attempt, "each attempt has its own name")
    assert.match((await run(guard)).stdout, /\ninvocation: none\n/, "only the form of systemd")
  })

  it("gives the file to its user alone from the first instant, whatever the mask", async (t) => {
    const guard = install(t)
    for (const umask of [0, 0o022, 0o077]) {
      const { attempt, modes } = await act(guard, { do: "create", umask })
      assert.ok(attempt)
      assert.ok(modes.length > 0)
      assert.ok(modes.every(([mode, own]) => mode === 0o600 && own))
      clear(guard)
    }
    // A mask that takes the reading away would leave a record that nobody reads.
    assert.deepEqual((await act(guard, { do: "create", umask: 0o400 })).refused, NOT_CONFIRMED)
    assert.deepEqual(readdirSync(guard.directory), [])
  })

  it("goes on after a writing that took only a part", async (t) => {
    const guard = install(t)
    const { attempt, calls } = await act(guard, { do: "create", short: true })
    assert.ok(calls.filter((call) => call === `write ${NEW}`).length > 10)
    assert.match((await run(guard)).stdout, new RegExp(`^attempt: ${attempt}\n`))
  })

  it("replaces what a cut left, also a link, and never what it points to", async (t) => {
    const guard = install(t)
    const temporary = join(guard.directory, NEW)
    writeFileSync(temporary, SENTINEL, { mode: 0o644 })
    assert.ok((await act(guard, { do: "create" })).attempt)
    assert.deepEqual(readdirSync(guard.directory), ["attempt.json"])
    clear(guard)

    const target = join(guard.root, "target")
    writeFileSync(target, SENTINEL)
    symlinkSync(target, temporary)
    assert.ok((await act(guard, { do: "create" })).attempt)
    assert.ok(lstatSync(guard.record).isFile())
    assert.equal(readFileSync(target, "utf8"), SENTINEL)
    clear(guard)

    mkdirSync(temporary)
    assert.deepEqual((await act(guard, { do: "create" })).refused, NOT_CONFIRMED, "a directory")
    assert.deepEqual(readdirSync(guard.directory), [NEW])
  })

  it("never writes over a record, nor over what cannot be read", async (t) => {
    const guard = install(t)
    const pending = `a previous start was not confirmed (attempt ${RECORD.attempt}, stage start): nothing was started`
    const unreadable = "the record of the last start cannot be read: nothing was started"
    const absent = join(guard.root, "absent")
    const places: [string, () => void, string][] = [
      ["a record", () => write(guard, JSON.stringify(RECORD)), pending],
      ["a cut one", () => write(guard, "{"), unreadable],
      ["another mode", () => write(guard, JSON.stringify(RECORD), 0o644), unreadable],
      ["a link to nothing", () => symlinkSync(absent, guard.record), unreadable],
      ["a directory", () => mkdirSync(guard.record), unreadable],
    ]
    for (const [name, place, said] of places) {
      place()
      const before = snapshot(guard)
      const { refused: answer, calls } = await act(guard, { do: "create" })
      assert.deepEqual(answer, [76, said], name)
      assert.ok(!calls.some((call) => /^(?:write|fsync|rename|unlink)/.test(call)), name)
      assert.deepEqual(snapshot(guard), before, name)
      clear(guard)
    }
  })

  it("takes a record for one that cannot be read after an error at any call that reads it", async (t) => {
    const guard = install(t)
    write(guard, JSON.stringify(RECORD))
    const before = snapshot(guard)
    const reading = REMOVAL.slice(0, UNLINKED)
    assert.equal(reading.at(-1), "close attempt.json")
    for (const [at, call] of reading.entries()) {
      for (const when of ["before", "after"] as const) {
        const label = `${when} ${call}`
        const fault = { at, when, kind: "EIO" } as const
        const { refused: answer, calls } = await act(guard, { do: "create", fault })
        assert.deepEqual(answer, NOT_READ, label)
        assert.ok(!calls.some((name) => name.includes(NEW)), label)
        // The command opens the directory first.
        const own = await command(guard, ["status"], { ...fault, at: at + 2 })
        assert.deepEqual([own.status, own.stdout, own.stderr], [76, "", UNREADABLE], label)
        assert.equal(own.told.calls[at + 2], call)
      }
    }
    assert.deepEqual(snapshot(guard), before)
  })

  it("writes nothing when the boot of the machine is not known", async (t) => {
    const guard = install(t)
    rmSync(guard.boot)
    assert.deepEqual((await act(guard, { do: "create" })).refused, NOT_CONFIRMED)
    assert.deepEqual(readdirSync(guard.directory), [])
  })

  it("leaves nothing after one error at any call, and never says that it wrote", async (t) => {
    const guard = install(t)
    for (const [at, call] of CREATION.entries()) {
      for (const when of ["before", "after"] as const) {
        // Nothing is there, so the real answer of the first two calls is already an error.
        if (at < 2 && when === "after") continue
        for (const kind of ["ENOSPC", "EIO"] as const) {
          const label = `${kind} ${when} ${call}`
          const told = await act(guard, { do: "create", fault: { at, when, kind } })
          assert.equal(told.attempt, undefined, label)
          // What cannot be looked at may be a record.
          assert.deepEqual(told.refused, at === 0 ? NOT_READ : NOT_CONFIRMED, label)
          assert.deepEqual(readdirSync(guard.directory), [], label)
          assert.equal((await ask(guard)).status, 0, label)
        }
      }
    }
  })

  it("keeps the record in sight when the disk takes no more changes", async (t) => {
    const guard = install(t)
    for (const [at, call] of CREATION.entries()) {
      if (at === 0) continue
      for (const when of ["before", "after"] as const) {
        if (at === 1 && when === "after") continue
        const label = `${when} ${call}`
        const fault = { at, when, kind: "EIO", lasts: true } as const
        assert.deepEqual((await act(guard, { do: "create", fault })).refused, NOT_CONFIRMED, label)
        const renamed = at > RENAMED || (at === RENAMED && when === "after")
        assert.equal(existsSync(guard.record), renamed, label)
        assert.equal((await ask(guard)).status, renamed ? 76 : 0, label)
        clear(guard)
      }
    }
  })

  it("leaves no record or a whole one when the process ends at any call", async (t) => {
    const guard = install(t)
    for (const [at, call] of CREATION.entries()) {
      for (const when of ["before", "after"] as const) {
        if (at < 2 && when === "after") continue
        const label = `${when} ${call}`
        const fault = { at, when, kind: "crash" } as const
        assert.equal((await act(guard, { do: "create", fault })).crashed, true, label)
        const renamed = at > RENAMED || (at === RENAMED && when === "after")
        const state = await ask(guard)
        assert.equal(state.status, renamed ? 76 : 0, label)
        if (renamed) assert.match(state.stdout, /^attempt: [0-9a-f]{32}\nstage: probe\n/, label)
        const next = await act(guard, { do: "create" })
        assert.equal(next.attempt === undefined, renamed, `${label}: the next one`)
        assert.deepEqual(readdirSync(guard.directory), ["attempt.json"], label)
        clear(guard)
      }
    }
  })

  it("lets only one of the entries at the same time write", async (t) => {
    const guard = install(t)
    const entries = Array.from({ length: 6 }, () => drive(guard))
    t.after(() => entries.forEach(({ child }) => end(child)))
    const answers = await Promise.all(
      entries.map(({ perform }) => perform({ do: "create", holds: true }))
    )
    const attempts = answers.flatMap(({ attempt }) => attempt ?? [])
    assert.equal(attempts.length, 1)
    for (const { attempt, refused: answer, calls } of answers) {
      if (attempt) continue
      assert.deepEqual(answer, [75, BUSY.slice("start guard: ".length, -1)])
      assert.deepEqual(calls, [], "without the lock, it does not even look")
    }
    assert.deepEqual(await run(guard), { status: 75, stdout: "", stderr: BUSY })
    const [attempt = ""] = attempts
    assert.equal((await act(guard, { do: "remove", attempt })).refused?.[0], 75)
    await Promise.all(entries.map(({ close }) => close()))
    assert.match((await run(guard)).stdout, new RegExp(`^attempt: ${attempt}\n`))
  })
})

describe("the lock of the record (Spec 004, 8.5, B2)", { timeout: 60_000 }, () => {
  it("waits for a command that only reads, which ends at once", async (t) => {
    const guard = install(t)
    const reader = drive(guard)
    t.after(() => end(reader.child))
    await reader.perform({ do: "command", args: ["status"], holds: true })
    const entry = act(guard, { do: "create" })
    await new Promise((next) => setTimeout(next, 200))
    await reader.close()
    assert.match((await entry).attempt ?? "", /^[0-9a-f]{32}$/)
  })

  it("never waits for a start, also while others read", async (t) => {
    const guard = install(t)
    const holder = drive(guard)
    t.after(() => end(holder.child))
    assert.ok((await holder.perform({ do: "create", holds: true })).attempt)
    const began = Date.now()
    const answers = await Promise.all([run(guard), run(guard), act(guard, { do: "create" })])
    assert.ok(Date.now() - began < 900, "no one waits")
    const [first, second, third] = answers
    for (const own of [first, second]) assert.deepEqual([own?.status, own?.stderr], [75, BUSY])
    assert.deepEqual((third as Told).refused, [75, BUSY.slice("start guard: ".length, -1)])
    await holder.close()
  })

  it("changes the stage of its own record only, whole and on disk", async (t) => {
    const guard = install(t)
    write(guard, JSON.stringify(RECORD))
    const plan = { do: "advance", attempt: RECORD.attempt, stage: "protection" } as const
    const { calls, seen, listed } = await act(guard, plan)
    assert.deepEqual(calls, [...REMOVAL.slice(0, UNLINKED), ...CREATION.slice(1)])
    assert.ok(
      seen.every((attempt) => attempt === RECORD.attempt),
      "there always is a whole one"
    )
    assert.ok(listed.every((names) => names.includes("attempt.json")))
    const changed = { ...RECORD, stage: "protection" }
    assert.deepEqual(JSON.parse(readFileSync(guard.record, "utf8")), changed)

    for (const [at, call] of calls.entries()) {
      for (const kind of ["EIO", "crash"] as const) {
        write(guard, JSON.stringify(RECORD))
        const label = `${kind} at ${call}`
        const told = await act(guard, { ...plan, fault: { at, when: "before", kind } })
        assert.equal(told.advanced, undefined, label)
        const { stage, ...rest } = JSON.parse(readFileSync(guard.record, "utf8")) as typeof RECORD
        assert.deepEqual({ ...rest, stage: RECORD.stage }, RECORD, label)
        assert.ok(stage === "start" || (stage === "protection" && at > calls.length - 2), label)
      }
    }
    for (const content of [JSON.stringify({ ...RECORD, attempt: "b2".repeat(16) }), "{"]) {
      write(guard, content)
      assert.equal((await act(guard, plan)).refused, "unreadable")
      assert.equal(readFileSync(guard.record, "utf8"), content)
    }
    clear(guard)
    assert.equal((await act(guard, plan)).refused, "unreadable")
    assert.deepEqual(readdirSync(guard.directory), [], "it never creates one")
  })
})

describe("removing the record of a start (Spec 004, 8.5, B2)", { timeout: 120_000 }, () => {
  const { attempt } = RECORD
  const text = JSON.stringify(RECORD)

  it("removes the expected attempt, and ends only with that on disk", async (t) => {
    const guard = install(t)
    write(guard, text)
    const told = await act(guard, { do: "remove", attempt })
    assert.equal(told.removed, true)
    assert.deepEqual(told.calls, REMOVAL)
    assert.deepEqual(readdirSync(guard.directory), [])
    assert.equal((await run(guard)).status, 0)
  })

  it("does not touch another attempt, or what cannot be read, nor takes an absent one as removed", async (t) => {
    const guard = install(t)
    for (const [name, content, expected] of [
      ["another attempt", text, "b2".repeat(16)],
      ["the start of it", text, attempt.slice(0, 31)],
      ["a cut record", text.slice(0, -1), attempt],
      ["nothing", undefined, attempt],
    ] as const) {
      if (content !== undefined) write(guard, content)
      const before = snapshot(guard)
      const told = await act(guard, { do: "remove", attempt: expected })
      assert.equal(told.refused, "not removed", name)
      assert.ok(!told.calls.some((call) => /^(?:fsync|rename|unlink)/.test(call)), name)
      assert.deepEqual(snapshot(guard), before, name)
      clear(guard)
    }
  })

  it("never says that it removed after an error or the end of the process at any call", async (t) => {
    const guard = install(t)
    for (const [at, call] of REMOVAL.entries()) {
      for (const when of ["before", "after"] as const) {
        for (const kind of ["EIO", "crash"] as const) {
          const label = `${kind} ${when} ${call}`
          write(guard, text)
          const told = await act(guard, { do: "remove", attempt, fault: { at, when, kind } })
          assert.equal(told.removed, undefined, label)
          if (kind === "EIO") assert.equal(told.refused, "not removed", label)
          const gone = at > UNLINKED || (at === UNLINKED && when === "after")
          assert.equal(existsSync(guard.record), !gone, label)
          assert.equal((await ask(guard)).status, gone ? 0 : 76, label)
          clear(guard)
        }
      }
    }
  })

  it("does not tell an absence that the disk did not confirm", async (t) => {
    const guard = install(t)
    const { told, ...good } = await command(guard, ["status"])
    assert.deepEqual(good, { status: 0, stdout: "no pending start\n", stderr: "" })
    const { calls } = told
    assert.deepEqual(calls, [
      ...["open directory", "fstat directory", "open attempt.json", "fsync directory"],
      "write output",
    ])
    for (const at of calls.keys()) {
      const fault = { at, when: "before", kind: "EIO" } as const
      const { status, stdout, stderr } = await command(guard, ["status"], fault)
      assert.ok(status !== null && status !== 0, calls[at])
      assert.equal(stdout, "", calls[at])
      assert.match(stderr, /^start guard: .*: nothing was started\n$/, calls[at])
      assert.ok(!stderr.includes("SENTINEL"), calls[at])
    }
  })
})

describe("reconciling a start (Spec 004, 8.5, B2)", { timeout: 180_000 }, () => {
  const { attempt } = RECORD
  const before = { ...RECORD, boot: OTHER_BOOT }
  const AUDIT = `reconciled-${attempt}.json`
  const PROBE = `probe-${attempt}.cid`
  const answer = (status: number, said: string) => ({
    status,
    stdout: "",
    stderr: `start guard: ${said}\n`,
  })
  const done = (proof: string, own = attempt) => ({
    status: 0,
    stdout: `start guard: attempt ${own} was reconciled by ${proof}: nothing was started\n`,
    stderr: "",
  })
  const suspended = (own = attempt) =>
    answer(76, `attempt ${own} may still have a request in this boot: the start stays suspended`)
  const audit = (guard: Guard, own = attempt) =>
    JSON.parse(readFileSync(join(guard.directory, `reconciled-${own}.json`), "utf8")) as Record<
      string,
      unknown
    >
  const CALLS = [
    ...["open directory", "fstat directory"],
    ...REMOVAL.slice(0, UNLINKED),
    ...CREATION.slice(1),
    ...REMOVAL,
    `unlink ${PROBE}`,
    "write output",
  ]
  const GONE = CALLS.indexOf("unlink attempt.json")
  const CONFIRMED = CALLS.lastIndexOf("fsync directory")

  it("needs another boot, or an answer to every request", async (t) => {
    const guard = install(t)
    for (const stage of ["probe", "start", "protection", "ended", "unknown"]) {
      write(guard, JSON.stringify({ ...before, stage }))
      const since = Date.now()
      assert.deepEqual(await run(guard, ["reconcile", attempt]), done("a new boot"), stage)
      const { reconciledAt, ...rest } = audit(guard)
      assert.deepEqual(rest, { ...before, stage, proof: "a new boot" })
      assert.match(String(reconciledAt), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
      assert.ok(Math.abs(Date.parse(String(reconciledAt)) - since) < 60_000)
      assert.equal(lstatSync(join(guard.directory, AUDIT)).mode & 0o7777, 0o600)
      assert.deepEqual(readdirSync(guard.directory), [AUDIT])
      assert.equal((await run(guard)).status, 0)
      clear(guard)
    }

    const boots = { same: `${BOOT}\n`, unreadable: "not a boot\n", absent: undefined }
    for (const [name, boot] of Object.entries(boots)) {
      if (boot === undefined) rmSync(guard.boot)
      else writeFileSync(guard.boot, boot)
      for (const stage of ["probe", "start", "protection", "unknown"]) {
        const label = `${name}, ${stage}`
        write(guard, JSON.stringify({ ...RECORD, stage }))
        const state = snapshot(guard)
        const { told, ...ended } = await command(guard, ["reconcile", attempt])
        assert.deepEqual(ended, suspended(), label)
        assert.ok(!told.calls.some((call) => /^(?:fsync|rename|unlink)/.test(call)), label)
        assert.deepEqual(snapshot(guard), state, label)
      }
      write(guard, JSON.stringify({ ...RECORD, stage: "ended" }))
      assert.deepEqual(await run(guard, ["reconcile", attempt]), done("complete answers"), name)
      assert.equal(audit(guard).proof, "complete answers")
      clear(guard)
    }
    assert.ok(!existsSync(join(guard.root, "calls")), "no program was called")
  })

  it("writes the audit on disk before it removes, and only then tells it", async (t) => {
    const guard = install(t)
    write(guard, JSON.stringify(before))
    writeFileSync(join(guard.directory, NEW), SENTINEL)
    writeFileSync(join(guard.directory, PROBE), "")
    const { told, ...ended } = await command(guard, ["reconcile", attempt])
    assert.deepEqual(ended, done("a new boot"))
    assert.deepEqual(told.calls, CALLS)
    assert.ok(told.listed.every((names) => names.includes("attempt.json") || names.includes(AUDIT)))
    assert.deepEqual(readdirSync(guard.directory), [AUDIT])
  })

  it("takes only the exact attempt, and keeps the audit of the others", async (t) => {
    const guard = install(t)
    const other = "b2".repeat(16)
    write(guard, JSON.stringify(before))
    const state = snapshot(guard)
    const pending = answer(
      76,
      `a previous start was not confirmed (attempt ${attempt}, stage start): nothing was started`
    )
    for (const name of [other, "unreadable"]) {
      assert.deepEqual(await run(guard, ["reconcile", name]), pending, name)
      assert.deepEqual(snapshot(guard), state, name)
    }
    assert.equal((await run(guard, ["reconcile", attempt])).status, 0)
    write(guard, JSON.stringify({ ...before, attempt: other }))
    assert.equal((await run(guard, ["reconcile", attempt])).status, 76, "its audit frees no other")
    assert.ok(existsSync(guard.record))
    assert.deepEqual(await run(guard, ["reconcile", other]), done("a new boot", other))
    assert.deepEqual(readdirSync(guard.directory).sort(), [AUDIT, `reconciled-${other}.json`])
  })

  it("does not take an absent record for a reconciled one without its audit", async (t) => {
    const guard = install(t)
    const none = answer(1, "there is no record of this attempt: nothing was changed")
    for (const name of [attempt, "unreadable"]) {
      assert.deepEqual(await run(guard, ["reconcile", name]), none, name)
      assert.deepEqual(readdirSync(guard.directory), [], name)
    }
    const good = { ...before, proof: "a new boot", reconciledAt: RECORD.createdAt }
    const file = join(guard.directory, AUDIT)
    for (const [name, content] of Object.entries({
      "a cut audit": JSON.stringify(good).slice(0, -1),
      "a record": JSON.stringify(before),
      "another attempt": JSON.stringify({ ...good, attempt: "b2".repeat(16) }),
      "another proof": JSON.stringify({ ...good, proof: SENTINEL }),
      "a list of proofs": JSON.stringify({ ...good, proof: ["a new boot"] }),
      "another date": JSON.stringify({ ...good, reconciledAt: "yesterday" }),
      "one more key": JSON.stringify({ ...good, note: 1 }),
      "a damaged record in it": JSON.stringify({ ...good, stage: SENTINEL }),
    })) {
      writeFileSync(file, content, { mode: 0o600 })
      assert.deepEqual(await run(guard, ["reconcile", attempt]), none, name)
      assert.equal(readFileSync(file, "utf8"), content, name)
    }
    writeFileSync(file, JSON.stringify(good))
    assert.deepEqual(await run(guard, ["reconcile", attempt]), done("a new boot"), "the control")
  })

  it("never frees the start before the proof is on disk, and ends when it is repeated", async (t) => {
    const guard = install(t)
    for (const [at, call] of CALLS.entries()) {
      for (const when of ["before", "after"] as const) {
        for (const kind of ["EIO", "crash"] as const) {
          const label = `${kind} ${when} ${call} (${at})`
          write(guard, JSON.stringify(before))
          writeFileSync(join(guard.directory, NEW), SENTINEL)
          writeFileSync(join(guard.directory, PROBE), "")
          const fault = { at, when, kind }
          const { told, ...ended } = await command(guard, ["reconcile", attempt], fault)
          const cleaning = call === `unlink ${PROBE}`
          assert.equal(ended.status === 0, cleaning && kind !== "crash", label)
          assert.ok(!ended.stderr.includes("SENTINEL"), label)
          assert.ok(
            told.listed.every((names) => names.includes("attempt.json") || names.includes(AUDIT)),
            label
          )
          const gone = at > GONE || (at === GONE && when === "after")
          assert.equal(existsSync(guard.record), !gone, label)
          assert.equal((await ask(guard)).status, gone ? 0 : 76, label)
          assert.deepEqual(await ask(guard, ["reconcile", attempt]), done("a new boot"), label)
          assert.deepEqual(readdirSync(guard.directory), [AUDIT], label)
          clear(guard)
        }
      }
    }
  })

  it("keeps the record when the audit or the removal cannot be written", async (t) => {
    const guard = install(t)
    const failed = answer(
      1,
      "the reconciliation was not confirmed on disk: the start may stay suspended, so repeat it"
    )
    write(guard, JSON.stringify(before))
    mkdirSync(join(guard.directory, AUDIT))
    assert.deepEqual(await run(guard, ["reconcile", attempt]), failed, "a directory as the audit")
    assert.deepEqual(JSON.parse(readFileSync(guard.record, "utf8")), before)
    clear(guard)

    const first = CALLS.indexOf(`unlink ${NEW}`)
    for (let at = first; at <= CONFIRMED; at += 1) {
      const label = `${CALLS[at]} (${at})`
      write(guard, JSON.stringify(before))
      writeFileSync(join(guard.directory, NEW), SENTINEL)
      const fault = { at, when: "before", kind: "EIO", lasts: true } as const
      const { told, ...ended } = await command(guard, ["reconcile", attempt], fault)
      assert.deepEqual(ended, failed, label)
      assert.equal(existsSync(guard.record), at <= GONE, label)
      assert.ok(told.listed.every((names) => names.length > 0))
      clear(guard)
    }
  })

  it("ends a removal whose confirmation failed, and proves again a record that came back", async (t) => {
    const guard = install(t)
    write(guard, JSON.stringify(before))
    const fault = { at: CONFIRMED, when: "before", kind: "EIO" } as const
    assert.equal((await command(guard, ["reconcile", attempt], fault)).status, 1)
    assert.deepEqual(readdirSync(guard.directory), [AUDIT])
    // The absence is not enough: the disk has to confirm it now.
    const { told } = await command(guard, ["reconcile", attempt])
    const confirmed = told.calls.indexOf("fsync directory")
    assert.ok(confirmed > 0 && confirmed < told.calls.indexOf("write output"))
    const again = { at: confirmed, when: "before", kind: "EIO" } as const
    assert.equal((await command(guard, ["reconcile", attempt], again)).status, 1)

    // As after a power cut, but in the boot of the record: the old audit is not a proof.
    write(guard, JSON.stringify(RECORD))
    assert.deepEqual(await run(guard, ["reconcile", attempt]), suspended())
    assert.ok(existsSync(guard.record))
    writeFileSync(guard.boot, `${OTHER_BOOT}\n`)
    assert.deepEqual(await run(guard, ["reconcile", attempt]), done("a new boot"))
  })

  it("only changes what cannot be read for a record that waits for another boot", async (t) => {
    const guard = install(t)
    const target = join(guard.root, "target")
    writeFileSync(target, SENTINEL)
    const places: Record<string, () => unknown> = {
      "a cut record": () => write(guard, "{"),
      "a valid one of an earlier boot with another mode": () =>
        write(guard, JSON.stringify({ ...before, stage: "ended" }), 0o644),
      "a later version": () => write(guard, JSON.stringify({ ...before, version: 2 })),
      "a link": () => symlinkSync(target, guard.record),
      "a named pipe": () => spawnSync("mkfifo", ["-m", "600", guard.record], LIMIT),
    }
    for (const [name, place] of Object.entries(places)) {
      place()
      const state = snapshot(guard)
      const refusal = { status: 76, stdout: "", stderr: UNREADABLE }
      assert.deepEqual(await run(guard, ["reconcile", attempt]), refusal, name)
      assert.deepEqual(snapshot(guard), state, name)

      const ended = await run(guard, ["reconcile", "unreadable"])
      const record = JSON.parse(readFileSync(guard.record, "utf8")) as typeof RECORD
      const own = record.attempt
      assert.match(own, /^[0-9a-f]{32}$/)
      assert.notEqual(own, attempt)
      assert.deepEqual(
        ended,
        answer(
          76,
          `what could not be read is now attempt ${own}: the start stays suspended until a reconciliation in another boot`
        ),
        name
      )
      assert.deepEqual([record.stage, record.boot, record.invocation], ["unknown", BOOT, null])
      // No audit, because nothing was freed.
      assert.deepEqual(readdirSync(guard.directory), ["attempt.json"], name)
      assert.equal((await run(guard)).status, 76, name)
      assert.deepEqual(await run(guard, ["reconcile", own]), suspended(own), name)
      writeFileSync(guard.boot, `${OTHER_BOOT}\n`)
      assert.deepEqual(await run(guard, ["reconcile", own]), done("a new boot", own), name)
      writeFileSync(guard.boot, `${BOOT}\n`)
      clear(guard)
    }
    assert.equal(readFileSync(target, "utf8"), SENTINEL)
  })

  it("does not change a directory in the place of the record, nor anything without a known boot", async (t) => {
    const guard = install(t)
    mkdirSync(guard.record)
    const state = snapshot(guard)
    assert.deepEqual(
      await run(guard, ["reconcile", "unreadable"]),
      answer(
        76,
        "there is a directory in the place of the record: call who answers for this machine"
      )
    )
    assert.deepEqual(snapshot(guard), state)
    clear(guard)

    write(guard, "{")
    rmSync(guard.boot)
    const own = snapshot(guard)
    assert.equal((await run(guard, ["reconcile", "unreadable"])).status, 1)
    assert.deepEqual(snapshot(guard), own)
  })

  it("always leaves a record in the place of one that cannot be read", async (t) => {
    const guard = install(t)
    write(guard, "{")
    writeFileSync(join(guard.directory, NEW), SENTINEL)
    const { calls } = (await command(guard, ["reconcile", "unreadable"])).told
    assert.ok(calls.includes(`rename ${NEW}`) && !calls.includes("unlink attempt.json"))
    for (const [at, call] of calls.entries()) {
      for (const when of ["before", "after"] as const) {
        for (const fault of [
          { at, when, kind: "EIO" },
          { at, when, kind: "crash" },
          { at, when, kind: "ENOSPC", lasts: true },
        ] as const) {
          clear(guard)
          write(guard, "{")
          writeFileSync(join(guard.directory, NEW), SENTINEL)
          const label = `${fault.kind} ${when} ${call}`
          const { told, status } = await command(guard, ["reconcile", "unreadable"], fault)
          assert.notEqual(status, 0, label)
          assert.ok(
            told.listed.every((names) => names.includes("attempt.json")),
            label
          )
          assert.equal((await ask(guard)).status, 76, label)
        }
      }
    }
  })

  it("ends with the number of a signal, and the same command ends what it cut", async (t) => {
    const guard = install(t)
    const cut = (number: number) => ({
      status: 128 + number,
      stdout: "",
      stderr: "start guard: a signal interrupted the command: nothing was started\n",
    })
    const kinds = [
      ["SIGINT", 2],
      ["SIGTERM", 15],
      ["SIGHUP", 1],
    ] as const
    for (const [at, call] of CALLS.entries()) {
      const [kind, number] = kinds[at % kinds.length] ?? kinds[0]
      const label = `${kind} before ${call} (${at})`
      write(guard, JSON.stringify(before))
      writeFileSync(join(guard.directory, NEW), SENTINEL)
      writeFileSync(join(guard.directory, PROBE), "")
      const fault = { at, when: "before", kind, lasts: true } as const
      const { told, ...ended } = await command(guard, ["reconcile", attempt], fault)
      assert.deepEqual(ended, cut(number), label)
      assert.ok(
        told.listed.every((names) => names.includes("attempt.json") || names.includes(AUDIT)),
        label
      )
      assert.equal(existsSync(guard.record), at <= GONE, label)
      assert.deepEqual(await ask(guard, ["reconcile", attempt]), done("a new boot"), label)
      assert.deepEqual(readdirSync(guard.directory), [AUDIT], label)
      clear(guard)
    }
    write(guard, JSON.stringify(RECORD))
    for (const [kind, number] of kinds) {
      for (const at of [0, 2, 5]) {
        const fault = { at, when: "before", kind } as const
        const { status, stdout, stderr } = await command(guard, ["status"], fault)
        assert.deepEqual({ status, stdout, stderr }, cut(number), `${kind} ${at}`)
      }
    }
  })

  it("does not go on beside a reader or another reconciliation", async (t) => {
    const guard = install(t)
    write(guard, JSON.stringify(before))
    const state = snapshot(guard)
    const reader = drive(guard)
    t.after(() => end(reader.child))
    assert.equal(
      (await reader.perform({ do: "command", args: ["status"], holds: true })).status,
      76
    )
    const busy = { status: 75, stdout: "", stderr: BUSY }
    // Nothing starts, so it does not say that something does.
    const reading = { status: 75, stdout: "", stderr: READING }
    for (const name of [attempt, "unreadable"]) {
      assert.deepEqual(await run(guard, ["reconcile", name]), reading)
    }
    const entry = await act(guard, { do: "create" })
    assert.deepEqual(entry.refused, [75, READING.slice("start guard: ".length, -1)])
    assert.deepEqual(snapshot(guard), state)
    await reader.close()

    const entries = Array.from({ length: 6 }, () => drive(guard))
    t.after(() => entries.forEach(({ child }) => end(child)))
    const plan = { do: "command", args: ["reconcile", attempt], holds: true } as const
    const told = await Promise.all(entries.map(({ perform }) => perform(plan)))
    assert.deepEqual(await run(guard), busy)
    await Promise.all(entries.map(({ close }) => close()))
    const answers = told.map(({ status, stdout, stderr }) => ({ status, stdout, stderr }))
    assert.deepEqual(
      answers.sort((one, two) => Number(one.status) - Number(two.status)),
      [done("a new boot"), ...Array.from({ length: 5 }, () => busy)]
    )
    assert.deepEqual(readdirSync(guard.directory), [AUDIT])
  })
})

// How the supervisor of a start runs its clients: until when, what it ends, and what a signal leaves in the
// record (Spec 004, 8.5, B2). Every client is a program of this test. Each one writes its number and its
// start, ends by itself after some seconds, and has to be gone when its test ends.
import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { describe, it, type TestContext } from "node:test"

import { end, type Guard, install, python } from "../helpers/start-guard.mts"

const ROOT = resolve(import.meta.dirname, "../../../..")

// What every program of this test does first. No one creates more than the next one of a fixed list.
const PROGRAM = `
import os, signal, subprocess, sys, time
signal.alarm(20)
with open("/proc/self/stat") as own, open(ROOT + "/processes", "a") as file:
    file.write(f"{os.getpid()} {own.read().rpartition(')')[2].split()[19]}\\n")
def deaf():
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
def ready(name="ready"):
    open(f"{ROOT}/{name}", "w").close()
def wait(name):
    while not os.path.exists(f"{ROOT}/{name}"):
        time.sleep(0.01)
def then(program, **options):
    whole = f"PROGRAM = {PROGRAM!r}\\n{PROGRAM}{program}"
    return subprocess.Popen([sys.executable, "-I", "-B", "-c", whole], **options)
def chain(more):
    if more:
        then(f"deaf(); chain({more - 1}); time.sleep(15)", start_new_session=True)
    else:
        ready("chain")
`

// Does the steps of one test with the script as a module, and tells what they left. With a clock of its own,
// the time passes only while the supervisor waits and nothing happens: a whole wait at once when the client
// that it waits for is ready, and never while that client has not told so. The processes stay real.
const DRIVER = `
import importlib.util, json, os, signal, subprocess, sys, time
signal.alarm(25)
ROOT = os.path.dirname(sys.argv[1])
spec = importlib.util.spec_from_file_location("guard", sys.argv[1])
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
# A cut that no client of these tests gets to, with a short closing.
FAR = (10, 10.6)
sleep = time.sleep
class Clock:
    def __init__(self, now=0):
        self.time = now
        self.awaited = None
        # The seconds after which the awaited client answers, when it does.
        self.takes = None
    def __call__(self):
        return self.time
clock = None
class Selector(guard.selectors.DefaultSelector):
    def select(self, timeout=None):
        if clock is None:
            return super().select(timeout)
        # Only a client that ends, speaks or is ready gets out of here. The alarm is the limit.
        while not (ready := super().select(0.02)):
            if clock.awaited and os.path.exists(f"{ROOT}/{clock.awaited}"):
                if clock.takes is not None and clock.takes <= timeout:
                    clock.time += clock.takes
                    open(f"{ROOT}/{clock.awaited}.go", "w").close()
                    clock.awaited = clock.takes = None
                    continue
                clock.time += timeout
                break
        return ready
guard.selectors.DefaultSelector = Selector
class Time:
    monotonic = staticmethod(time.monotonic)
    @staticmethod
    def sleep(seconds):
        if clock is None:
            return sleep(seconds)
        sleep(0.002)
        clock.time += seconds
guard.time = Time
real_send = guard.send
def sends(pid, number):
    real_send(pid, number)
    if clock is not None and number == signal.SIGKILL:
        # The simulated time does not run while the kernel ends a process.
        try:
            os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
        except ChildProcessError:
            pass
guard.send = sends
def simulated(now=0):
    global clock
    clock = Clock(now)
    start = guard.Supervisor(clock=clock)
    start.began = 0
    return start
def deaf_client(name):
    clock.awaited = name
    return client(f"deaf(); ready({name!r}); time.sleep(15)")
def quick_client(text="quick"):
    clock.awaited = None
    return client(f"print({text!r})")
PROGRAM = f"ROOT = {ROOT!r}\\n" + sys.argv[2]
PROGRAM = f"PROGRAM = {PROGRAM!r}\\n" + PROGRAM
told = {}
def client(program):
    return [sys.executable, "-I", "-B", "-c", PROGRAM + program]
def show(outcome):
    return {"status": outcome.status, "stdout": outcome.stdout.decode(), "stderr": outcome.stderr.decode(), "whole": outcome.whole, "stopped": outcome.stopped, "alone": outcome.alone, "left": outcome.left, "answered": outcome.answered()}
def refused(steps):
    try:
        steps()
    except guard.Refusal as refusal:
        return [refusal.status, str(refusal)]
def record():
    directory = guard.open_directory()
    try:
        found = guard.read_record(directory)
    finally:
        os.close(directory)
    return found and found["stage"]
def wait(name):
    while not os.path.exists(f"{ROOT}/{name}"):
        time.sleep(0.01)
def itself(number):
    os.kill(os.getpid(), number)
began = time.monotonic()
exec(sys.argv[3])
told["seconds"] = time.monotonic() - began
print(json.dumps(told), flush=True)
`

type Shown = {
  status: number | null
  stdout: string
  stderr: string
  whole: boolean
  stopped: boolean
  alone: boolean
  left: boolean
  answered: boolean
}

// The start of a process, which tells it from a later one with the same number.
const isAlive = (pid: number, started: string): boolean => {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8")
    return text.slice(text.lastIndexOf(")") + 2).split(" ")[19] === started
  } catch {
    return false
  }
}

const survivors = ({ root }: Guard): number[] => {
  const file = join(root, "processes")
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
  assert.ok(lines.length <= 20, "a test never has more than 20 processes")
  return lines.flatMap((line) => {
    const [pid, started = ""] = line.split(" ")
    return isAlive(Number(pid), started) ? Number(pid) : []
  })
}

const prepare = (t: TestContext): Guard => {
  const guard = install(t)
  guard.after(() => {
    for (const pid of survivors(guard)) process.kill(pid, "SIGKILL")
  })
  return guard
}

// What the steps of a test told, with their time and what came out as an error.
type Told = Record<string, unknown> & { seconds: number; said: string }

const begin = (guard: Guard, steps: string, more: readonly string[] = []) => {
  const child = python(guard, ["-c", DRIVER, guard.script, PROGRAM, steps, ...more])
  guard.after(() => end(child))
  const ended = once(child, "close")
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const answer = async (): Promise<Told> => {
    const { value, done } = await lines.next()
    await ended
    assert.ok(!done, `the driver ended: ${stderr}`)
    assert.deepEqual(survivors(guard), [], "no process is left")
    return { ...(JSON.parse(value) as Told), said: stderr }
  }
  return { child, answer }
}

const perform = (guard: Guard, steps: string) => begin(guard, steps).answer()

const until = async (guard: Guard, name = "ready") => {
  const limit = Date.now() + 10_000
  while (!existsSync(join(guard.root, name))) {
    assert.ok(Date.now() < limit, `${name} did not come`)
    await new Promise((next) => setTimeout(next, 10))
  }
}

const good = { whole: true, stopped: false, alone: true, left: false, answered: true }

const seconds = (text: string) => Number(text.replace(",", "."))

describe("a client of a start (Spec 004, 8.5, B2)", { timeout: 60_000 }, () => {
  it("gets its whole input, and its whole answer and status come back", async (t) => {
    const told = await perform(
      prepare(t),
      `
with guard.Supervisor() as start:
    given = b"x" * 1_000_000
    echo = start.run(client("data = sys.stdin.buffer.read(); sys.stdout.buffer.write(data); sys.stderr.write(str(os.getsid(0) == os.getpid()))"), *FAR, given=given)
    told["same"] = echo.stdout == given
    echo.stdout = b""
    told["echo"] = show(echo)
    told["deaf"] = show(start.run(client("print('no input')"), *FAR, given=given))
    told["none"] = show(start.run(client("print(repr(sys.stdin.read())); sys.exit(7)"), *FAR))
    told["killed"] = show(start.run(client("os.kill(os.getpid(), signal.SIGKILL)"), *FAR))
    told["absent"] = show(start.run([ROOT + "/absent"], *FAR))
    # As when the client writes and ends between the looks at its output and at itself.
    class Late(guard.selectors.DefaultSelector):
        def select(self, timeout=None):
            ready = super().select(timeout)
            return [one for one in ready if one[0].fd not in outputs] if outputs else ready
    guard.selectors.DefaultSelector, usual = Late, guard.selectors.DefaultSelector
    outputs = range(0, 0)
    talk = start.talk
    def talks(process, *rest):
        global outputs
        outputs = {process.stdout.fileno(), process.stderr.fileno()}
        talk(process, *rest)
    start.talk = talks
    told["late"] = show(start.run(client("print('o' * 50_000); print('e' * 50_000, file=sys.stderr)"), *FAR))
`
    )
    assert.equal(told.same, true)
    assert.deepEqual(told.echo, { ...good, status: 0, stdout: "", stderr: "True" })
    assert.deepEqual(told.deaf, { ...good, status: 0, stdout: "no input\n", stderr: "" })
    assert.deepEqual(told.none, { ...good, status: 7, stdout: "''\n", stderr: "" })
    assert.deepEqual(told.killed, { ...good, status: -9, stdout: "", stderr: "", answered: false })
    const late = { stdout: `${"o".repeat(50_000)}\n`, stderr: `${"e".repeat(50_000)}\n` }
    assert.deepEqual(told.late, { ...good, status: 0, ...late })
    const absent = told.absent as Shown
    assert.deepEqual([absent.status, absent.answered], [null, false])
  })

  it("keeps only a limited part of an answer, and does not stop the client for it", async (t) => {
    const told = await perform(
      prepare(t),
      `
guard.OUTPUT_LIMIT = 100_000
with guard.Supervisor() as start:
    long = start.run(client("sys.stdout.write('o' * 1_000_000); sys.stderr.write('e' * 1_000_000); ready()"), *FAR)
    told["sizes"] = [len(long.stdout), len(long.stderr)]
    told["rest"] = [long.status, long.whole, long.stopped, os.path.exists(ROOT + "/ready")]
    exact = start.run(client("sys.stdout.write('o' * 100_000)"), *FAR)
    told["exact"] = [len(exact.stdout), exact.whole]
`
    )
    assert.deepEqual(told.sizes, [100_000, 100_000])
    assert.deepEqual(told.rest, [0, false, false, true])
    assert.deepEqual(told.exact, [100_000, true])
  })

  it("ends at the cut a client that does not, also one that ignores the first signal", async (t) => {
    const told = await perform(
      prepare(t),
      `
with simulated() as start:
    clock.awaited = "slow"
    told["slow"] = show(start.run(client("ready('slow'); time.sleep(15)"), 30, 40))
    told["cause"] = start.cause == guard.TIME
    told["times"] = [clock.time]
with simulated() as start:
    told["deaf"] = show(start.run(deaf_client("deaf"), 30, 40))
    told["times"].append(clock.time)
with simulated() as start:
    clock.awaited = "stopped"
    told["stopped"] = show(start.run(client("ready('stopped'); os.kill(os.getpid(), signal.SIGSTOP)"), 30, 40))
    told["times"].append(clock.time)
    told["late"] = show(start.run(client("ready('late')"), 30, 40))
`
    )
    const cut = { ...good, stopped: true, alone: false, answered: false, stderr: "" }
    assert.deepEqual(told.slow, { ...cut, status: -15, stdout: "" })
    assert.equal(told.cause, true)
    assert.deepEqual(told.deaf, { ...cut, status: -9, stdout: "" })
    assert.deepEqual(told.stopped, { ...cut, status: -9, stdout: "" })
    assert.equal((told.late as Shown).status, null, "after the cut, there is no process")
    // The signal that can be ignored at the cut, and the other one at the half of the closing.
    const [slow = 0, deaf = 0, stopped = 0] = told.times as number[]
    assert.ok(slow >= 30 && slow < 33, String(slow))
    for (const time of [deaf, stopped]) assert.ok(time >= 35 && time < 38, String(time))
  })

  it("does not wait for a pipe that a descendant keeps, and ends that descendant", async (t) => {
    const told = await perform(
      prepare(t),
      `
with guard.Supervisor() as start:
    told["kept"] = show(start.run(client("""
then("deaf(); ready(); time.sleep(15)", start_new_session=True)
wait("ready")
print("answer")
"""), *FAR))
    told["children"] = sorted(guard.children())
    # Three in a row, each in a session of its own and without the one before.
    told["chain"] = show(start.run(client("""
then('''
then(\\"\\"\\"deaf(); ready("last"); time.sleep(15)\\"\\"\\", start_new_session=True)
wait("last")
''', start_new_session=True)
wait("last")
print("chain")
"""), *FAR))
    told["short"] = show(start.run(client("""
then("time.sleep(0.05)")
print("short")
"""), *FAR))
`
    )
    const kept = { ...good, status: 0, stderr: "", alone: false, answered: false }
    assert.deepEqual(told.kept, { ...kept, stdout: "answer\n" })
    assert.deepEqual(told.children, [])
    assert.deepEqual(told.chain, { ...kept, stdout: "chain\n" })
    assert.deepEqual(told.short, { ...good, status: 0, stdout: "short\n", stderr: "" })
  })

  it("never signals a process that is not its own", async (t) => {
    const guard = prepare(t)
    const other = python(guard, ["-c", "import signal, sys; signal.alarm(25); sys.stdin.read()"])
    guard.after(() => end(other))
    const ended = once(other, "close")
    const told = await perform(
      guard,
      `
listed = guard.children
guard.children = lambda: listed() | {${other.pid}}
with simulated() as start:
    told["cut"] = show(start.run(deaf_client("deaf"), 30, 32))
    guard.send(${other.pid}, signal.SIGKILL)
`
    )
    assert.equal((told.cut as Shown).status, -9)
    assert.deepEqual([other.exitCode, other.signalCode], [null, null])
    other.stdin.end()
    assert.deepEqual(await ended, [0, null])
  })

  it("starts nothing where it could not keep its clients under control", async (t) => {
    const told = await perform(
      prepare(t),
      `
def enter():
    with guard.Supervisor() as start:
        start.run(client("ready('started')"), *FAR)
def without(place, name, other=None):
    real = getattr(place, name)
    if other is None:
        delattr(place, name)
    else:
        setattr(place, name, other)
    try:
        return refused(enter)
    finally:
        setattr(place, name, real)
def fails(*_, **__):
    raise OSError(38, "SENTINEL")
class Library:
    def __init__(self, *_, **__):
        self.prctl = lambda *_: -1
told["refused"] = [
    without(os, "pidfd_open"),
    without(signal, "pidfd_send_signal"),
    without(os, "pidfd_open", fails),
    without(signal, "pidfd_send_signal", fails),
    without(guard.ctypes, "CDLL", Library),
    without(guard.ctypes, "CDLL", fails),
]
own = subprocess.Popen(client("sys.stdin.read()"), stdin=subprocess.PIPE)
told["refused"].append(refused(enter))
told["alive"] = own.poll() is None
own.communicate()
told["started"] = os.path.exists(ROOT + "/started")
told["control"] = refused(enter)
told["after"] = os.path.exists(ROOT + "/started")
`
    )
    const refusal = [
      1,
      "this machine cannot keep the clients of a start under control: nothing was started",
    ]
    assert.deepEqual(told.refused, new Array(7).fill(refusal))
    assert.equal(told.alive, true, "a child of another one is not ended")
    assert.deepEqual([told.started, told.control, told.after], [false, null, true])
  })

  it("has the cuts of the specification, inside the limit of the unit", async (t) => {
    const told = await perform(
      prepare(t),
      `
import importlib
spec.loader.exec_module(guard)
told["phases"] = list(guard.PHASES.values())
told["end"] = guard.END
told["linger"] = guard.LINGER
`
    )
    const text = readFileSync(join(ROOT, "specs/004-infraestrutura.md"), "utf8")
    const table = (heading: string) => {
      const from = text.indexOf(`\n| ${heading} |`) + 1
      assert.ok(from > 0, heading)
      const [, , ...rows] = text.slice(from, text.indexOf("\n\n", from)).split("\n")
      return rows.map((row) =>
        [...row.matchAll(/(?<= )(\d+(?:,\d+)?) s(?= \|)/g)].map(([, value = ""]) => seconds(value))
      )
    }
    const rows = table("Fase | Começa até | Termina até")
    const ends = rows.map(([, last]) => last)
    assert.ok(rows.slice(1).every(([first], index) => first === ends[index]))
    const closings = table("Fase | `TERM` | `KILL` | Fim")
    const phases = told.phases as [number, number][]
    assert.deepEqual(
      phases.map(([cut, last]) => [cut, (cut + last) / 2, last]),
      closings
    )
    // The closing of every phase is inside it, and the one of the start is a phase.
    const limits = phases.map(([, last]) => last)
    assert.deepEqual([...limits, told.end], [...ends.slice(0, 2), ...ends.slice(3, -1)])
    assert.equal(phases[2]?.[0], ends[2])
    assert.ok(phases.every(([cut, last]) => cut < last))
    assert.equal(told.linger, 1)
    const unit = readFileSync(join(ROOT, "infra/systemd/portfolio.service"), "utf8")
    assert.equal(Number(/^TimeoutStartSec=(\d+)$/m.exec(unit)?.[1]), ends.at(-1))
  })
})

describe("a signal or a cut during a start (Spec 004, 8.5, B2)", { timeout: 60_000 }, () => {
  const SIGNALS = [
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ] as const
  const CHECKS = "a signal interrupted the checks: nothing was started"

  it("ends the client of a request, keeps the record and tells the first signal", async (t) => {
    for (const [name, code] of SIGNALS) {
      const guard = prepare(t)
      const { child, answer } = begin(
        guard,
        `
with guard.Supervisor() as start:
    directory = guard.open_directory()
    start.create(directory, 10)
    told["outcome"] = show(start.request(client("deaf(); ready(); time.sleep(15)"), *FAR))
    told["refusal"] = [start.refusal("probe").status, str(start.refusal("probe"))]
    told["protected"] = show(start.run(client("time.sleep(0.2); print('protected')"), *FAR, shielded=True))
    told["cut"] = show(start.run(client("time.sleep(15)"), start.now() + 0.3, start.now() + 0.9, shielded=True))
    told["other"] = show(start.run(client("ready('other')"), *FAR))
    told["again"] = str(start.refusal("probe"))
told["record"] = record()
told["other"]["created"] = os.path.exists(ROOT + "/other")
`
      )
      await until(guard)
      child.kill(name)
      // While the client is being ended, and later: the first one still counts, and nothing gets shorter.
      await new Promise((next) => setTimeout(next, 100))
      child.kill(name === "SIGTERM" ? "SIGINT" : "SIGTERM")
      await new Promise((next) => setTimeout(next, 400))
      child.kill("SIGHUP")
      const told = await answer()
      assert.deepEqual([child.exitCode, child.signalCode], [0, null], told.said)
      const outcome = told.outcome as Shown
      assert.deepEqual([outcome.status, outcome.stopped, outcome.left], [-9, true, false], name)
      const said = "a signal interrupted stage probe: do not repeat before a reconciliation"
      assert.deepEqual(told.refusal, [code, said])
      assert.equal(told.again, said)
      assert.deepEqual(told.protected, { ...good, status: 0, stdout: "protected\n", stderr: "" })
      assert.equal((told.cut as Shown).stopped, true, "its own cut still counts")
      const other = told.other as Shown & { created: boolean }
      assert.deepEqual([other.status, other.stopped, other.created], [null, true, false])
      assert.equal(told.record, "probe")
      assert.equal(told.said, "")
      assert.ok(told.seconds < 8, `the signal does not wait for the cut: ${told.seconds}`)
    }
  })

  it("takes the record back when no request went out, wherever the signal comes", async (t) => {
    const guard = prepare(t)
    const told = await perform(
      guard,
      `
names = ("open", "fstat", "read", "write", "fsync", "close", "rename", "unlink")
real = {name: getattr(os, name) for name in names}
calls, at = [], None
def watch(name):
    def call(*arguments, **options):
        global at
        calls.append(name)
        if at == len(calls) - 1:
            at = None
            itself(signal.SIGTERM)
        return real[name](*arguments, **options)
    return call
def steps(number, hit):
    global at
    with guard.Supervisor() as start:
        directory = guard.open_directory()
        try:
            for name in names:
                setattr(os, name, watch(name))
            calls.clear()
            at = hit
            try:
                start.create(directory, 10)
            finally:
                for name in names:
                    setattr(os, name, real[name])
            if number:
                itself(number)
                start.request(client("ready('started')"), *FAR)
        finally:
            os.close(directory)
told["after"] = []
for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    told["after"].append([refused(lambda: steps(number, None)), record()])
total = len(calls)
told["during"] = [[refused(lambda: steps(None, hit)), record(), sorted(os.listdir(guard.DIRECTORY))] for hit in range(total)]
told["started"] = os.path.exists(ROOT + "/started")
def late():
    with simulated() as start:
        directory = guard.open_directory()
        try:
            start.create(directory, 55)
            clock.time = 70
            start.request(client("ready('started')"), 70, 75)
        finally:
            os.close(directory)
told["late"] = [refused(late), record()]
def before():
    with guard.Supervisor() as start:
        itself(signal.SIGINT)
        start.create(None, 10)
told["before"] = refused(before)
`
    )
    assert.deepEqual(
      told.after,
      SIGNALS.map(([, code]) => [[code, CHECKS], null])
    )
    const during = told.during as unknown[]
    assert.ok(during.length >= 9)
    for (const one of during) assert.deepEqual(one, [[143, CHECKS], null, []])
    assert.equal(told.started, false)
    assert.deepEqual(told.late, [
      [124, "the time to check the project ended: nothing was started"],
      null,
    ])
    assert.deepEqual(told.before, [130, CHECKS])
  })

  it("counts a request before there is a process for it", async (t) => {
    const guard = prepare(t)
    const told = await perform(
      guard,
      `
def steps(act):
    with simulated() as start:
        directory = guard.open_directory()
        try:
            start.create(directory, 55)
            run = start.run
            def between(*arguments, **options):
                act()
                return run(*arguments, **options)
            start.run = between
            outcome = start.request(client("ready('started')"), 70, 75)
            return [show(outcome)["status"], outcome.answered(), start.refusal("probe").status if start.cause else None, str(start.refusal("probe")) if start.cause else None, record()]
        finally:
            os.close(directory)
def again():
    os.unlink(guard.DIRECTORY + "/attempt.json")
told["signal"] = steps(lambda: itself(signal.SIGTERM))
again()
told["time"] = steps(lambda: setattr(clock, "time", 70))
again()
real = subprocess.Popen
def fails(*_, **__):
    raise OSError(11, "SENTINEL")
guard.subprocess.Popen = fails
told["failed"] = steps(lambda: None)
guard.subprocess.Popen = real
told["started"] = os.path.exists(ROOT + "/started")
`
    )
    assert.deepEqual(told.signal, [
      ...[null, false, 143],
      "a signal interrupted stage probe: do not repeat before a reconciliation",
      "probe",
    ])
    assert.deepEqual(told.time, [
      ...[null, false, 124],
      "the time of stage probe ended and its effects are unknown: do not repeat before a reconciliation",
      "probe",
    ])
    assert.deepEqual(told.failed, [null, false, null, null, "probe"])
    assert.equal(told.started, false)
  })

  it("ends its clients also when its own code fails", async (t) => {
    const told = await perform(
      prepare(t),
      `
def steps():
    with guard.Supervisor() as start:
        def fails(*_):
            wait("ready")
            raise MemoryError
        start.stops = lambda *_: os.path.exists(ROOT + "/ready") and fails()
        start.run(client("deaf(); ready(); print(1, flush=True); time.sleep(15)"), *FAR)
try:
    steps()
except MemoryError:
    told["failed"] = True
told["children"] = sorted(guard.children())
# Out of run(), three in a row: each one is a child of this process only after the end of the one before.
def outside():
    with guard.Supervisor():
        subprocess.Popen(client("deaf(); chain(2); time.sleep(15)"))
        wait("chain")
        raise MemoryError
try:
    outside()
except MemoryError:
    told["outside"] = sorted(guard.children())
told["handlers"] = signal.getsignal(signal.SIGTERM) == signal.SIG_DFL and signal.getsignal(signal.SIGINT) is signal.default_int_handler
`
    )
    assert.deepEqual([told.failed, told.children, told.handlers], [true, [], true])
    assert.deepEqual(told.outside, [])
  })
})

// What the tests of the protection share: processes that take no signal, and the steps that they tell.
const STEPS = `
stuck = set()
everything = False
def send(pid, number):
    # A process that waits in the kernel takes no signal until it comes out.
    if everything:
        stuck.add(pid)
    if pid not in stuck:
        sends(pid, number)
guard.send = send
def clean():
    # What could not be ended above, now that this test lets it.
    for pid in guard.children():
        real_send(pid, signal.SIGKILL)
    while True:
        try:
            os.waitpid(-1, 0)
        except ChildProcessError:
            break
`

// The protection of start-guard.py with the real postgres-volume.sh, from the end of a start. Docker is a
// program of this test: it answers from a list of containers, at once or after some simulated seconds.
const DOCKER = `
import json
step, waits = os.environ["STEP"], os.environ["WAITS"]
if waits:
    deaf()
    ready(step)
    wait(step + ".go")
words = sys.argv[3:]
with open(ROOT + "/world") as file:
    world = json.load(file)
if words[0] == "ps":
    for one in world:
        if "--all" in words or one["running"]:
            print(one["id"], one["kind"])
elif words[:2] == ["container", "inspect"]:
    for one in world:
        if one["id"] in words[4:]:
            print(one["id"], json.dumps(one["timeout"]))
elif words[0] == "stop":
    own = next(one for one in world if one["id"] == words[1])
    if own.get("signals"):
        # The one that asked is the guard, which has to go on until the end of this stop.
        os.kill(os.getppid(), signal.SIGTERM)
        time.sleep(0.1)
    own["running"] = own.get("stays", False)
    if own.get("vanishes"):
        world.remove(own)
    with open(ROOT + "/world", "w") as file:
        json.dump(world, file)
    sys.exit(own.get("status", 0))
else:
    sys.exit(97)
`
const GUARDED = `
import json
with open(ROOT + "/docker", "w") as file:
    file.write(f"#!{sys.executable} -IB\\n{PROGRAM}{sys.argv[4]}")
os.chmod(ROOT + "/docker", 0o700)
plan = json.loads(sys.argv[5])
with open(ROOT + "/world", "w") as file:
    json.dump(plan["world"], file)
told["steps"] = []
directory = guard.open_directory()
try:
    with simulated(54) as start:
        start.create(directory, 55)
        guard.advance(directory, start.attempt, "protection")
        start.emitted = True
        run = start.run
        seen = {}
        def watched(arguments, cut, end, **options):
            global everything
            words = [word for word in arguments if word in ("all", "running", "inspect", "stop")]
            name = " ".join([words[0], *(arguments[-1][:1] if words[0] == "stop" else "")])
            if name == "running":
                name = "confirm" if "running" in seen else "running"
            seen[name] = True
            takes = plan["takes"].get(name)
            os.environ["STEP"], os.environ["WAITS"] = name.replace(" ", "-"), "yes" if takes is not None else ""
            clock.awaited, clock.takes = (None, None) if takes is None else (name.replace(" ", "-"), takes if takes >= 0 else None)
            everything = plan.get("stuck", False)
            began = clock.time
            outcome = run(arguments, cut, end, **options)
            told["steps"].append({"name": name, "began": began, "ended": clock.time, "end": end, "status": outcome.status, "stopped": outcome.stopped})
            clock.time = plan["jumps"].get(name, clock.time)
            return outcome
        start.run = watched
        clock.time = plan.get("from", 195)
        own = guard.Start(start, directory, [])
        own.engine, own.volume, own.stage = [ROOT + "/docker", "--context", "test"], "portfolio_postgres-data", "protection"
        own.scripts = plan["scripts"]
        told["code"] = own.protect(plan.get("code", 0))
        told["all"] = start.all_answered()
    told["exit"] = clock.time
finally:
    clean()
    os.close(directory)
`

type Step = {
  name: string
  began: number
  ended: number
  end: number
  status: number | null
  stopped: boolean
}
type OnVolume = {
  id: string
  kind: "product" | "other"
  running: boolean
  timeout: number | null
  // What its stop does: it goes on, was removed before, sends a signal to the guard, and ends with this.
  stays?: boolean
  vanishes?: boolean
  signals?: boolean
  status?: number
}

describe("the protection of the volume, by a simulated clock", { timeout: 120_000 }, () => {
  const NEVER = -1
  const product: OnVolume = { id: "d".repeat(64), kind: "product", running: true, timeout: 30 }
  const other = (letter: string, timeout: number | null = null): OnVolume => ({
    ...{ id: letter.repeat(64), kind: "other", running: true, timeout },
  })
  const [first, second, third] = [other("a"), other("b"), other("c")]
  const DATABASE = "stop d"
  const ids = (...own: OnVolume[]) => own.map(({ id }) => id).join(" ")
  const mounts = "portfolio_postgres-data"
  const stopped = (...own: OnVolume[]) =>
    `postgres volume: unexpected container(s) mount ${mounts} and were stopped: ${ids(...own)}\n`
  const failed = (ended: boolean) =>
    `postgres volume: could not stop the unexpected container(s) on ${mounts}; ${
      ended
        ? "the expected container was stopped too"
        : "the stop of the expected container was not confirmed, so PostgreSQL may still be running"
    }\n`
  // A client that was cut, and not only a container that did not stop.
  const LATE =
    "start guard: the time of stage protection ended and its effects are unknown: do not repeat before a reconciliation\n"
  const noTime = (...own: OnVolume[]) =>
    `postgres volume: no time was left to stop: ${ids(...own)}\n`

  const protect = async (
    t: TestContext,
    world: readonly OnVolume[],
    {
      takes = {},
      jumps = {},
      ...more
    }: {
      takes?: Record<string, number>
      jumps?: Record<string, number>
      from?: number
      stuck?: boolean
      code?: number
    } = {}
  ) => {
    const scripts = join(ROOT, "infra/compose")
    const plan = JSON.stringify({ world, takes, jumps, scripts, ...more })
    const told = await begin(prepare(t), `${STEPS}${GUARDED}`, [DOCKER, plan]).answer()
    const steps = told.steps as Step[]
    for (const { name, began, ended, end: last } of steps) {
      assert.ok(
        ended <= last + 0.05,
        `${name}, from ${began}, ended at ${ended} and not at ${last}`
      )
    }
    assert.ok(Number(told.exit) <= 290, String(told.exit))
    const step = (name: string) => steps.find((own) => own.name === name)
    const { code, all, exit, said } = told
    return { code, all, exit, said, names: steps.map(({ name }) => name), step }
  }

  it("lets two slow containers stop, and keeps the database", async (t) => {
    const { names, code, all, said, step } = await protect(t, [first, product, second], {
      takes: { "stop a": 10, "stop b": 10 },
    })
    assert.deepEqual(names, ["all", "inspect", "stop a", "stop b", "running"])
    assert.deepEqual([code, all, said], [1, true, stopped(first, second)])
    assert.ok((step("stop b")?.ended ?? 0) >= 215)
  })

  it("keeps the time of the database from containers that never stop", async (t) => {
    const { names, code, all, said, step } = await protect(t, [first, product, second], {
      takes: { all: 3, "stop a": NEVER, "stop b": NEVER, running: NEVER, [DATABASE]: 30 },
    })
    assert.deepEqual(names, ["all", "inspect", "stop a", "stop b", "running", DATABASE, "confirm"])
    const defense = step(DATABASE)
    assert.ok(defense && defense.began > 241 && defense.began <= 242.05, String(defense?.began))
    assert.deepEqual([defense.status, code, said], [0, 124, `${failed(true)}${LATE}`])
    assert.equal(all, false, "the first stops have no answer")
  })

  it("keeps every phase inside its limit when nothing of it answers", async (t) => {
    const takes = Object.fromEntries(
      ["inspect", "stop a", "stop b", "running", DATABASE, "confirm"].map((name) => [name, NEVER])
    )
    for (const stuck of [false, true]) {
      const told = await protect(t, [first, product, second], { takes, stuck })
      assert.deepEqual([told.code, told.all, told.said], [124, false, `${failed(false)}${LATE}`])
      assert.ok(told.names.includes(DATABASE), "the database is still asked to stop")
      assert.ok(Number(told.exit) > 285, String(told.exit))
    }
  })

  it("chooses no container without a list, and tells it before the next phase", async (t) => {
    const told = await protect(t, [first, product], { takes: { all: NEVER } })
    assert.deepEqual(told.names, ["all"])
    assert.ok(Number(told.exit) <= 200.05)
    const says = "postgres volume: Docker did not list the containers\n"
    assert.deepEqual([told.code, told.said], [124, `${says}${LATE}`])
  })

  it("starts a stop only when its whole time fits, and uses the slack of the phase", async (t) => {
    const two = [first, second]
    for (const [at, went, left] of [
      [206, two, []],
      [208, two, []],
      [208.5, [first], [second]],
      [223, [first], [second]],
      [223.5, [], two],
    ] as const) {
      const told = await protect(t, [...two, product], {
        takes: { "stop a": NEVER, "stop b": NEVER },
        jumps: { inspect: at },
      })
      const stops = told.names.filter((name) => name.startsWith("stop ") && name !== DATABASE)
      assert.deepEqual(
        stops,
        went.map(({ id }) => `stop ${id[0]}`),
        String(at)
      )
      const untreated = left.length > 0 ? noTime(...left) : ""
      const late = went.length > 0 ? LATE : ""
      assert.equal(told.said, `${untreated}${failed(true)}${late}`, String(at))
      assert.ok(told.names.includes(DATABASE), String(at))
      // A container without a turn has no request, so every answer came.
      assert.equal(told.all, went.length === 0, String(at))
    }
  })

  it("stops the database until the last instant that leaves its whole time", async (t) => {
    for (const [at, goes] of [
      [241, true],
      [247, true],
      [247.5, false],
    ] as const) {
      const told = await protect(t, [{ ...first, stays: true }, product], {
        takes: { [DATABASE]: NEVER },
        jumps: { running: at },
      })
      assert.equal(told.names.includes(DATABASE), goes, String(at))
      const ends = goes ? [124, `${failed(false)}${LATE}`] : [1, failed(false)]
      assert.deepEqual([told.code, told.said], ends, String(at))
    }
  })

  it("leaves out a third container without time, and one that asks for more than there is", async (t) => {
    const takes = { "stop a": NEVER, "stop b": NEVER, "stop c": NEVER }
    const three = await protect(t, [first, second, third, product], { takes })
    assert.equal(three.said, `${noTime(third)}${failed(true)}${LATE}`)
    for (const timeout of [34, 60, -1]) {
      const patient = other("a", timeout)
      // The other one still gets its turn.
      const told = await protect(t, [patient, second, product], { jumps: { inspect: 200 } })
      assert.deepEqual(told.names.slice(2), ["stop b", "running", DATABASE, "confirm"])
      assert.equal(told.said, `${noTime(patient)}${failed(true)}`, String(timeout))
      assert.equal(told.all, true, "nothing was asked that has no answer")
    }
    // Without its turn, nobody knows that it does not start again, also when it does not run now.
    const halted = { ...other("a", 60), running: false }
    const unsure = await protect(t, [halted, product])
    assert.equal(unsure.said, `${noTime(halted)}${failed(true)}`)
    const fits = await protect(t, [other("a", 33), product], { jumps: { inspect: 200 } })
    assert.equal(fits.said, stopped(first))
  })

  it("tells the end of the database by the last list, and not by the status of its stop", async (t) => {
    const stubborn = { ...first, stays: true }
    const DEFENDED = ["all", "inspect", "stop a", "running", DATABASE, "confirm"]
    for (const [name, database, ended, all] of [
      ["an error, and it stopped", { ...product, status: 1 }, true, false],
      ["an error, and it runs", { ...product, status: 1, stays: true }, false, false],
      ["an answer, and it runs", { ...product, stays: true }, false, true],
    ] as const) {
      const told = await protect(t, [stubborn, database])
      assert.deepEqual(told.names, DEFENDED, name)
      assert.deepEqual([told.code, told.said, told.all], [1, failed(ended), all], name)
    }
  })

  it("stops the database when a container is not there any more for its stop", async (t) => {
    // Without an answer to that stop, nobody knows whether another one is on the files.
    const told = await protect(t, [{ ...first, vanishes: true, status: 1 }, product])
    assert.deepEqual(told.names, ["all", "inspect", "stop a", "running", DATABASE, "confirm"])
    assert.deepEqual([told.code, told.said, told.all], [1, failed(true), false])
  })

  it("ends every stop before it ends by a signal that came during one", async (t) => {
    const says =
      "start guard: a signal interrupted stage protection: do not repeat before a reconciliation\n"
    const signalled = { ...first, signals: true }
    const stop = await protect(t, [signalled, second, product])
    assert.deepEqual(stop.names, ["all", "inspect", "stop a", "stop b", "running"])
    assert.deepEqual([stop.code, stop.said], [143, `${stopped(first, second)}${says}`])
    assert.equal(stop.all, true)
    const defense = await protect(t, [
      { ...first, stays: true },
      { ...product, signals: true },
    ])
    assert.equal(defense.names.at(-1), "confirm")
    assert.deepEqual([defense.code, defense.said], [143, `${failed(true)}${says}`])
  })

  it("keeps the failure of the start, and does not stop a database that is alone", async (t) => {
    const alone = await protect(t, [product])
    assert.deepEqual([alone.names, alone.code, alone.all, alone.said], [["all"], 0, true, ""])
    const told = await protect(t, [first, product], { code: 7 })
    assert.deepEqual([told.code, told.said], [7, stopped(first)])
    assert.ok(!told.names.includes(DATABASE))
  })
})

describe("what a request without an answer leaves", { timeout: 60_000 }, () => {
  it("keeps the doubt after the residue ends, and has none when every request is answered", async (t) => {
    const told = await perform(
      prepare(t),
      `${STEPS}
def both(residue):
    global everything
    directory = guard.open_directory()
    try:
        with simulated() as start:
            start.create(directory, 55)
            before = start.all_answered()
            if residue:
                everything = True
                start.request(deaf_client("residue"), 70, 75)
                everything = False
                stuck.clear()
                for pid in guard.children():
                    sends(pid, signal.SIGKILL)
            later = start.request(quick_client(), 185, 195, shielded=True)
            return [before, later.answered(), later.left, start.all_answered()]
    finally:
        clean()
        guard.remove_record(directory, guard.read_record(directory)["attempt"])
        os.close(directory)
told["with"] = both(True)
told["without"] = both(False)
with simulated() as start:
    read = start.run(quick_client(), 50, 55)
    told["nonzero"] = [start.run(client("sys.exit(3)"), 50, 55).answered(), start.all_answered()]
`
    )
    assert.deepEqual(told.with, [false, true, false, false])
    assert.deepEqual(told.without, [false, true, false, true])
    assert.deepEqual(told.nonzero, [true, false], "an answer is not a success, nor a request")
  })

  it("gives a signal the closing of the phase, and not the rest of it", async (t) => {
    const told = await perform(
      prepare(t),
      `
with simulated(80) as start:
    select = Selector.select
    def signalled(self, timeout=None):
        ready = select(self, 0)
        if not ready:
            itself(signal.SIGTERM)
        return ready
    Selector.select = signalled
    told["outcome"] = show(start.run(deaf_client("deaf"), *guard.PHASES["start"]))
    told["ended"] = clock.time
`
    )
    assert.equal((told.outcome as Shown).status, -9)
    assert.ok(Number(told.ended) >= 85 && Number(told.ended) < 88, String(told.ended))
  })
})

describe("the words of a start (Spec 004, 8.5, B2)", { timeout: 60_000 }, () => {
  it("does not wait for a place that does not take them", async (t) => {
    const guard = prepare(t)
    const told = await perform(
      guard,
      `
guard.TELLING = 1
saved = os.dup(2)
def through(descriptor, steps):
    if descriptor is None:
        os.close(2)
    else:
        os.dup2(descriptor, 2)
    began = time.monotonic()
    try:
        with guard.Supervisor() as start:
            steps(start)
    finally:
        os.dup2(saved, 2)
    return time.monotonic() - began
def words(start):
    start.tell("first", 10)
    start.tell("second", 10)
def late(start):
    start.tell("late", start.now())
told["closed"] = through(None, words)
reading, writing = os.pipe()
os.set_blocking(writing, False)
try:
    while True:
        os.write(writing, b"x" * 4096)
except BlockingIOError:
    pass
os.set_blocking(writing, True)
told["full"] = through(writing, words)
os.close(reading)
told["broken"] = through(writing, words)
told["good"] = through(saved, words)
`
    )
    for (const name of ["closed", "broken", "good"]) assert.ok(Number(told[name]) < 0.9, name)
    const full = Number(told.full)
    assert.ok(full >= 1 && full < 1.9, `only the first one waits: ${full}`)
    assert.equal(told.said, "start guard: first\nstart guard: second\n")
  })
})

// The checks above only prove that nothing is left when they see what is left.
describe("what these tests see", { timeout: 60_000 }, () => {
  it("sees a process that is left", async (t) => {
    const guard = prepare(t)
    const child = python(guard, [
      "-c",
      `ROOT = ${JSON.stringify(guard.root)}\n${PROGRAM}\nready()\nsys.stdin.read()`,
    ])
    guard.after(() => end(child))
    const ended = once(child, "close")
    await until(guard)
    assert.deepEqual(survivors(guard), [child.pid])
    child.stdin.end()
    await ended
    assert.deepEqual(survivors(guard), [])
    writeFileSync(join(guard.root, "processes"), `${process.pid} 1\n`)
    assert.deepEqual(survivors(guard), [], "the same number with another start is another process")
  })

  it("ends what a test that failed leaves", async (t) => {
    let left = ""
    let ended: Promise<unknown[]> | undefined
    await t.test("leaves a process", async (inner) => {
      const guard = prepare(inner)
      const program = `ROOT = ${JSON.stringify(guard.root)}\n${PROGRAM}\nready()\nsys.stdin.read()`
      ended = once(python(guard, ["-c", program]), "close")
      await until(guard)
      left = readFileSync(join(guard.root, "processes"), "utf8").trim()
    })
    assert.deepEqual(await ended, [null, "SIGKILL"])
    const [pid, started = ""] = left.split(" ")
    assert.equal(isAlive(Number(pid), started), false)
  })
})

#!/usr/bin/env python3
"""The record of a start of the product that was left without a confirmation (Spec 004, 8.5, B2).

  start-guard.py status
  start-guard.py reconcile <attempt>|unreadable

and runs a start until its end, only for release-images.sh, which gives it the arguments of its own `up`:

  start-guard.py up docker --context <name> compose <options> -- <service>...

The record is on disk before the first request that may change something in Docker, and goes away only after
a start that was confirmed, or before any request. While it is there, no other start goes on.

`status` only tells it. `reconcile` removes the record of that attempt, with a proof that no request of it
can still act: another boot of this machine, or an answer to every request. Nothing takes the place of the
proof. A record that cannot be read only becomes one that waits for another boot. Both end with

  0   there is no record, or it was reconciled;
  76  there is one, or something in its place that cannot be read, which never passes for an absent one;
  75  another process has the lock of the directory, so the record may still change;
  1   the directory is missing or unsafe, there is nothing to reconcile, or the disk or the output failed.

A signal ends them with 128 and its number, and the same command may be repeated.

A start ends with 0 when it was confirmed, with 75 or 76 as above, with 124 after the time of a phase, with
128 and the number of a signal, with the status of Compose when it failed, and with 1 in any other case.

What is in a record that cannot be read is never shown. Only the standard library is used, as in
frozen-config.py.
"""

import ctypes
import datetime
import fcntl
import json
import os
import re
import secrets
import select
import selectors
import signal
import stat
import subprocess
import sys
import threading
import time

# On a disk, because the record has to be there after a power cut. Only tmpfiles.d creates the directory.
DIRECTORY = "/var/lib/portfolio/start-guard"
RECORD = "attempt.json"
# What a cut writing leaves. It never counts as a record, because no request goes out before the rename.
NEW = "attempt.json.new"
BOOT_ID = "/proc/sys/kernel/random/boot_id"

LIMIT = 4096
VERSION = 1
KEYS = {"version", "attempt", "boot", "invocation", "createdAt", "stage"}
AUDIT_KEYS = KEYS | {"proof", "reconciledAt"}
NEW_BOOT = "a new boot"
ANSWERED = "complete answers"
# In the place of an attempt, for a record that does not tell its own.
UNREADABLE = "unreadable"
# What may still have a request without an answer: the check of the volume, the start or the stops after it.
# Nothing has in `ended`, and nobody knows in `unknown`.
STAGES = ("probe", "start", "protection", "ended", "unknown")
IDENTIFIER = re.compile(r"[0-9a-f]{32}")
BOOT = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
DATE_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
DATE = re.compile(r"[0-9]{4}(?:-[0-9]{2}){2}T[0-9]{2}(?::[0-9]{2}){2}Z")

FAILED, BUSY, PENDING, TIMED_OUT = 1, 75, 76, 124
SIGNALS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
# In the place of a signal, as what stopped a start.
TIME = "time"

# Seconds since the entry of a start at which each phase cuts its client, and at which it ends. Closing the
# client is in between, and never takes the time of the next phase. Each stop of `stops` has its own two
# limits inside the phase. systemd ends a start at 300.
PHASES = {
    "checks": (53, 55),
    "probe": (70, 75),
    "start": (185, 195),
    "list": (199, 200),
    "stops": (237, 238),
    "relist": (241, 242),
    "defense": (281, 282),
    "confirm": (285, 286),
}
END = 290
# Seconds for what a client leaves to end by itself, and for a message to get out.
LINGER = 1
TELLING = 1
# Seconds to end what a failure of this program left, if there are any before the end.
LEAVING = 1
# Seconds to wait for a command that only reads the record, and for the container of the check to go away.
WAITING = 1
GOING = 3
# Between two looks at the health of the product.
HEALTH_TICK = 0.5
TICK = 0.02
# Of each output of a client. The whole project is far below it.
OUTPUT_LIMIT = 4 * 1024 * 1024
CHUNK = 65536
# The only words of the scripts that go on. Each one is a fixed text, with names that they checked.
KNOWN_LINE = re.compile(r"(?:release images|postgres volume): [ -~]+")
CONTAINER = re.compile(r"[0-9a-f]{64}")
ON_VOLUME = re.compile(r"([0-9a-f]{64}) (product|other)")
TOLERANCE = re.compile(r"([0-9a-f]{64}) (null|-?[0-9]{1,9})")
# Seconds that Docker gives a container to stop, when it does not tell: its own default, and the ones of the
# database in the Compose file.
STOP_TIMEOUT = 10
DATABASE_TIMEOUT = 30
# Seconds of the client of a stop besides those. The last one is for its closing.
STOP_CLIENT = 5
STOP_CLOSING = 1
PROBE = re.compile(r"probe-[0-9a-f]{32}\.cid")
LOCAL = re.compile(rb"unix:///[ -~]+\n")
LABEL = "label=com.docker.compose."
PR_SET_CHILD_SUBREAPER, PR_GET_CHILD_SUBREAPER = 36, 37
NOT_READ = "the record of the last start cannot be read: nothing was started"
READING = "another command is reading the record: nothing was started"
NOT_CONFIRMED = "the record was not confirmed on disk: nothing was started"


class Refusal(Exception):
    """Its text is fixed, and goes with the status of the command."""

    def __init__(self, status, text):
        super().__init__(text)
        self.status = status


class Unreadable(Exception):
    """There is something in the place of the record, and it is not a record."""


class NotRemoved(Exception):
    """The record may still be there, or come back after a power cut."""


class Interrupted(BaseException):
    """A signal during a command of the operator. Nothing that handles an error takes it."""

    def __init__(self, number):
        super().__init__(number)
        self.number = number


def is_own(descriptor, is_kind, mode):
    own = os.fstat(descriptor)
    return is_kind(own.st_mode) and own.st_uid == os.geteuid() and stat.S_IMODE(own.st_mode) == mode


def open_directory():
    """The directory of the record, which is also its lock."""
    try:
        directory = os.open(DIRECTORY, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        safe = is_own(directory, stat.S_ISDIR, 0o700)
    except OSError:
        safe = False
    if not safe:
        raise Refusal(
            FAILED, "the directory of the record is missing or unsafe: nothing was started"
        )
    return directory


def lock(directory, kind):
    """Keeps the lock until this process ends. Only readers share it.

    Never waits for a start or a reconciliation. A command that only reads takes an instant, and is not one.
    """
    limit = time.monotonic() + WAITING
    while True:
        try:
            fcntl.flock(directory, kind | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            pass
        try:
            # Nobody gets this one while the other kind is taken.
            fcntl.flock(directory, fcntl.LOCK_SH | fcntl.LOCK_NB)
            fcntl.flock(directory, fcntl.LOCK_UN)
        except BlockingIOError:
            raise Refusal(
                BUSY, "another start or reconciliation is running: nothing was started"
            ) from None
        if time.monotonic() >= limit:
            raise Refusal(BUSY, READING)
        time.sleep(TICK)


def unique_object(pairs):
    parsed = dict(pairs)
    if len(parsed) != len(pairs):
        raise ValueError("duplicate key")
    return parsed


def is_text(value, form):
    return type(value) is str and form.fullmatch(value) is not None


def is_date(value):
    if not is_text(value, DATE):
        return False
    try:
        datetime.datetime.strptime(value, DATE_FORMAT)
    except ValueError:
        return False
    return True


def parse(content, keys=KEYS):
    """The record in these bytes, which have to be exactly one that this version writes.

    With the keys of an audit, the same record, its proof and the date.
    """
    try:
        record = json.loads(content.decode("utf-8"), object_pairs_hook=unique_object)
        # The type counts, because Python takes True and 1.0 for 1.
        valid = (
            type(record) is dict
            and record.keys() == keys
            and type(record["version"]) is int
            and record["version"] == VERSION
            and is_text(record["attempt"], IDENTIFIER)
            and is_text(record["boot"], BOOT)
            and (record["invocation"] is None or is_text(record["invocation"], IDENTIFIER))
            and is_date(record["createdAt"])
            and record["stage"] in STAGES
            and (
                keys == KEYS
                or (record["proof"] in (NEW_BOOT, ANSWERED) and is_date(record["reconciledAt"]))
            )
        )
    except (ValueError, RecursionError):
        valid = False
    if not valid:
        raise Unreadable
    return record


def read_file(directory, name):
    """The bytes of a file of this directory, or None when there is nothing. Anything else is Unreadable."""
    try:
        # Neither follows a link, also one to nothing, nor waits for the other side of a pipe.
        file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return None
    except OSError:
        raise Unreadable from None
    try:
        try:
            if not is_own(file, stat.S_ISREG, 0o600):
                raise Unreadable
            content = b""
            while len(content) <= LIMIT and (more := os.read(file, LIMIT + 1 - len(content))):
                content += more
        finally:
            os.close(file)
    except OSError:
        raise Unreadable from None
    if len(content) > LIMIT:
        raise Unreadable
    return content


def read_record(directory):
    """The record, or None when there is nothing in its place. Anything else is Unreadable."""
    content = read_file(directory, RECORD)
    return None if content is None else parse(content)


def known_record(directory):
    try:
        return read_record(directory)
    except Unreadable:
        raise Refusal(PENDING, NOT_READ) from None


def current_boot():
    """The boot of this machine, or None when the kernel does not tell it in the known form."""
    try:
        with open(BOOT_ID, encoding="ascii") as file:
            boot = file.read(LIMIT).removesuffix("\n")
    except (OSError, ValueError):
        return None
    return boot if BOOT.fullmatch(boot) else None


def date_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime(DATE_FORMAT)


def new_record(stage, invocation=None):
    return {
        "version": VERSION,
        "attempt": secrets.token_hex(16),
        "boot": current_boot(),
        "invocation": invocation,
        "createdAt": date_now(),
        "stage": stage,
    }


def put_file(directory, name, content, keys=KEYS):
    """Writes the whole file on disk, and only then gives it its name, also on disk.

    Writes only what it would read, so a boot that is not known stops it.
    """
    parse(content, keys)
    try:
        os.unlink(NEW, dir_fd=directory)
    except FileNotFoundError:
        pass
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    file = os.open(NEW, flags, 0o600, dir_fd=directory)
    try:
        if not is_own(file, stat.S_ISREG, 0o600):
            raise Unreadable
        rest = memoryview(content)
        while rest:
            rest = rest[os.write(file, rest) :]
        os.fsync(file)
    finally:
        os.close(file)
    os.rename(NEW, name, src_dir_fd=directory, dst_dir_fd=directory)
    os.fsync(directory)


def pending(record):
    return Refusal(
        PENDING,
        f"a previous start was not confirmed (attempt {record['attempt']}, stage {record['stage']}): "
        "nothing was started",
    )


def create_record(directory):
    """Records a new attempt, and returns it only when the record is on disk.

    The caller keeps the directory open, and with it the lock. Never writes over what is there. After an
    error, no request went out, so it takes its own record back; if it cannot, the record stays in sight.
    """
    lock(directory, fcntl.LOCK_EX)
    found = known_record(directory)
    if found is not None:
        raise pending(found)
    invocation = os.environ.get("INVOCATION_ID")
    record = new_record("probe", invocation if is_text(invocation, IDENTIFIER) else None)
    try:
        put_file(directory, RECORD, json.dumps(record).encode())
    except (OSError, Unreadable):
        take_back(directory, record["attempt"])
        raise Refusal(FAILED, NOT_CONFIRMED) from None
    return record["attempt"]


def advance(directory, attempt, stage):
    """Changes the stage of the record of this attempt, as durably as it was created."""
    record = read_record(directory)
    if record is None or record["attempt"] != attempt:
        raise Unreadable
    put_file(directory, RECORD, json.dumps({**record, "stage": stage}).encode())


def take_back(directory, attempt):
    try:
        os.unlink(NEW, dir_fd=directory)
    except OSError:
        pass
    try:
        remove_record(directory, attempt)
    except NotRemoved:
        pass


def remove_record(directory, attempt):
    """Removes the record of this attempt, and no other one, and ends only with that on disk."""
    lock(directory, fcntl.LOCK_EX)
    try:
        record = read_record(directory)
        if record is None or record["attempt"] != attempt:
            raise NotRemoved
        os.unlink(RECORD, dir_fd=directory)
        os.fsync(directory)
    except (OSError, Unreadable):
        raise NotRemoved from None


def write(descriptor, text):
    # Without the buffers of Python, which would fail again, with words of their own, at the end.
    os.write(descriptor, text.encode())


def write_or_not(descriptor, text):
    try:
        write(descriptor, text)
    except OSError:
        pass


def status():
    directory = open_directory()
    lock(directory, fcntl.LOCK_SH)
    record = known_record(directory)
    if record is None:
        # A removal that was cut may not be on disk, and the record would come back after a power cut.
        os.fsync(directory)
        write(1, "no pending start\n")
        return 0
    now = current_boot()
    boot = "unknown" if now is None else "same" if now == record["boot"] else "another"
    write(
        1,
        f"attempt: {record['attempt']}\n"
        f"stage: {record['stage']}\n"
        f"created: {record['createdAt']}\n"
        f"invocation: {record['invocation'] or 'none'}\n"
        f"boot: {boot}\n",
    )
    return PENDING


def children():
    """The processes whose parent is this one, also the ones that lost theirs."""
    found = set()
    for task in os.listdir("/proc/self/task"):
        try:
            with open(f"/proc/self/task/{task}/children", encoding="ascii") as file:
                found.update(map(int, file.read().split()))
        except FileNotFoundError:  # A thread that ended.
            pass
    return found


def parent_of(pid):
    try:
        with open(f"/proc/{pid}/stat", "rb") as file:
            # The name of the program comes before, and may have anything in it.
            return int(file.read().rpartition(b")")[2].split()[1])
    except (OSError, ValueError, IndexError):
        return None


def send(pid, number):
    """Only to a child of this process, by a descriptor that no later process with its number gets."""
    try:
        child = os.pidfd_open(pid)
    except OSError:
        return
    try:
        if parent_of(pid) == os.getpid():
            signal.pidfd_send_signal(child, number)
    except OSError:
        pass
    finally:
        os.close(child)


def has_children():
    try:
        os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT)
    except ChildProcessError:
        return False
    return True


def take_control():
    """Makes the kernel give this process what its clients leave behind, and proves that it did.

    Without that, or without signals by descriptor, a client could go on with requests after the end of a
    start. A child that is already there came from another program, and could not be told from a client.
    """
    try:
        prctl = ctypes.CDLL(None, use_errno=True).prctl
        adopts = ctypes.c_int(0)
        place = ctypes.c_ulong(ctypes.addressof(adopts))
        none = ctypes.c_ulong(0)
        ready = (
            prctl(PR_SET_CHILD_SUBREAPER, ctypes.c_ulong(1), none, none, none) == 0
            and prctl(PR_GET_CHILD_SUBREAPER, place, none, none, none) == 0
            and adopts.value == 1
        )
        with open(f"/proc/self/task/{os.getpid()}/children", encoding="ascii"):
            pass
        own = os.pidfd_open(os.getpid())
        try:
            signal.pidfd_send_signal(own, 0)
        finally:
            os.close(own)
    except (AttributeError, OSError):
        ready = False
    if not ready or has_children():
        raise Refusal(
            FAILED,
            "this machine cannot keep the clients of a start under control: nothing was started",
        )


class Outcome:
    """What is known of a client after it ran."""

    def __init__(self):
        # As in subprocess. None when there was no process, or nobody knows how it ended.
        self.status = None
        self.stdout = bytearray()
        self.stderr = bytearray()
        # Whether both outputs are all that it said.
        self.whole = True
        # Whether a signal or the cut ended it, or did not let it start.
        self.stopped = False
        # Whether it ended, and everything that it started, without being ended by this process.
        self.alone = False
        # Whether something of it, or of an earlier one, may still run.
        self.left = False

    def answered(self):
        """Whether its status is the end of its requests, and nothing can send another one.

        That is not a success: the status may be any one, and who called it knows which one it needs.
        """
        return self.alone and not self.stopped and self.status is not None and self.status >= 0


class Supervisor:
    """Runs the clients of one start, one after the other, and keeps what it takes to end by the cuts.

    The time counts from here, by a clock that nobody sets. A signal is only noted, and the first one counts:
    it never cuts the writing of the record, and what has to run after it is shielded.
    """

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.began = clock()
        self.cause = None
        self.directory = None
        self.attempt = None
        self.emitted = False
        self.doubt = False
        self.silent = False
        self.ended = {}
        self.signalled = {}
        # What did not end in the closing of its phase. Nobody waits for it again.
        self.residue = set()

    def __enter__(self):
        # An inherited choice to ignore them would reap the children, and free their numbers.
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        take_control()
        self.wake, self.waker = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
        self.old_waker = signal.set_wakeup_fd(self.waker, warn_on_full_buffer=False)
        self.handlers = handle(self.note)
        return self

    def __exit__(self, *_):
        # Nothing but a known residue is left here, unless the code above failed. Each one that ends may
        # leave others, so once is not enough, and they get no time of their own.
        now = self.now()
        self.end_children(now, max(now, min(now + LEAVING, END)))
        for number, handler in self.handlers.items():
            signal.signal(number, handler)
        signal.set_wakeup_fd(self.old_waker)
        os.close(self.wake)
        os.close(self.waker)

    def note(self, number, _):
        if self.cause is None:
            self.cause = number

    def now(self):
        return self.clock() - self.began

    def stops(self, cut, shielded=False):
        late = self.now() >= cut
        if late and self.cause is None:
            self.cause = TIME
        return late or (self.cause is not None and not shielded)

    def refusal(self, stage):
        """Why this start stopped. After the first request, its effects are not known."""
        if not self.emitted:
            if self.cause == TIME:
                return Refusal(TIMED_OUT, "the time to check the project ended: nothing was started")
            return Refusal(
                128 + self.cause, "a signal interrupted the checks: nothing was started"
            )
        if self.cause == TIME:
            return Refusal(
                TIMED_OUT,
                f"the time of stage {stage} ended and its effects are unknown: "
                "do not repeat before a reconciliation",
            )
        return Refusal(
            128 + self.cause,
            f"a signal interrupted stage {stage}: do not repeat before a reconciliation",
        )

    def check(self, cut):
        """Refuses a start that has to stop before its first request, and takes its record back."""
        if self.stops(cut):
            if self.attempt is not None:
                take_back(self.directory, self.attempt)
            raise self.refusal("probe")

    def create(self, directory, cut):
        self.check(cut)
        self.attempt = create_record(directory)
        self.directory = directory
        self.check(cut)

    def request(self, arguments, cut, end, **options):
        """Runs a client that may have an effect. It counts from before there is a process."""
        if not self.emitted:
            self.check(cut)
            self.emitted = True
        outcome = self.run(arguments, cut, end, **options)
        if not outcome.answered():
            self.doubt = True
        return outcome

    def all_answered(self):
        """Whether there was a request, and every one got its answer. Without that, no stage is `ended`."""
        return self.emitted and not self.doubt and not self.residue

    def run(self, arguments, cut, end, given=None, shielded=False):
        """Runs a client until it ends, or until the cut or a signal, and then ends it.

        Gives up at `end`: what is still there is a residue, which no later client waits for. After a signal,
        the closing takes no more than it would after the cut.
        """
        outcome = Outcome()
        if self.stops(cut, shielded):
            outcome.stopped = True
            return outcome
        try:
            process = subprocess.Popen(
                arguments,
                stdin=subprocess.DEVNULL if given is None else subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
                # A Ctrl-C reaches only this process, which decides the order.
                start_new_session=True,
            )
        except OSError:
            return outcome
        try:
            self.talk(process, cut, given, shielded, outcome)
            if not outcome.stopped:
                outcome.alone = self.linger(cut, shielded)
        finally:
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe is not None:
                    pipe.close()
            if not outcome.alone:
                now = self.now()
                until = min(end, now + end - cut)
                self.end_children((now + until) / 2, until)
            outcome.left = bool(self.residue)
            outcome.status = self.ended.pop(process.pid, None)
            # Only this class reaps, so subprocess must not look for it later.
            process.returncode = -1 if outcome.status is None else outcome.status
        return outcome

    def talk(self, process, cut, given, shielded, outcome):
        """Gives the input and takes the outputs, until the client ends. Nobody else can keep it here."""
        outputs = {
            process.stdout.fileno(): outcome.stdout,
            process.stderr.fileno(): outcome.stderr,
        }
        client = os.pidfd_open(process.pid)
        try:
            with selectors.DefaultSelector() as waiting:
                for descriptor in (self.wake, client, *outputs):
                    waiting.register(descriptor, selectors.EVENT_READ)
                for descriptor in outputs:
                    os.set_blocking(descriptor, False)
                entry = None
                if given is not None:
                    entry, rest = process.stdin.fileno(), memoryview(given)
                    os.set_blocking(entry, False)
                    waiting.register(entry, selectors.EVENT_WRITE)
                while True:
                    if self.stops(cut, shielded):
                        outcome.stopped = True
                        return
                    ready = {key.fd for key, _ in waiting.select(max(0, cut - self.now()))}
                    if self.wake in ready:
                        os.read(self.wake, CHUNK)
                    for descriptor in ready & outputs.keys():
                        if not take(descriptor, outputs[descriptor], outcome):
                            waiting.unregister(descriptor)
                            del outputs[descriptor]
                    if entry in ready:
                        rest = give(entry, rest)
                        if not rest:
                            waiting.unregister(entry)
                            process.stdin.close()
                            entry = None
                    if client in ready:
                        break
            # What the client said is already in the pipes. What a descendant says later does not count.
            for descriptor, output in outputs.items():
                size = fcntl.fcntl(descriptor, fcntl.F_GETPIPE_SZ)
                for _ in range(size // CHUNK + 1):
                    if not take(descriptor, output, outcome):
                        break
        finally:
            os.close(client)

    def reap(self):
        """Takes the status of every child that ended, and tells whether there is another one."""
        while True:
            try:
                child = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG)
            except ChildProcessError:
                return False
            if child is None:
                return True
            exited = child.si_code == os.CLD_EXITED
            self.ended[child.si_pid] = child.si_status if exited else -child.si_status
            self.signalled.pop(child.si_pid, None)
            self.residue.discard(child.si_pid)

    def is_busy(self):
        """Whether there is a child that is not a known residue."""
        return self.reap() and (not self.residue or not children() <= self.residue)

    def linger(self, cut, shielded):
        """Whether what the client left ends by itself, in a short time."""
        until = min(self.now() + LINGER, cut)
        while self.is_busy():
            if self.now() >= until or self.stops(cut, shielded):
                return False
            time.sleep(TICK)
        # It may be of an earlier client, and still no answer is the end of everything.
        return not self.residue

    def end_children(self, kill_at, until):
        """Ends the client and whatever it started, as each one becomes a child of this process.

        A process in the kernel may not end in time. Then it is a residue, and this one goes on.
        """
        while self.is_busy():
            now = self.now()
            number = signal.SIGKILL if now >= kill_at else signal.SIGTERM
            for pid in children() - self.residue:
                if self.signalled.get(pid) != number:
                    send(pid, number)
                    self.signalled[pid] = number
            if now >= until:
                self.reap()
                self.residue |= children()
                return
            time.sleep(min(TICK, until - now))

    def tell(self, text, cut):
        self.say(f"start guard: {text}", cut)

    def say(self, line, cut):
        """Writes a message, and goes on without it when nobody takes it in time."""
        if self.silent:
            return
        try:
            writer = threading.Thread(target=write_or_not, args=(2, f"{line}\n"), daemon=True)
            writer.start()
        except Exception:
            # What comes next protects the database, and never waits for a word. This goes out if it can now.
            try:
                if select.select([], [2], [], 0)[1]:
                    write_or_not(2, f"{line}\n")
            except (OSError, ValueError):
                pass
            return
        writer.join(max(0, min(cut - self.now(), TELLING)))
        self.silent = writer.is_alive()


class Start:
    """What release-images.sh `up` does: the checks, the record, and the product with its volume."""

    def __init__(self, guard, directory, arguments):
        self.guard = guard
        self.directory = directory
        self.arguments = arguments
        self.scripts = os.path.dirname(os.path.abspath(__file__))
        self.stage = None
        # The services that were healthy at the last look, and the ones with a container.
        self.seen = None, None
        self.untreated = []

    def run(self):
        project = self.check()
        self.guard.create(self.directory, PHASES["probe"][0])
        self.stage = "probe"
        try:
            code = self.probe() or self.start(project)
        except Exception:  # Its text may have anything.
            self.guard.doubt = True
            code = self.fail(f"the guard failed in stage {self.stage}, and its effects are unknown")
        if code == 0:
            try:
                remove_record(self.directory, self.guard.attempt)
                return 0
            except NotRemoved:
                code = self.fail("the product started, but the next start may stay suspended")
        if self.guard.all_answered():
            self.advance("ended")
        self.guard.tell(
            f"attempt {self.guard.attempt} stays pending in stage {self.stage}: "
            "do not repeat before a reconciliation",
            END,
        )
        return code

    def fail(self, text, code=FAILED):
        self.guard.tell(text, END)
        return code

    def stopped(self):
        """Tells that a signal or the cut ended the stage, and gives its status."""
        refusal = self.guard.refusal(self.stage)
        return self.fail(str(refusal), refusal.status)

    def advance(self, stage):
        """Whether the stage is on disk. Without that, the one before stays, which only says less."""
        try:
            advance(self.directory, self.guard.attempt, stage)
        except (OSError, Unreadable):
            return False
        self.stage = stage
        return True

    def relay(self, outcome):
        """Repeats only the fixed lines of a script, and tells whether there was one."""
        lines = outcome.stderr.decode("ascii", "replace").split("\n")
        known = [line for line in lines if KNOWN_LINE.fullmatch(line)]
        for line in known:
            self.guard.say(line, END)
        return bool(known)

    def checked(self, arguments):
        """The output of a program that only reads, before the record. Ends the start when it refuses."""
        outcome = self.guard.run(arguments, *PHASES["checks"])
        self.guard.check(PHASES["checks"][0])
        if outcome.answered() and outcome.status == 0 and outcome.whole:
            return bytes(outcome.stdout)
        if self.relay(outcome):
            raise Told(FAILED)
        raise Refusal(FAILED, "the checks ended without a known answer: nothing was started")

    def check(self):
        """Everything that only reads. Gives the project, which stays in the memory of this process."""
        # The scripts take the project only to an anonymous pipe that is none of the usual three.
        own = 'exec /bin/sh "$0" admit "$@" 9>&1 >/dev/null'
        admission = f"{self.scripts}/release-images.sh"
        told = self.checked(["/bin/sh", "-c", own, admission, *self.arguments]).split(b"\n", 2)
        if len(told) != 3:
            raise Refusal(FAILED, "the checks ended without a known answer: nothing was started")
        self.volume, self.image = told[0].decode(), told[1].decode()

        # Admitted above: docker --context <name> compose <options> -- <services>.
        end = self.arguments.index("--")
        command, self.services = self.arguments[:end], self.arguments[end + 1 :]
        self.engine, context = command[:3], command[2]
        pairs = list(zip(command[4::2], command[5::2]))
        names = [word for pair in pairs if pair[0].startswith("--project-") for word in pair]
        self.name = dict(pairs).get("--project-name", "")
        self.compose = [*command[:4], *names, "--env-file", "/dev/null", "-f", "-"]

        self.checked(self.volume_script("before"))
        address = ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}", context]
        # Another boot of this machine proves nothing about the Docker of another one.
        if not LOCAL.fullmatch(self.checked([*self.engine, *address])):
            raise Refusal(FAILED, "the Docker address is not a local socket: nothing was started")
        return told[2]

    def volume_script(self, mode):
        script = f"{self.scripts}/postgres-volume.sh"
        return ["/bin/sh", script, mode, self.engine[0], self.engine[2], self.volume]

    def probe(self):
        """Looks for the database in the volume, by a container that only reads it. Gives 0 to go on."""
        name = f"probe-{self.guard.attempt}.cid"
        mount = f"type=volume,src={self.volume},dst=/var/lib/postgresql,readonly,volume-nocopy"
        outcome = self.guard.request(
            [
                *[*self.engine, "run", "--rm", "--pull", "never"],
                *["--cidfile", f"{DIRECTORY}/{name}", "--network", "none", "--read-only"],
                *["--cap-drop", "ALL", "--security-opt", "no-new-privileges:true"],
                *["--user", "postgres", "--entrypoint", "grep", "--mount", mount, self.image],
                *["-qx", "18", "/var/lib/postgresql/18/docker/PG_VERSION"],
            ],
            *PHASES["probe"],
        )
        passed = outcome.answered() and outcome.status == 0
        # The client may fail after its request too, so its status alone does not say that nothing is left.
        if not passed and not (outcome.answered() and self.is_gone(name)):
            self.guard.doubt = True
        try:
            os.unlink(name, dir_fd=self.directory)
        except OSError:
            pass
        if self.guard.stops(PHASES["probe"][0]):
            return self.stopped()
        if passed:
            return 0
        if self.guard.doubt:
            return self.fail("the check of the volume has no certain end: the product was not started")
        self.guard.say(
            f"postgres volume: {self.volume} has no PostgreSQL 18 database that the server can read",
            END,
        )
        return FAILED

    def is_gone(self, name):
        """Whether the container with the identifier in this file is not there any more."""
        try:
            file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self.directory)
            try:
                known = os.read(file, LIMIT).decode("ascii", "replace")
            finally:
                os.close(file)
        except OSError:
            return False
        if not CONTAINER.fullmatch(known):
            return False
        # Only the end of the phase cuts a client. A cut by this shorter wait would count as that end.
        until = min(PHASES["probe"][0], self.guard.now() + GOING)
        listing = [*self.engine, "ps", "--all", "--no-trunc", "--quiet", "--filter", f"id={known}"]
        while True:
            listed = self.guard.run(listing, *PHASES["probe"])
            if not listed.answered() or listed.status != 0 or listed.stderr:
                return False
            if not listed.stdout:
                return True
            if self.guard.now() + TICK >= until:
                return False
            time.sleep(TICK)

    def start(self, project):
        """Starts the product, waits for its health and looks at the volume, also after a failure."""
        if not self.advance("start"):
            return self.fail(NOT_CONFIRMED)
        # A start gets its whole time, or does not begin.
        if self.guard.stops(PHASES["probe"][1]):
            return self.stopped()
        try:
            code = self.bring_up(project)
        except Exception:  # The volume needs its protection whatever happened here.
            self.guard.doubt = True
            code = self.fail(
                "the guard failed after the start was asked, and containers may have changed"
            )
        try:
            return self.protect(code)
        except Exception:
            self.guard.doubt = True
            self.fail("the guard failed before the volume was protected: look at its containers now")
            return code or FAILED

    def bring_up(self, project):
        """Asks for the start and waits for its health. Gives 0, or the status of the first failure."""
        options = ["up", "-d", "--pull", "never", "--remove-orphans"]
        outcome = self.guard.request(
            [*self.compose, *options, *self.services], *PHASES["start"], given=project
        )
        if outcome.answered() and outcome.status == 0:
            self.advance("protection")
            return 0 if self.is_healthy() else self.unhealthy()
        # Compose does not wait for the requests that it leaves when it fails.
        self.guard.doubt = True
        if outcome.stopped:
            return self.stopped()
        self.guard.say(
            "release images: the start failed, and containers may have changed: "
            "check them before you repeat",
            END,
        )
        status = FAILED if outcome.status is None else outcome.status
        return 128 - status if status < 0 else status or FAILED

    def unhealthy(self):
        """Tells each service that was not right at the last look, by its name in the unit."""
        if self.guard.cause != TIME:
            return self.stopped()
        healthy, every = self.seen
        if healthy is None or every is None:
            why = "Docker did not answer about its containers"
        else:
            wrong = []
            for service in self.services:
                if every.count(service) == 0:
                    wrong.append(f"{service} has no container")
                elif every.count(service) > 1:
                    wrong.append(f"{service} has more than one container")
                elif service not in healthy:
                    wrong.append(f"{service} is not healthy")
            why = ", ".join(wrong)
        return self.fail(f"the product did not become healthy in time: {why}")

    def names(self, *filters):
        """The services of the containers of the project, or None without a whole answer."""
        labels = [f"{LABEL}project={self.name}", f"{LABEL}oneoff=False", *filters]
        listed = self.guard.run(
            [
                *[*self.engine, "ps", "--all"],
                *[word for label in labels for word in ("--filter", label)],
                *["--format", '{{.Label "com.docker.compose.service"}}'],
            ],
            *PHASES["start"],
        )
        if not listed.answered() or listed.status != 0 or not listed.whole:
            return None
        return [name for name in listed.stdout.decode("utf-8", "replace").split("\n") if name in self.services]

    def is_healthy(self):
        """Whether each service has one container, and it gets healthy before the cut. Only reads."""
        cut = PHASES["start"][0]
        while not self.guard.stops(cut):
            # The second list also shows an older container that is still beside a healthy one.
            seen = self.names("health=healthy"), self.names()
            # An answer that the cut took away says nothing of the product.
            if None not in seen or not self.guard.stops(cut):
                self.seen = seen
            if all(names is not None and sorted(names) == sorted(self.services) for names in seen):
                return True
            time.sleep(HEALTH_TICK)
        return False

    def protect(self, code):
        """Nothing else may be on the volume. The first failure keeps its status, and its words come first.

        Each request has a limit of its own, so a container that is slow to stop never takes the time that the
        database needs for its own stop. Only whole identifiers of a list that Docker just gave are used.
        """
        problem = self.guard_volume(code != 0)
        # Nothing is told before its end, because nobody may be taking the words.
        if self.untreated:
            left = " ".join(self.untreated)
            self.guard.say(f"postgres volume: no time was left to stop: {left}", END)
        if problem is not None:
            self.guard.say(f"postgres volume: {problem}", END)
        # A signal that came before this failure is the first one.
        if code == 0 and self.guard.cause is not None:
            return self.stopped()
        if code == 0 and problem is None and not self.guard.all_answered():
            return self.fail("a client of the start may still run")
        return code or (0 if problem is None else FAILED)

    def guard_volume(self, told):
        """What is wrong with the containers of the volume, after stopping what has to stop, or None.

        With `told`, the start failed: it may leave no database or two, and that failure is the one to tell.
        """
        listed = self.containers("all", "list")
        if listed is None:
            return "Docker did not list the containers"
        products, others = listed
        if len(products) != 1:
            # The others are not ours, and only stop to protect the one container of the product.
            problem = f"expected one portfolio/postgres container on {self.volume}, found {len(products)}"
            if others:
                return f"{problem}, and did not stop the other(s): {' '.join(others)}"
            return None if told else problem
        if not others:
            return None

        database = products[0]
        tolerances = {database: DATABASE_TIMEOUT, **self.tolerances([database, *others])}
        end = PHASES["stops"][1]
        results = [self.stop(one, tolerances.get(one, STOP_TIMEOUT), end) for one in others]
        self.untreated = [one for one, result in zip(others, results) if result is None]
        running = self.containers("running", "relist")
        if all(results) and running is not None and not running[1]:
            return f"unexpected container(s) mount {self.volume} and were stopped: {' '.join(others)}"

        # Two servers on the same files corrupt them, so the database stops too.
        self.stop(database, tolerances[database], PHASES["defense"][1])
        # Only the list after it says whether it did.
        running = self.containers("running", "confirm")
        outcome = (
            "the expected container was stopped too"
            if running is not None and not running[0]
            else "the stop of the expected container was not confirmed, so PostgreSQL may still be running"
        )
        return f"could not stop the unexpected container(s) on {self.volume}; {outcome}"

    def containers(self, which, phase):
        """The product and the other containers of the volume, or None without a whole list."""
        listed = self.guard.run(self.volume_script(which), *PHASES[phase], shielded=True)
        if listed.stopped or listed.status != 0 or not listed.whole:
            return None
        lines = listed.stdout.decode("ascii", "replace").splitlines()
        known = [ON_VOLUME.fullmatch(line) for line in lines]
        if None in known:
            return None
        return tuple([one[1] for one in known if one[2] == kind] for kind in ("product", "other"))

    def tolerances(self, containers):
        """The seconds that each container has to stop. One that Docker does not tell is not here."""
        question = ["container", "inspect", "--format", "{{.Id}} {{json .Config.StopTimeout}}"]
        told = self.guard.run(
            [*self.engine, *question, *containers], *PHASES["list"], shielded=True
        )
        lines = told.stdout.decode("ascii", "replace").splitlines()
        known = [TOLERANCE.fullmatch(line) for line in lines]
        seconds = {one[1]: int(one[2]) for one in known if one and one[2] != "null"}
        # A negative one is a wait without an end.
        return {one: float("inf") if own < 0 else own for one, own in seconds.items() if one in containers}

    def stop(self, container, tolerance, end):
        """Whether Docker answered that it stopped, or None when its whole time did not fit before the end.

        A shorter time would leave the stop without an answer, and take the one of the next phase.
        """
        limit = self.guard.now() + tolerance + STOP_CLIENT
        if limit > end + TICK:
            return None
        outcome = self.guard.request(
            [*self.engine, "stop", container], limit - STOP_CLOSING, limit, shielded=True
        )
        if outcome.status != 0:
            # Docker may still do it.
            self.guard.doubt = True
        return outcome.status == 0 and not outcome.stopped


class Told(Exception):
    """A refusal before the record, whose words are already out."""

    def __init__(self, status):
        super().__init__(status)
        self.status = status


def up(arguments):
    with Supervisor() as guard:
        try:
            directory = open_directory()
            lock(directory, fcntl.LOCK_EX)
            found = known_record(directory)
            if found is not None:
                raise pending(found)
            for name in os.listdir(directory):
                # Of a start that was cut. Without a record, nobody needs it.
                if PROBE.fullmatch(name):
                    try:
                        os.unlink(name, dir_fd=directory)
                    except OSError:
                        pass
            return Start(guard, directory, arguments).run()
        except Refusal as refusal:
            guard.tell(str(refusal), END)
            return refusal.status
        except Told as told:
            return told.status


def take(descriptor, output, outcome):
    """Keeps what the limit lets of one reading. Tells whether there may be more now."""
    try:
        chunk = os.read(descriptor, CHUNK)
    except BlockingIOError:
        return True
    room = OUTPUT_LIMIT - len(output)
    output += chunk[:room]
    if len(chunk) > room:
        outcome.whole = False
    return bool(chunk)


def give(descriptor, rest):
    """What is left of the input. A client may end without it."""
    try:
        return rest[os.write(descriptor, rest[:CHUNK]) :]
    except BlockingIOError:
        return rest
    except BrokenPipeError:
        return rest[:0]


def handle(handler):
    """Sets the handler of the three signals, but for one that the caller ignores, as nohup does."""
    old = {number: signal.getsignal(number) for number in SIGNALS}
    old = {number: known for number, known in old.items() if known is not signal.SIG_IGN}
    for number in old:
        signal.signal(number, handler)
    return old


def interrupt(number, _):
    # Another one would cut the message.
    for other in SIGNALS:
        signal.signal(other, signal.SIG_IGN)
    raise Interrupted(number)


def proof_of(record):
    """Why no request of this attempt can still act, or None."""
    now = current_boot()
    if now is not None and now != record["boot"]:
        return NEW_BOOT
    return ANSWERED if record["stage"] == "ended" else None


def proof_in_audit(directory, attempt):
    """The proof of a reconciliation that removed the record and may not have ended, or None."""
    try:
        content = read_file(directory, f"reconciled-{attempt}.json")
        audit = None if content is None else parse(content, AUDIT_KEYS)
    except Unreadable:
        return None
    return audit["proof"] if audit is not None and audit["attempt"] == attempt else None


def replace_unreadable(directory):
    """Puts a record that waits for another boot in the place of one that cannot be read. Frees nothing."""
    try:
        if stat.S_ISDIR(os.lstat(RECORD, dir_fd=directory).st_mode):
            raise Refusal(
                PENDING,
                "there is a directory in the place of the record: call who answers for this machine",
            )
        record = new_record("unknown")
        put_file(directory, RECORD, json.dumps(record).encode())
    except (OSError, Unreadable):
        raise Refusal(FAILED, NOT_CONFIRMED) from None
    raise Refusal(
        PENDING,
        f"what could not be read is now attempt {record['attempt']}: "
        "the start stays suspended until a reconciliation in another boot",
    )


def reconcile(attempt):
    directory = open_directory()
    lock(directory, fcntl.LOCK_EX)
    try:
        record = read_record(directory)
    except Unreadable:
        if attempt == UNREADABLE:
            replace_unreadable(directory)
        raise Refusal(PENDING, NOT_READ) from None
    if record is not None and record["attempt"] != attempt:
        raise pending(record)
    try:
        if record is None:
            # An earlier execution wrote the audit and removed the record, and the disk may not have it.
            proof = proof_in_audit(directory, attempt)
            if proof is None:
                raise Refusal(FAILED, "there is no record of this attempt: nothing was changed")
            os.fsync(directory)
        else:
            proof = proof_of(record)
            if proof is None:
                raise Refusal(
                    PENDING,
                    f"attempt {attempt} may still have a request in this boot: the start stays suspended",
                )
            audit = {**record, "proof": proof, "reconciledAt": date_now()}
            content = json.dumps(audit).encode()
            put_file(directory, f"reconciled-{attempt}.json", content, AUDIT_KEYS)
            remove_record(directory, attempt)
    except (OSError, Unreadable, NotRemoved):
        raise Refusal(
            FAILED,
            "the reconciliation was not confirmed on disk: the start may stay suspended, so repeat it",
        ) from None
    try:
        # What the check of the volume leaves after a cut. It never counts as a record.
        os.unlink(f"probe-{attempt}.cid", dir_fd=directory)
    except OSError:
        pass
    write(1, f"start guard: attempt {attempt} was reconciled by {proof}: nothing was started\n")
    return 0


def main():
    # A start tells its own ends. Out of them, nobody knows how far it went.
    lost = "the guard failed, and containers may have changed: see its status before another start"
    starts = sys.argv[1:2] == ["up"]
    try:
        handle(interrupt)
        match sys.argv[1:]:
            case ["up", *arguments]:
                return up(arguments)
            case ["status"]:
                return status()
            case ["reconcile", attempt] if attempt == UNREADABLE or IDENTIFIER.fullmatch(attempt):
                return reconcile(attempt)
        raise Refusal(FAILED, "usage: status | reconcile <attempt>|unreadable")
    except Refusal as refusal:
        code, said = refusal.status, str(refusal)
    except Interrupted as interrupted:
        code = 128 + interrupted.number
        said = lost if starts else "a signal interrupted the command: nothing was started"
    except Exception:  # Its text may name a path.
        code = FAILED
        said = lost if starts else "the state of the last start could not be told: nothing was started"
    write_or_not(2, f"start guard: {said}\n")
    return code


if __name__ == "__main__":
    sys.exit(main())

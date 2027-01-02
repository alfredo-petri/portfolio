#!/usr/bin/env python3
"""Reads the configuration of portfolio.service once, for release-images.sh (Spec 004, 8.5).

  frozen-config.py docker --context <name> compose <options>
  frozen-config.py volume docker --host <address> compose <options>
  frozen-config.py mount <mode> <requested service>... -- <all services>... -- docker --context|--host <name> compose <options>
  frozen-config.py channel

The second one is for the restoration, and has a first line with the volume that portfolio.env names. The
third one reads no file: it takes a project that was already rendered from its input, which has to have
these services and no other one, and tells the database volume and the image references by service.
Only prepare applies pre-pull validation to the effective volume name and the requested references.
The last one only tells, by the status 0 or 3, whether the project may go to the descriptor 9. It finds
the input and the outputs of its caller in the descriptors 3, 4 and 5.

Takes the Compose file and every environment file into memory, gives Compose only those bytes and
writes the project that it renders. Each environment file becomes a sealed copy, which Compose may
open again while this process lives. Compose never knows where a file of the host is, and needs every
copy, so it cannot go back to the file or take a copy that it did not open for an absent file.

Compose replaces a $ of an environment file without a word when it knows the variable, also in a
value that another one hides. Only Compose knows its own quotes, comments and escapes, so it is asked:
a second set of copies has a variable that nobody has wherever a name starts, and Compose must refuse
it. Before that, a small project of this file proves that this Compose does refuse, and how it says it.
When it refuses none, that reading without its marks has to be the same project that goes on. Both are
compared in JSON: Compose divides the long lines of YAML, and a mark makes a line longer. Nothing of
those readings goes on.

Nothing that Compose says goes on either, because it may repeat a secret. Only the standard library is
used, as in the evaluator and in the Nginx sanitizer.
"""

import fcntl
import ipaddress
import json
import os
import re
import secrets
import stat
import subprocess
import sys

# The only names that a message may have. A test compares them with the Compose file.
FILES = (
    "portfolio.env",
    "signoz.env",
    "api.env",
    "worker.env",
    "web.env",
    "rum.env",
    "migration.env",
    "local-retention.env",
    "backup.env",
    "local-backup.env",
    "pre-migration-backup.env",
    "erasure-export.env",
    "config-upload.env",
    "backup-verify.env",
    "heartbeat.env",
)
OPTIONS = ("--project-name", "--project-directory", "--env-file", "-f")
SEALS = fcntl.F_SEAL_SEAL | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE

# The one form of env_file in compose.production.yml.
ENV_FILE = re.compile(rb"^    env_file:\n      - path: (/[\w./-]+)\n        required: false$", re.M)
COMMENT = re.compile(rb"^[ \t]*#.*$", re.M)
# The same, and nothing else in it: what follows, but for empty lines, is not deeper than its key. This is
# for the text without comments, which could stand in between.
ONLY_FILE = re.compile(ENV_FILE.pattern + rb"(?=(?:\n *)*?(?:\n {0,4}[^ \n-]|\Z))", re.M)
# Any other mention of a key that reads a file, and every form of YAML that could hide the name of one:
# a key in quotes, an explicit one, an alias and a tag. The versioned file has none of them.
OTHER_FILE = re.compile(
    rb"""\b(?:env_file|include|extends|label_file)\b"""
    rb"""|["'][ \t]*:"""
    rb"""|(?:^[ \t]*(?:-[ \t]+)*|[\[{,][ \t]*)\?"""
    rb"""|\*[\w-]+[ \t]*:"""
    rb"""|(?:^|[ \t\[{,])!""",
    re.M,
)

# The last $ of a run, before the start of a name. Compose ignores the case as Unicode does, so the
# long s and the Kelvin sign are letters for it.
NAME = re.compile(rb"\$(?=[A-Za-z_{]|\xc5\xbf|\xe2\x84\xaa)")
CONTROL = b"DEFINED=1\nCONTROL=$DEFINED\n"
CONTROL_PROJECT = b"services:\n  control:\n    image: control\n"
JSON = ("--format", "json")

# The volume of the database in portfolio.env, in the one form that systemd and Compose read alike. The
# names are the ones of postgres-volume.sh.
VOLUME = b"PORTFOLIO_POSTGRES_VOLUME"
DATABASE = b"portfolio_postgres-data"
NAMED = re.compile(VOLUME + rb"=(" + DATABASE + rb"|portfolio-[a-z0-9-]{1,54})?")

# Where the server keeps the database, and the only mount that may reach that place.
PLACE = "/var/lib/postgresql"
MOUNT = {"type": "volume", "source": "postgres-data", "target": PLACE}
# What else Compose may write in it, each with the only value that changes nothing.
UNCHANGED = {"read_only": False, "volume": {}}

# Docker's distribution/reference grammar for a named image, with the release policy's exact digest.
HOST_PART = r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
DOMAIN = rf"{HOST_PART}(?:\.{HOST_PART})*"
REGISTRY = re.compile(rf"(?P<host>{DOMAIN}|\[[A-Fa-f0-9:]+\])(?::(?P<port>[0-9]+))?")
PATH_PART = r"[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*"
REPOSITORY = re.compile(rf"{PATH_PART}(?:/{PATH_PART})*")
TAG = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
TEST_IMAGE = "portfolio-web-test-content"

UNKNOWN_FORM = "the Compose file reads files in a way that is not known"

# Where Compose tells that it does not accept a line. The path is the one of a copy.
WRONG_LINE = re.compile(rb"failed to read (/proc/\d+/fd/\d+): line (\d+): ")
# What release-images.sh looks for in the words of Compose.
CATEGORIES = (b"variable is not set", b"required variable ", b"failed to read ")


class Refusal(Exception):
    """Its text is fixed, but for a name of FILES and the number of a line."""


def label(path):
    name = os.path.basename(path)
    return name if name in FILES else "a file of the configuration"


def is_canonical(path):
    """Whether a path is written in the only way that it may be here.

    The answer comes from the text alone, before anything is opened. Two right names may still be links to
    one file, and only Captures sees that.
    """
    return path.startswith("/") and not path.startswith("//") and os.path.normpath(path) == path


def is_plain(source):
    """Whether every line ends where this program sees it, and only whole-line comments leave ASCII.

    YAML also ends a line, and with it a comment, at a carriage return and at some characters of Unicode,
    and takes other encodings by their first bytes. None of these is printable for Python.
    """
    try:
        text = source.decode("utf-8")
    except UnicodeDecodeError:
        return False
    return text.replace("\n", "").isprintable() and COMMENT.sub(b"", source).isascii()


def is_channel():
    """Whether the descriptor 9 is an anonymous pipe to write to, and none of the ones of the caller."""
    try:
        own, *usual = (os.fstat(descriptor) for descriptor in (9, 3, 4, 5))
        writes = fcntl.fcntl(9, fcntl.F_GETFL) & os.O_ACCMODE == os.O_WRONLY
        is_pipe = os.readlink("/proc/self/fd/9").startswith("pipe:[")
    except OSError:
        return False
    others = [(other.st_dev, other.st_ino) for other in usual]
    return writes and is_pipe and (own.st_dev, own.st_ino) not in others


def volume_named(content):
    """The volume that portfolio.env names, or the usual one."""
    lines = [line for line in content.split(b"\n") if VOLUME in line and line[:1] not in (b"#", b";")]
    named = [NAMED.fullmatch(line) for line in lines]
    if len(named) > 1 or None in named:
        raise Refusal(
            f"{VOLUME.decode()} has to be in one line of portfolio.env, without quotes or spaces"
        )
    return named[0][1] or DATABASE if named else DATABASE


def state_of(own):
    return own.st_size, own.st_mtime_ns, own.st_ctime_ns


class Captures:
    """The files of one execution. Each one is read once, by whatever names it has.

    The open descriptor tells which file it is, before any byte is read. All of them stay open until the last
    capture, so that no other file gets the identity of one that was already read, and not after it.
    """

    def __init__(self, compose):
        self.compose = compose
        self.files = []
        self.seen = {}

    def __enter__(self):
        return self

    def __exit__(self, *_):
        for file in self.files:
            file.close()

    def take(self, path):
        """The bytes of a file, or None when there is nothing in its place."""
        try:
            file = open(os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK), "rb")
            self.files.append(file)
            before = os.fstat(file.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise Refusal(f"{label(path)} could not be read")
            identity = (before.st_dev, before.st_ino)
            if identity in self.seen:
                return self.again(path, before, *self.seen[identity])
            content = file.read()
            after = os.fstat(file.fileno())
        except OSError as error:
            if isinstance(error, FileNotFoundError) and not os.path.lexists(path):
                return None
            raise Refusal(f"{label(path)} could not be read") from None
        if state_of(before) != state_of(after) or len(content) != after.st_size:
            raise Refusal(f"{label(path)} changed while it was read")
        self.seen[identity] = (path, state_of(after), content)
        return content

    def again(self, path, now, first, state, content):
        """The same capture for another name of its file, which is not read again."""
        if first == self.compose:
            raise Refusal(UNKNOWN_FORM)
        if state_of(now) != state:
            raise Refusal(f"{label(path)} changed while it was read")
        return content


def freeze(content):
    """The path of a sealed copy, for the processes that start while this one lives."""
    copy = os.memfd_create("environment", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    rest = memoryview(content)
    while rest:
        rest = rest[os.write(copy, rest) :]
    fcntl.fcntl(copy, fcntl.F_ADD_SEALS, SEALS)
    if fcntl.fcntl(copy, fcntl.F_GET_SEALS) & SEALS != SEALS:
        raise OSError("not sealed")
    return f"/proc/{os.getpid()}/fd/{copy}"


def env_file(path):
    return f"    env_file:\n      - path: {path}\n        required: true".encode()


class Marks:
    """Copies in which a variable that nobody has stands wherever a name starts."""

    def __init__(self):
        self.name = f"FROZEN_{secrets.token_hex(16)}"
        self.why = secrets.token_hex(16)
        # The whole answer of Compose, and not only its sentence: the file comes first, and some failures
        # also have a line. An echo of the line has the name and the message, but not this.
        self.said = re.compile(
            rb"(?:failed to read (/proc/\d+/fd/\d+): )?(?:line \d+: )?"
            + rf"required variable {self.name}_(\d+)_(\d+) is missing a value: {self.why}\n".encode()
        )

    def put(self, content, number):
        def mark(found):
            line = content.count(b"\n", 0, found.start()) + 1
            return f"${{{self.name}_{number}_{line}:?{self.why}}}".encode()

        return NAME.sub(mark, content)

    def take(self, project):
        """The project without the markers that Compose kept in it."""
        return re.sub(rf"\{{{self.name}_\d+_\d+:\?{self.why}\}}".encode(), b"", project)

    def found(self, result, copies):
        """The file and the line that Compose refused by one of these names, or None.

        Anything else beside that one answer, even a blank line, is a warning that nobody knows. The copies
        are the marked ones, by their number, and Compose has to name the same one, if it names any.
        """
        said = self.said.fullmatch(result.stderr) if result.returncode != 0 else None
        if said is None:
            return None
        number = int(said[2])
        if said[1] is not None and said[1].decode() != copies.get(number):
            return None
        return number, int(said[3])


class Command:
    """The Compose command of the unit, with the files taken out of it."""

    def __init__(self, arguments):
        self.start, options = arguments[:4], arguments[4:]
        pairs = list(zip(options[::2], options[1::2]))
        if (
            len(options) % 2 != 0
            or self.start[1::2] not in (["--context", "compose"], ["--host", "compose"])
            or any(name not in OPTIONS for name, _ in pairs)
            or [name for name, _ in pairs].count("-f") != 1
        ):
            raise Refusal("the command is not the one of portfolio.service")
        self.file = next(value for name, value in pairs if name == "-f")
        self.env_files = [value for name, value in pairs if name == "--env-file"]
        if not all(is_canonical(path) for path in (self.file, *self.env_files)):
            raise Refusal("the command is not the one of portfolio.service")
        self.project = [word for pair in pairs if pair[0].startswith("--project") for word in pair]
        # Compose takes the folder of the file, which it no longer knows.
        if "--project-directory" not in self.project:
            self.project += ["--project-directory", os.path.dirname(os.path.abspath(self.file))]

    def config(self, env_files, project, form=()):
        """Every profile, so that the files of the services that do not start are read too."""
        files = [word for path in env_files for word in ("--env-file", path)]
        options = [*self.project, *files, "-f", "-", "--profile", "*"]
        return subprocess.run(
            [*self.start, *options, "config", *form], input=project, capture_output=True, check=False
        )


def prove(command, marks, empty, given_by_option):
    """Whether this Compose refuses the name in a file that is given to it in this way."""
    copy = freeze(marks.put(CONTROL, 0))
    if given_by_option:
        result = command.config([copy], CONTROL_PROJECT)
    else:
        result = command.config([empty], CONTROL_PROJECT + env_file(copy) + b"\n")
    if marks.found(result, {0: copy}) != (0, 2):
        raise Refusal(
            "Compose did not prove that it tells when it replaces a $, so no file with one is accepted"
        )


def tell(result):
    """Gives on only the kind of a failure or warning of Compose, and whether it failed."""
    known = [category for category in CATEGORIES if category in result.stderr]
    sys.stderr.buffer.write((known or [b"something else"])[0] + b"\n")
    return 1 if result.returncode != 0 else 0


def is_own(entry):
    """Whether a mount is the one of the database, with no key, type or value that is not known.

    The type counts, because Python takes 0 for False.
    """
    known = {**UNCHANGED, **MOUNT}
    return MOUNT.keys() <= entry.keys() <= known.keys() and all(
        type(value) is type(known[option]) and value == known[option]
        for option, value in entry.items()
    )


def volume_mounted(project, services):
    """The effective name of the volume of the database, or None when its server would not have only it.

    The project has to be the whole one, so an answer with these services less or any other more is refused.
    A target that Compose did not clean is not the one that it writes, and still counts as a mount at that
    place.
    """
    told = project["services"]
    if set(told) != set(services) or not all(type(own) is dict for own in told.values()):
        raise Refusal("the project does not have exactly the services of the versioned file")
    service = told["postgres"]
    mounts, memory = service["volumes"], service.get("tmpfs", [])
    if type(mounts) is not list or type(memory) is not list:
        return None
    if any(other in service for other in ("volumes_from", "configs", "secrets")):
        return None
    near = []
    for entry in [*mounts, *({"target": own.split(":")[0]} for own in memory)]:
        target = os.path.normpath("/" + entry["target"].lstrip("/"))
        if os.path.commonpath([target, PLACE]) in (target, PLACE):
            near.append(entry)
    volume = project["volumes"][MOUNT["source"]]
    name = volume["name"]
    if len(near) != 1 or not is_own(near[0]) or not isinstance(name, str):
        return None
    if volume.get("external") is not True:
        raise Refusal("the database volume is not declared external")
    return name


def valid_registry(address):
    parsed = REGISTRY.fullmatch(address)
    if not parsed:
        return False
    host, port = parsed.group("host", "port")
    if host.startswith("["):
        try:
            ipaddress.IPv6Address(host[1:-1])
        except ValueError:
            return False
    if port is None:
        return True
    significant = port.lstrip("0")
    return 0 < len(significant) <= 5 and int(significant) <= 65535


def is_pinned_reference(reference):
    if not isinstance(reference, str):
        return False
    name, _, digest = reference.partition("@")
    if not DIGEST.fullmatch(digest):
        return False

    # A plain first component is a Docker Hub namespace. Docker also treats an uppercase
    # first component as a registry; uppercase is not allowed in the repository path.
    first, slash, path = name.partition("/")
    address = ""
    if slash and (first == "localhost" or "." in first or ":" in first or first != first.lower()):
        address = first
        if not valid_registry(address):
            return False
    else:
        path = name
    repository, colon, tag = path.partition(":")
    length = len(repository)
    if address in ("", "docker.io", "index.docker.io") and "/" not in repository:
        length += len("library/")
    return length <= 255 and bool(REPOSITORY.fullmatch(repository)) and (
        not colon or bool(TAG.fullmatch(tag))
    )


def image_lines(project, services, mode):
    """Return decoded image scalars, without letting a value create another line of the reply."""
    lines = []
    for service in services:
        reference = project["services"][service].get("image")
        if mode == "prepare":
            if not is_pinned_reference(reference):
                raise Refusal(f"the image of {service} must have a valid name and an exact sha256 digest")
            repository = reference.split("@", 1)[0]
            if any(part.split(":", 1)[0] == TEST_IMAGE for part in repository.split("/")):
                raise Refusal(f"the image of {service} is the image with test content")
        if isinstance(reference, str) and not any(char in reference for char in "\r\n\0"):
            lines.append(f"{service} {reference}")
    return lines


def unique_object(pairs):
    parsed = dict(pairs)
    if len(parsed) != len(pairs):
        raise ValueError("duplicate key")
    return parsed


def mount(arguments):
    """Use the same structured reading for the effective mount and the service-to-image bindings."""
    mode = arguments[0]
    end_requested = arguments.index("--", 1)
    end = arguments.index("--", end_requested + 1)
    requested = arguments[1:end_requested]
    services, command = arguments[end_requested + 1 : end], arguments[end + 1 :]
    result = subprocess.run(
        [*command, "--profile", "*", "config", "--format", "json"],
        input=sys.stdin.buffer.read(),
        capture_output=True,
        check=False,
    )
    if result.returncode != 0 or result.stderr:
        return tell(result)
    try:
        project = json.loads(result.stdout, object_pairs_hook=unique_object)
        name = volume_mounted(project, services)
    except (AttributeError, LookupError, TypeError, ValueError):  # Not the form of a project.
        name = None
    if not name:
        raise Refusal("the database of the project does not mount its own volume, whole and alone")
    if mode == "prepare":
        if not NAMED.fullmatch(VOLUME + b"=" + name.encode()):
            raise Refusal("the effective database volume name is invalid: use a Portfolio database volume")
    elif any(char in name for char in "\r\n\0"):
        raise Refusal("the volume that the database mounts is not the one that the project declares")
    selected = services if mode == "project" else dict.fromkeys([*requested, "postgres"])
    lines = [name, *image_lines(project, selected, mode)]
    sys.stdout.buffer.write(("\n".join(lines) + "\n").encode())
    return 0


def read(arguments):
    asks_volume = arguments[:1] == ["volume"]
    command = Command(arguments[asks_volume:])
    with Captures(command.file) as captures:
        source = captures.take(command.file)
        if source is None:
            raise Refusal(f"{label(command.file)} could not be read")
        text = COMMENT.sub(b"", source)
        of_services = [os.fsdecode(path) for path in ENV_FILE.findall(text)]
        paths = list(dict.fromkeys([*command.env_files, *of_services]))
        if (
            not is_plain(source)
            or OTHER_FILE.search(ONLY_FILE.sub(b"", text))
            or not all(is_canonical(path) for path in of_services)
            or command.file in paths
        ):
            raise Refusal(UNKNOWN_FORM)
        contents = {path: captures.take(path) for path in paths}

    for path in command.env_files:
        if contents[path] is None:
            raise Refusal(f"{label(path)} could not be read")
    first = b""
    if asks_volume:
        own = [path for path in command.env_files if label(path) == "portfolio.env"]
        if len(own) != 1:
            raise Refusal("the command is not the one of the restoration")
        first = volume_named(contents[own[0]]) + b"\n"
    # An empty copy gives the same as an absent file. Without --env-file, Compose would look for a .env.
    empty = freeze(b"")

    def config(copies, form=()):
        project = ENV_FILE.sub(lambda found: env_file(copies[os.fsdecode(found[1])]), source)
        return command.config([copies[path] for path in command.env_files] or [empty], project, form)

    copies = {path: freeze(contents[path]) if contents[path] else empty for path in paths}
    real = config(copies)
    if real.returncode != 0 or real.stderr:
        wrong = WRONG_LINE.search(real.stderr) if real.returncode != 0 else None
        places = {copy.encode(): label(path) for path, copy in copies.items() if copy != empty}
        if wrong and wrong[1] in places:
            raise Refusal(
                "the Compose file did not render: a line of an environment file is not valid: "
                f"{places[wrong[1]]}, line {int(wrong[2])}"
            )
        return tell(real)
    if re.search(rb"^    env_file:", real.stdout, re.M):
        raise Refusal("the project still names an environment file")

    marks = Marks()
    marked = {path: marks.put(contents[path] or b"", number) for number, path in enumerate(paths, 1)}
    changed = [path for path in paths if marked[path] != (contents[path] or b"")]
    for given_by_option, own in ((True, command.env_files), (False, of_services)):
        if any(path in changed for path in own):
            prove(command, marks, empty, given_by_option)
    if changed:
        given = {path: freeze(marked[path]) for path in changed}
        result = config({**copies, **given}, JSON)
        found = marks.found(result, {paths.index(path) + 1: copy for path, copy in given.items()})
        if found and 0 < found[0] <= len(paths):
            raise Refusal(
                f"{label(paths[found[0] - 1])}, line {found[1]}: "
                "Compose would replace the $ there, so use single quotes"
            )
        # Ending well is not enough: only the same whole project shows that every file was read. The other
        # side is the text that goes on, and not the files again, so it is proved too.
        unconfirmed = Refusal("Compose did not confirm that it keeps every $ of the environment files")
        if result.returncode != 0 or result.stderr:
            raise unconfirmed
        same = command.config([empty], real.stdout, JSON)
        if same.returncode != 0 or same.stderr or not same.stdout.strip():
            raise unconfirmed
        if marks.take(result.stdout) != same.stdout:
            raise unconfirmed

    sys.stdout.buffer.write(first)
    sys.stdout.buffer.write(real.stdout)
    sys.stdout.buffer.flush()
    return 0


def main():
    if sys.argv[1:] == ["channel"]:
        return 0 if is_channel() else 3
    try:
        return mount(sys.argv[2:]) if sys.argv[1:2] == ["mount"] else read(sys.argv[1:])
    except Refusal as refusal:
        said = str(refusal)
    except Exception:  # Its text may name a path.
        said = "the configuration could not be kept in memory, or Docker did not start"
    print(f"frozen-config: {said}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

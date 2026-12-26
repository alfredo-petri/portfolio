#!/usr/bin/env python3
"""Host alert evaluator (Spec 004, 10.2, DP-04/D-036 and T18).

It covers what SigNoz cannot see and reports SigNoz itself, so it depends on neither SigNoz nor
Docker to deliver an e-mail. Only the Python standard library is used, as in the Nginx sanitizer.

  observe   (root)          writes the container, unit and disk states to a memory filesystem
  run JOB   (root)          runs a one-shot job and records its outcome as evidence
  evaluate  (unprivileged)  reads the evidence and the host, and e-mails state changes
"""

import argparse
import datetime as dt
import ipaddress
import json
import os
import re
import smtplib
import socket
import ssl
import stat
import subprocess
import sys
import time
from email.message import EmailMessage
from email.utils import format_datetime, make_msgid
from pathlib import Path
from urllib.parse import urlsplit

MINUTE = 60
HOUR = 60 * MINUTE
DAY = 24 * HOUR

CATALOG = {
    rule["code"]: rule
    for rule in json.loads(Path(__file__).with_name("catalog.json").read_text("utf8"))
}

# Services that must run, by Compose name. Slot pairs need one healthy container; a retired slot is
# not a failure.
SLOTS = {"api": ("api-a", "api-b"), "web": ("web-a", "web-b"), "rum": ("rum-a", "rum-b")}
SERVICES = (
    "postgres",
    "worker",
    "signoz-alert-rules",
    "signoz-clickhouse",
    "signoz-keeper",
    "signoz-metadata-db",
    "signoz-otel-collector",
    "signoz-ui",
    "signoz-ui-forwarder",
)
ONE_SHOTS = ("signoz-retention", "signoz-schema-migrator")

REQUIRED_UNITS = ("portfolio-firewall.service", "portfolio.service", "portfolio-telemetry.service")
RENEWAL_UNITS = ("certbot.service", "snap.certbot.renew.service")

# How long a condition must hold before the first e-mail. The timer fires every minute, so 55 s
# means two consecutive runs.
HOLD = {
    "availability": 55,
    "stack-degraded": 5 * MINUTE,
    "memory-usage": 5 * MINUTE,
}
RESOLVE_AFTER = 5 * MINUTE
REMIND_AFTER = DAY
# A problem that appears, comes back or turns critical while its alert is open gets its own e-mail,
# with this pause between them. It comes back after being absent for RESOLVE_AFTER, like an alert. An
# alert that passes from warning to critical does not wait.
NEW_DETAIL_PAUSE = 15 * MINUTE
# E-mails about one code in a UTC day. The ones above it wait for the next day, except the first about
# a problem and one that tells of a critical state after a milder e-mail.
DAILY_LIMIT = 10

CPU_WINDOW = 5 * MINUTE
RESTART_WINDOW = 10 * MINUTE
OBSERVATION_MAX_AGE = 3 * MINUTE
CERTIFICATE_MIN_DAYS = 14

# A run that never recorded its end was killed; the longest job has a one hour limit.
JOB_MAX_RUNTIME = 75 * MINUTE

BACKUP_DAY = re.compile(
    r"^external backup [a-z]+: \S+ \(daily/(\d{4}-\d{2}-\d{2})/backup-manifest\.json\)"
)
JOB_CODE = re.compile(r"^(?:remote-verification|remote-backup): ([a-z-]+)\b")
INVALID_SET_CODES = {
    "backup-set-invalid",
    "remote-backup-existing-invalid",
    "remote-backup-copy-invalid",
}
COVERAGE_CODES = {"erasure-batch-invalid", "erasure-batch-missing", "erasure-coverage-delayed"}

EMAIL = re.compile(r"[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+")


class ConfigError(Exception):
    pass


# --- evidence ------------------------------------------------------------------------------------

# Every file that this program or the heartbeat trusts. evidence.mjs applies the same rules, and one
# table of cases in the tests runs against both. A missing file gives None; one that exists and is not
# exactly what its writer leaves there is damaged, and then it proves nothing.

CLOCK_TOLERANCE = MINUTE
MAX_BYTES = 1024 * 1024
# No evidence is older than the project: 2026-01-01.
EPOCH = 1_767_225_600
# How long after its end each job may count for. A backup may end at midnight UTC and counts until
# 36 hours after the schedule of 03:00 of that day.
MAX_VALIDITY = {"backup": 39 * HOUR, "backup-verify": 30 * HOUR, "erasure-export": HOUR}
MAX_ORIGIN_RETENTION = 366 * DAY


class Damaged(ValueError):
    pass


def require(condition):
    if not condition:
        raise Damaged("damaged evidence")


def open_file(path):
    """Neither follows a link nor waits for the other end of a pipe."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise Damaged("unreadable evidence") from error
    if not stat.S_ISREG(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        raise Damaged("not a file")
    return descriptor


def read_object(path):
    if (descriptor := open_file(path)) is None:
        return None
    try:
        with os.fdopen(descriptor, "rb") as file:
            content = file.read(MAX_BYTES + 1)
        require(len(content) <= MAX_BYTES)
        value = json.loads(content.decode("utf8"), parse_constant=lambda _name: require(False))
    except (OSError, RecursionError, ValueError) as error:
        raise Damaged("not a JSON object") from error
    require(isinstance(value, dict))
    return value


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and abs(value) < 1e15


def is_count(value):
    return is_number(value) and value >= 0 and value == int(value)


def is_instant(value, latest):
    return is_number(value) and EPOCH <= value <= latest


def is_text(value):
    return isinstance(value, str) and value != ""


def has_keys(value, keys):
    return isinstance(value, dict) and value.keys() == set(keys)


def read_job(path, job, now):
    if (record := read_object(path)) is None:
        return None
    latest = now + CLOCK_TOLERANCE
    # The first attempt writes only its start.
    if record.keys() == {"started_at"}:
        require(is_instant(record["started_at"], latest))
        return record
    keys = {"started_at", "finished_at", "succeeded", "codes"}
    require(record.keys() in (keys, keys | {"valid_until"}))
    require(is_instant(record["started_at"], latest) and is_instant(record["finished_at"], latest))
    require(isinstance(record["succeeded"], bool) and isinstance(record["codes"], list))
    require(
        all(isinstance(code, str) and re.fullmatch("[a-z-]+", code) for code in record["codes"])
    )
    require("valid_until" in record or not record["succeeded"])
    if "valid_until" in record:
        require(is_instant(record["valid_until"], record["finished_at"] + MAX_VALIDITY[job]))
    return record


def valid_container(value):
    return (
        has_keys(value, ("id", "service", "status", "exit_code", "restarts", "health"))
        and all(is_text(value[name]) for name in ("id", "service", "status"))
        and is_number(value["exit_code"])
        and value["exit_code"] == int(value["exit_code"])
        and is_count(value["restarts"])
        and (value["health"] is None or is_text(value["health"]))
    )


def valid_unit(value):
    return has_keys(value, ("load", "active", "result")) and all(
        item is None or isinstance(item, str) for item in value.values()
    )


def valid_disk(value):
    return (
        has_keys(value, ("target", "percent"))
        and is_text(value["target"])
        and is_count(value["percent"])
        and value["percent"] <= 100
    )


def valid_origin(value, now):
    # An origin whose state could not be trusted has no deadline.
    return (
        has_keys(value, ("due_at", "discarded"))
        and isinstance(value["discarded"], bool)
        and (
            value["due_at"] is None
            or is_instant(value["due_at"], now + MAX_ORIGIN_RETENTION + CLOCK_TOLERANCE)
        )
    )


def read_host(path, now):
    """The observation; a probe that could not run leaves None, which is not damage."""
    if (host := read_object(path)) is None:
        return None
    require(has_keys(host, ("observed_at", "containers", "units", "disks", "origins")))
    require(is_instant(host["observed_at"], now + CLOCK_TOLERANCE))
    for name, valid in {
        "containers": valid_container,
        "disks": valid_disk,
        "origins": lambda origin: valid_origin(origin, now),
    }.items():
        items = host[name]
        require(items is None or (isinstance(items, list) and all(valid(item) for item in items)))
    units = host["units"]
    require(units is None or isinstance(units, dict) and all(map(valid_unit, units.values())))
    return host


def check_marker(path, now):
    """An empty file whose time is the evidence."""
    if (descriptor := open_file(path)) is None:
        return
    try:
        status = os.fstat(descriptor)
    finally:
        os.close(descriptor)
    require(status.st_size == 0 and is_instant(status.st_mtime, now + CLOCK_TOLERANCE))


def read_origin(path, now):
    """State of @portfolio/operations, which may gain fields; only these matter here."""
    state = read_object(path)
    # The directory of an origin without its state hides a deadline.
    require(state is not None and state.get("version") == 1 and "discardedAt" in state)

    def instant(name):
        require(is_text(state.get(name)) and state[name].endswith("Z"))
        return dt.datetime.fromisoformat(state[name]).timestamp()

    latest = now + CLOCK_TOLERANCE
    switched, due = instant("switchedAt"), instant("discardAfter")
    require(is_instant(switched, latest) and switched <= due <= switched + MAX_ORIGIN_RETENTION)
    discarded = state["discardedAt"] is not None
    require(not discarded or switched <= instant("discardedAt") <= latest)
    return {"due_at": due, "discarded": discarded}


def write_json(path, value, mode=0o644):
    temporary = path.with_name(f".{path.name}.tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, mode)
    with os.fdopen(descriptor, "w", encoding="utf8") as file:
        os.fchmod(descriptor, mode)
        json.dump(value, file)
        file.flush()
        os.fsync(descriptor)
    os.replace(temporary, path)


def capture(command, timeout, check=True):
    result = subprocess.run(
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=timeout,
        check=check,
        text=True,
    )
    return result.stdout


# --- observe -------------------------------------------------------------------------------------

# The full inspection carries the environment, with its secrets, so only these fields are read. A
# container without a healthcheck has no State.Health, and naming it in the template would fail.
CONTAINER_FORMAT = (
    '{"id":{{json .Id}},"restarts":{{json .RestartCount}},"state":{{json .State}},'
    '"service":{{json (index .Config.Labels "com.docker.compose.service")}}}'
)


def container_state(line):
    container = json.loads(line)
    state = container.pop("state")
    health = (state.get("Health") or {}).get("Status")
    # Docker reports "none" for a healthcheck disabled in the image.
    return container | {
        "status": state["Status"],
        "exit_code": state["ExitCode"],
        "health": None if health == "none" else health,
    }


def observe_containers(context, project):
    docker = ["docker", "--context", context]
    listed = capture(
        [
            *docker,
            "ps",
            "--all",
            "--quiet",
            "--no-trunc",
            "--filter",
            f"label=com.docker.compose.project={project}",
            "--filter",
            "label=com.docker.compose.oneoff=False",
        ],
        20,
    ).split()
    if not listed:
        return []
    # splitlines() would also break at characters such as U+0085, which the output of a healthcheck
    # may contain and JSON does not escape.
    lines = capture([*docker, "inspect", "--format", CONTAINER_FORMAT, *listed], 20).split("\n")
    return [container_state(line) for line in lines if line]


def observe_units():
    units = {}
    output = capture(
        [
            "systemctl",
            "show",
            "--property=Id,LoadState,ActiveState,Result",
            *REQUIRED_UNITS,
            *RENEWAL_UNITS,
        ],
        10,
    )
    for block in output.split("\n\n"):
        fields = dict(line.split("=", 1) for line in block.split("\n") if "=" in line)
        if "Id" in fields:
            units[fields["Id"]] = {
                "load": fields.get("LoadState"),
                "active": fields.get("ActiveState"),
                "result": fields.get("Result"),
            }
    return units


def observe_disks():
    # Images and pseudo filesystems are always full or always empty.
    excluded = ("tmpfs", "devtmpfs", "overlay", "squashfs", "iso9660", "efivarfs", "fuse.snapfuse")
    options = [f"--exclude-type={name}" for name in excluded]
    # df also fails when a single mount, such as a user's FUSE one, is not accessible.
    output = capture(["df", "--local", "--output=pcent,target", *options], 10, check=False)
    rows = [line.split(None, 1) for line in output.split("\n")[1:] if line]
    return [{"target": row[1], "percent": int(row[0].rstrip("%"))} for row in rows if row[0] != "-"]


def observe_origins(directory):
    origins = []
    for entry in sorted(directory.iterdir()) if directory.exists() else ():
        if not (entry.is_dir() or entry.is_symlink()):
            continue
        try:
            origins.append(read_origin(entry / "origin.json", time.time()))
        except (OverflowError, ValueError):
            origins.append({"due_at": None, "discarded": False})
    return origins


def docker_context(path):
    """The only value that the observation needs from the host file, which also holds secrets."""
    context = "default"
    for line in path.read_text("utf8").split("\n") if path.exists() else ():
        if match := re.fullmatch(r"PORTFOLIO_DOCKER_CONTEXT=([\"']?)([\w.-]+)\1\s*", line):
            context = match[2]
    return context


def observe(arguments):
    observation = {"observed_at": time.time()}
    for name, probe in {
        "containers": lambda: observe_containers(
            docker_context(arguments.environment), arguments.project
        ),
        "units": observe_units,
        "disks": observe_disks,
        "origins": lambda: observe_origins(arguments.origins),
    }.items():
        try:
            observation[name] = probe()
        except (LookupError, OSError, TypeError, ValueError, subprocess.SubprocessError):
            observation[name] = None
            print(f"observe: {name} are not observable", file=sys.stderr)
    write_json(arguments.observation / "host.json", observation)
    return 0


# --- run -----------------------------------------------------------------------------------------


def utc_day(instant):
    return dt.datetime.fromtimestamp(instant, dt.timezone.utc).date().isoformat()


def valid_until(job, started_at, finished_at, backup_day):
    """Instant after which this success no longer counts, or None when it proves nothing."""
    if job != "backup":
        return finished_at + {"backup-verify": 30 * HOUR, "erasure-export": HOUR}[job]
    # The CLI verifies the set of the UTC day in which it runs, and a run may cross midnight.
    if backup_day not in (utc_day(started_at), utc_day(finished_at)):
        return None
    # The daily schedule is 03:00 UTC.
    return dt.datetime.fromisoformat(f"{backup_day}T03:00:00+00:00").timestamp() + 36 * HOUR


def record(path, evidence):
    # The job matters more than its evidence, whose absence already raises an alert.
    try:
        write_json(path, evidence)
    except OSError:
        print("run: the evidence could not be written", file=sys.stderr)


def run_job(arguments):
    path = arguments.evidence / f"{arguments.job}.json"
    try:
        evidence = read_job(path, arguments.job, time.time()) or {}
    except Damaged:
        evidence = {}
    started_at = evidence["started_at"] = time.time()
    record(path, evidence)
    codes = set()
    backup_day = None
    process = subprocess.Popen(
        arguments.command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT
    )
    for raw in process.stdout:
        sys.stdout.buffer.write(raw)
        sys.stdout.buffer.flush()
        line = raw.decode("utf8", "replace")
        if match := JOB_CODE.match(line):
            codes.add(match[1])
        if match := BACKUP_DAY.match(line):
            backup_day = match[1]
    exit_code = process.wait()
    finished_at = time.time()
    validity = valid_until(arguments.job, started_at, finished_at, backup_day)
    succeeded = exit_code == 0 and validity is not None
    evidence.update(finished_at=finished_at, succeeded=succeeded, codes=sorted(codes))
    if succeeded:
        evidence["valid_until"] = validity
    record(path, evidence)
    return exit_code if exit_code >= 0 else 128 - exit_code


# --- evaluate ------------------------------------------------------------------------------------


EVALUATOR = "evaluator"


class Findings:
    """Problems per code. What a check could not observe keeps its previous state."""

    def __init__(self):
        self.problems = {code: {} for code, rule in CATALOG.items() if rule["evaluator"] == "host"}
        self.critical = {code: set() for code in self.problems}
        # Check that is running, the one that found each problem and the ones without an answer about
        # each code. The evaluator itself knows that a check failed.
        self.check = EVALUATOR
        self.checks = {code: {} for code in self.problems}
        self.unanswered = {code: set() for code in self.problems}
        # Problems that no later run would clear by itself, so they do not wait for HOLD.
        self.certain = set()

    def add(self, code, detail, critical=False, subject=None):
        """`subject` identifies a problem whose text varies, such as a percentage."""
        self.problems[code][subject or detail] = detail
        self.checks[code][subject or detail] = self.check
        if critical:
            self.critical[code].add(subject or detail)

    def add_unanswered(self, *codes):
        for code in codes:
            self.unanswered[code].add(self.check)

    def followed(self, code):
        """What an e-mail tells about an alert, with the check that found it: each problem and, apart,
        each one that is critical."""
        checks = self.checks[code]
        return checks | {f"{name} (critical)": checks[name] for name in self.critical[code]}

    def add_damaged(self, name):
        detail = f"the {name} is damaged"
        self.add("stack-degraded", detail)
        self.certain.add(detail)


def check_containers(findings, state, containers, now):
    by_service = {container["service"]: container for container in containers}

    def problem(container):
        if container["status"] != "running":
            return container["status"]
        return container["health"] if container["health"] in ("unhealthy", "starting") else None

    def healthy(name):
        return name in by_service and problem(by_service[name]) is None

    for service in SERVICES:
        if service not in by_service:
            findings.add("stack-degraded", f"container {service} is missing", subject=service)
        elif reason := problem(by_service[service]):
            findings.add("stack-degraded", f"container {service} is {reason}", subject=service)
    for service in ONE_SHOTS:
        container = by_service.get(service)
        if container is None:
            findings.add("stack-degraded", f"one-shot {service} did not run", subject=service)
        elif container["status"] != "exited" or container["exit_code"] != 0:
            findings.add("stack-degraded", f"one-shot {service} did not succeed", subject=service)
    if not healthy("postgres"):
        findings.add("availability", "PostgreSQL does not answer SELECT 1")
    for label, slots in SLOTS.items():
        if not any(healthy(slot) for slot in slots):
            findings.add("availability", f"no {label} slot is ready")
        for slot in slots:
            reason = problem(by_service[slot]) if slot in by_service else None
            if reason in ("unhealthy", "restarting"):
                findings.add("stack-degraded", f"container {slot} is {reason}", subject=slot)

    known = state.get("restarts", {})
    counts = {}
    for container in containers:
        previous = known.get(container["id"], {"count": 0, "at": None})
        increased = container["restarts"] > previous["count"]
        at = now if increased else previous["at"]
        counts[container["id"]] = {"count": container["restarts"], "at": at}
        if at is not None and now - at < RESTART_WINDOW:
            findings.add("container-restart", f"container {container['service']} restarted")
    state["restarts"] = counts


def check_units(findings, units):
    for name in REQUIRED_UNITS:
        if units.get(name, {}).get("active") != "active":
            findings.add("stack-degraded", f"unit {name} is not active")
    for name in RENEWAL_UNITS:
        if units.get(name, {}).get("active") == "failed":
            findings.add("certificate-expiry", f"unit {name} failed")


def read_observation(directory, now):
    observation = read_host(directory / "host.json", now)
    if observation is None or now - observation["observed_at"] > OBSERVATION_MAX_AGE:
        return {}
    return observation


def check_disks(findings, disks):
    if not disks:
        raise ValueError("no filesystem")
    for disk in disks:
        if disk["percent"] >= 70:
            detail = f"{disk['target']} at {disk['percent']}%"
            critical = disk["percent"] >= 85
            findings.add("disk-usage", detail, critical=critical, subject=disk["target"])


def check_origins(findings, origins, now):
    for origin in origins:
        if origin["due_at"] is None:
            findings.add_damaged("state of an isolated origin")
            findings.add_unanswered("erasure-origin-expiry")
        elif not origin["discarded"] and origin["due_at"] <= now:
            findings.add("erasure-origin-expiry", "an isolated origin is due for discard")


JOBS = {
    # Job: the code of its failure and the time a fresh host gets before its first success.
    "backup": ("backup-failed", 39 * HOUR),
    "backup-verify": ("backup-failed", 39 * HOUR),
    "erasure-export": ("erasure-coverage-delay", HOUR),
}


def check_job(findings, state, evidence, job, now):
    first_seen = state.setdefault("first_seen", now)
    code, grace = JOBS[job]
    record = read_job(evidence / f"{job}.json", job, now) or {}
    codes = set(record.get("codes", []))
    if codes & INVALID_SET_CODES:
        findings.add("backup-set-invalid", f"{job} found an invalid backup set")
    if codes & COVERAGE_CODES:
        findings.add("erasure-coverage-delay", f"{job} found missing or delayed batches")
    started, finished = record.get("started_at"), record.get("finished_at")
    explained = codes and codes <= INVALID_SET_CODES | COVERAGE_CODES
    if record.get("succeeded") is False and not (job == "backup-verify" and explained):
        findings.add(code, f"the last {job} attempt failed", subject=job)
    elif started and started > (finished or 0) and now - started > JOB_MAX_RUNTIME:
        findings.add(code, f"the last {job} attempt never finished", subject=job)
    elif now > record.get("valid_until", first_seen + grace) and not explained:
        findings.add(code, f"no recent successful {job}", subject=job)


def check_cpu(findings, state, proc, now):
    fields = [int(value) for value in (proc / "stat").read_text().splitlines()[0].split()[1:9]]
    total = sum(fields)
    busy = total - fields[3] - fields[4]
    samples = [
        sample
        for sample in state.get("cpu", [])
        if 0 < now - sample["at"] <= 2 * CPU_WINDOW and sample["total"] < total
    ]
    baseline = [sample for sample in samples if now - sample["at"] >= CPU_WINDOW - 5]
    if baseline:
        since = baseline[-1]
        used = 100 * (busy - since["busy"]) / (total - since["total"])
        if used > 85:
            findings.add("cpu-usage", f"CPU at {used:.0f}%", subject="CPU")
    state["cpu"] = [*samples, {"at": now, "total": total, "busy": busy}]


def check_memory(findings, proc):
    fields = dict(
        line.split(":", 1) for line in (proc / "meminfo").read_text().splitlines() if ":" in line
    )
    total, available = (int(fields[key].split()[0]) for key in ("MemTotal", "MemAvailable"))
    used = 100 * (total - available) / total
    if used > 85:
        findings.add("memory-usage", f"RAM at {used:.0f}%", subject="RAM")


def check_origin(findings, origin, address, now):
    host = urlsplit(origin).hostname
    context = ssl.create_default_context()
    try:
        # GET /v1/ is answered by the API with a 4xx and has no effect.
        for path, limit in (("/", 400), ("/v1/", 500)):
            with (
                socket.create_connection(address, timeout=10) as raw,
                context.wrap_socket(raw, server_hostname=host) as connection,
            ):
                expires_at = ssl.cert_time_to_seconds(connection.getpeercert()["notAfter"])
                connection.sendall(
                    f"GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n".encode()
                )
                status_line = connection.makefile("rb").readline(256)
                match = re.match(rb"HTTP/1\.[01] (\d{3})\b", status_line)
                if match is None or int(match[1]) >= limit:
                    findings.add("availability", f"public route {path} failed")
        days = (expires_at - now) / DAY
        if days <= CERTIFICATE_MIN_DAYS:
            detail = f"certificate expires in {max(days, 0):.0f} days"
            findings.add("certificate-expiry", detail, subject="certificate")
    except ssl.SSLCertVerificationError:
        findings.add("certificate-expiry", "certificate is not trusted", critical=True)
        findings.add("availability", "public origin certificate is not trusted")
    except OSError:
        findings.add("availability", "public origin does not answer")
        findings.add_unanswered("certificate-expiry")


def update_details(alert, followed, unanswered, now):
    """Updates what is followed in an alert and returns what was not in any e-mail yet."""
    details = alert.setdefault("details", {})
    for subject in [*details]:
        seen = details[subject]
        # Without an answer of the check that found it, an absence is not a recovery.
        if subject in followed or seen["check"] in unanswered:
            seen["seen_at"] = now
        elif not seen["sent"] or now - seen["seen_at"] >= RESOLVE_AFTER:
            del details[subject]
    for subject, check in followed.items():
        details.setdefault(subject, {"check": check, "since": now, "seen_at": now, "sent": False})
    return {subject for subject in followed if not details[subject]["sent"]}


def transitions(findings, alerts, now):
    """Updates the conditions and returns the notifications due, without marking them as sent."""
    due = []
    for code, problems in findings.problems.items():
        alert = alerts.setdefault(code, {})
        unanswered = findings.unanswered[code]
        hold = HOLD.get(code, 0)
        if problems:
            critical = bool(findings.critical[code]) or CATALOG[code]["severity"] == "critical"
            severity = "critical" if critical else "warning"
            if now - alert.pop("ok_since", now) >= RESOLVE_AFTER:
                # It had ended, but the e-mail that tells it could not be sent.
                alert.pop("details", None)
            held = now - alert.setdefault("bad_since", now)
            followed = findings.followed(code)
            fresh = {
                subject
                for subject in update_details(alert, followed, unanswered, now)
                if now - alert["details"][subject]["since"] >= hold or subject in findings.certain
            }
            notified_at = alert.get("notified_at")
            if notified_at is None:
                notify = held >= hold or not findings.certain.isdisjoint(problems)
            else:
                notify = (
                    now - notified_at >= REMIND_AFTER
                    or (critical and alert["severity"] != "critical")
                    or (fresh and now - notified_at >= NEW_DETAIL_PAUSE)
                )
            if notify:
                due.append(
                    {
                        "code": code,
                        "state": "firing",
                        "severity": severity,
                        "details": problems,
                        "followed": followed,
                        "fresh": fresh,
                    }
                )
        elif unanswered:
            # The checks that answered saw the end of their problems.
            update_details(alert, {}, unanswered, now)
            if not alert["details"] and "notified_at" not in alert:
                alert.pop("bad_since", None)
        else:
            alert.pop("bad_since", None)
            if "notified_at" not in alert:
                alert.pop("details", None)
                continue
            if now - alert.setdefault("ok_since", now) >= RESOLVE_AFTER:
                due.append(
                    {"code": code, "state": "resolved", "severity": alert["severity"], "details": {}}
                )
    return due


def within_limit(due, mails, now):
    """The notifications that the daily limit of each code lets out. The others stay due.

    Whatever the limit holds back, the last e-mail of a code never says less than critical while the
    state is critical, and each problem of the day was in at least one.
    """
    day = utc_day(now)
    released = []
    for notification in due:
        code = notification["code"]
        sent = mails.get(code)
        if sent is None or sent["day"] != day:
            sent = mails[code] = {"day": day, "count": 0, "last": "resolved", "told": []}
        firing = notification["state"] == "firing"
        if (
            sent["count"] < DAILY_LIMIT
            or (firing and notification["severity"] == "critical" and sent["last"] != "critical")
            or (firing and not notification["fresh"] <= set(sent["told"]))
        ):
            released.append(notification | {"last": sent["count"] + 1 >= DAILY_LIMIT})
    return released


def mark_sent(state, due, now):
    alerts, mails = state["alerts"], state["mails"]
    for notification in due:
        code = notification["code"]
        sent = mails[code]
        sent["count"] += 1
        if notification["state"] == "resolved":
            sent["last"] = "resolved"
            alerts[code] = {}
            continue
        sent["last"] = notification["severity"]
        sent["told"] = sorted({*sent["told"], *notification["followed"]})
        alerts[code].update(notified_at=now, severity=notification["severity"])
        for subject in notification["followed"]:
            alerts[code]["details"][subject]["sent"] = True


# --- state ---------------------------------------------------------------------------------------


def valid_detail(detail, latest):
    return (
        isinstance(detail, dict)
        and is_text(detail.get("check"))
        and is_instant(detail.get("seen_at"), latest)
        and is_instant(detail.get("since"), latest)
        and isinstance(detail.get("sent"), bool)
    )


def valid_alert(alert, latest):
    return (
        isinstance(alert, dict)
        and all(
            is_instant(alert[name], latest)
            for name in ("bad_since", "ok_since", "notified_at")
            if name in alert
        )
        and ("notified_at" not in alert or alert.get("severity") in ("warning", "critical"))
        and isinstance(alert.get("details", {}), dict)
        and all(valid_detail(detail, latest) for detail in alert.get("details", {}).values())
    )


def valid_mails(sent, _latest):
    return (
        isinstance(sent, dict)
        and is_text(sent.get("day"))
        and is_count(sent.get("count"))
        and sent.get("last") in ("resolved", "warning", "critical")
        and isinstance(sent.get("told"), list)
        and all(map(is_text, sent["told"]))
    )


def valid_restart(restart, latest):
    return (
        isinstance(restart, dict)
        and is_count(restart.get("count"))
        and (restart.get("at") is None or is_instant(restart["at"], latest))
    )


def valid_sample(sample):
    return isinstance(sample, dict) and all(
        is_number(sample.get(name)) for name in ("at", "total", "busy")
    )


def usable_state(raw, now):
    """Keeps what has the expected shape: a damaged entry must not cost the others.

    A time in the future, left by a clock that went back, would silence an alert until it comes.
    """
    latest = now + CLOCK_TOLERANCE

    def entries(name, valid):
        value = raw.get(name, {})
        items = value.items() if isinstance(value, dict) else ()
        return {key: entry for key, entry in items if valid(entry, latest)}

    cpu = raw.get("cpu", [])
    state = {
        "alerts": entries("alerts", valid_alert),
        "mails": entries("mails", valid_mails),
        "restarts": entries("restarts", valid_restart),
        "cpu": [sample for sample in cpu if valid_sample(sample)] if isinstance(cpu, list) else [],
    }
    if is_instant(raw.get("first_seen"), latest):
        state["first_seen"] = raw["first_seen"]
    return state


class StateFile:
    """The state on disk or, while the disk does not accept it, in memory.

    Without the second place a full disk would either stop the alerts or repeat them every minute.
    """

    def __init__(self, disk, memory):
        self.paths = [memory / "state.json", disk / "state.json"]

    def load(self, now):
        # The copy in memory only exists when it is newer.
        for path in self.paths:
            try:
                if (raw := read_object(path)) is not None:
                    return usable_state(raw, now)
            except Damaged:
                print("alerts: a previous state is not readable", file=sys.stderr)
        return usable_state({}, now)

    def save(self, state):
        memory, disk = self.paths
        for path in (disk, memory):
            try:
                write_json(path, state, 0o600)
            except OSError as error:
                print(f"alerts: the state was not saved ({error.strerror})", file=sys.stderr)
                continue
            if path is disk:
                memory.unlink(missing_ok=True)
            return True
        return False


# --- delivery ------------------------------------------------------------------------------------


def is_loopback(host):
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


def load_mail_config(env):
    def required(name):
        value = env.get(name, "").strip()
        if not value:
            raise ConfigError(f"{name} is required")
        return value

    def address(name):
        value = required(name)
        if len(value) > 254 or not EMAIL.fullmatch(value):
            raise ConfigError(f"{name} must be a valid e-mail address")
        return value

    def integer(name, value, low, high):
        if not re.fullmatch(r"[0-9]{1,6}", value) or not low <= int(value) <= high:
            raise ConfigError(f"{name} must be an integer from {low} to {high}")
        return int(value)

    # The recipient comes first: without a destination nothing may connect to SMTP.
    config = {"to": address("ALERTS_RECIPIENT"), "host": required("ALERTS_SMTP_HOST")}
    if not re.fullmatch(r"[A-Za-z0-9.:-]+", config["host"]):
        raise ConfigError("ALERTS_SMTP_HOST must be a hostname")
    port = config["port"] = integer("ALERTS_SMTP_PORT", required("ALERTS_SMTP_PORT"), 1, 65535)
    tls = config["tls"] = env.get("ALERTS_SMTP_TLS", "starttls").strip()
    if tls not in ("none", "starttls", "tls"):
        raise ConfigError("ALERTS_SMTP_TLS must be none, starttls or tls")
    if not is_loopback(config["host"]):
        if tls == "none":
            raise ConfigError("ALERTS_SMTP_TLS=none is only allowed on loopback")
        # SigNoz reads the same relay settings and picks implicit TLS by this port.
        if (tls == "tls") != (port == 465):
            raise ConfigError("ALERTS_SMTP_TLS=tls requires port 465, and starttls another port")
    config["from"] = address("ALERTS_SMTP_FROM")
    config["username"] = env.get("ALERTS_SMTP_USERNAME", "").strip()
    config["password"] = env.get("ALERTS_SMTP_PASSWORD", "")
    if bool(config["username"]) != bool(config["password"]):
        raise ConfigError("ALERTS_SMTP_USERNAME and ALERTS_SMTP_PASSWORD must be provided together")
    # The protocol sends both in ASCII; the refusal must not quote any character of them.
    for name in ("username", "password"):
        if not (config[name].isascii() and config[name].isprintable()):
            raise ConfigError(f"ALERTS_SMTP_{name.upper()} must have only printable ASCII characters")
    timeout = env.get("ALERTS_SMTP_TIMEOUT_MS", "10000")
    config["timeout"] = integer("ALERTS_SMTP_TIMEOUT_MS", timeout, 1000, 30000) / 1000
    config["prefix"] = env.get("ALERTS_SUBJECT_PREFIX", "").strip() or "[portfolio]"
    if len(config["prefix"]) > 60 or not config["prefix"].isprintable():
        raise ConfigError("ALERTS_SUBJECT_PREFIX is invalid")
    return config


LIMIT_NOTE = (
    f"note: limit of {DAILY_LIMIT} e-mails a day about this code reached; the next ones are"
    " suppressed until 00:00 UTC, except about a new problem or a change to critical"
)


def render(config, due, now):
    message = EmailMessage()
    message["From"] = config["from"]
    message["To"] = config["to"]
    firing = [item for item in due if item["state"] == "firing"]
    critical = any(item["severity"] == "critical" for item in firing)
    label = "resolved" if not firing else "critical" if critical else "warning"
    message["Subject"] = f"{config['prefix']} [{label}] {','.join(item['code'] for item in due)}"
    message["Date"] = format_datetime(dt.datetime.fromtimestamp(now, dt.timezone.utc))
    message["Message-ID"] = make_msgid(domain=config["from"].split("@")[1])
    lines = ["Portfolio alert notification", ""]
    for item in due:
        rule = CATALOG[item["code"]]
        lines += [
            f"code: {item['code']}",
            f"state: {item['state']}",
            f"severity: {item['severity']}",
            f"summary: {rule['summary']}",
            f"condition: {rule['condition']}",
            *(f"detail: {detail}" for detail in item["details"].values()),
            *([LIMIT_NOTE] if item["last"] else []),
            "",
        ]
    message.set_content("\n".join(lines))
    return message


def deliver(config, message):
    context = ssl.create_default_context()
    options = {"timeout": config["timeout"], "local_hostname": "portfolio.alerting"}
    if config["tls"] == "tls":
        client = smtplib.SMTP_SSL(config["host"], config["port"], context=context, **options)
    else:
        client = smtplib.SMTP(config["host"], config["port"], **options)
    try:
        if config["tls"] == "starttls":
            client.starttls(context=context)
        if config["username"]:
            client.login(config["username"], config["password"])
        client.send_message(message)
        try:
            client.quit()
        except (OSError, smtplib.SMTPException):
            pass  # The server already accepted the message.
    finally:
        client.close()


def evaluate(arguments):
    now = arguments.now if arguments.now is not None else time.time()
    try:
        config = load_mail_config(os.environ)
    except ConfigError as error:
        print(f"alerts: {error}", file=sys.stderr)
        return 1
    state_file = StateFile(arguments.state, arguments.memory)
    state = state_file.load(now)
    findings = Findings()
    try:
        observation = read_observation(arguments.observation, now)
    except Damaged:
        observation = {}
        findings.add_damaged("observation of the host")

    def observed(name):
        if (value := observation.get(name)) is None:
            raise LookupError(name)
        return value

    checks = (
        (
            "container",
            ("availability", "container-restart"),
            lambda: check_containers(findings, state, observed("containers"), now),
        ),
        ("unit", ("certificate-expiry",), lambda: check_units(findings, observed("units"))),
        ("disk", ("disk-usage",), lambda: check_disks(findings, observed("disks"))),
        (
            "isolated origin",
            ("erasure-origin-expiry",),
            lambda: check_origins(findings, observed("origins"), now),
        ),
        *(
            (
                job,
                (JOBS[job][0], "backup-set-invalid", "erasure-coverage-delay"),
                lambda job=job: check_job(findings, state, arguments.evidence, job, now),
            )
            for job in JOBS
        ),
        ("the evaluator", (), lambda: check_marker(arguments.observation / "evaluator.ok", now)),
        ("CPU", ("cpu-usage",), lambda: check_cpu(findings, state, arguments.proc, now)),
        ("RAM", ("memory-usage",), lambda: check_memory(findings, arguments.proc)),
        (
            "public origin",
            ("availability", "certificate-expiry"),
            lambda: check_origin(findings, arguments.origin, arguments.address, now),
        ),
    )
    for name, codes, check in checks:
        findings.check = name
        try:
            check()
        except Exception as error:  # Any defect in one check must leave the others working.
            # A check without an answer is itself a problem, and says nothing about its codes.
            findings.add_unanswered(*codes, "stack-degraded")
            findings.check = EVALUATOR
            if isinstance(error, Damaged):
                findings.add_damaged(f"evidence of {name}")
            else:
                findings.add("stack-degraded", f"the {name} check has no usable data")
            print(f"alerts: the {name} check failed ({type(error).__name__})", file=sys.stderr)
    waiting = transitions(findings, state["alerts"], now)
    due = within_limit(waiting, state["mails"], now)
    if len(due) < len(waiting):
        codes = {item["code"] for item in waiting} - {item["code"] for item in due}
        print(f"alerts suppressed by the daily limit: {','.join(sorted(codes))}")
    delivered = True
    if due:
        try:
            deliver(config, render(config, due, now))
            mark_sent(state, due, now)
            print("alerts delivered: " + ",".join(f"{item['code']}={item['state']}" for item in due))
        except (OSError, ValueError, smtplib.SMTPException) as error:
            # The reply text may echo the credentials, so only the type and code are reported. The
            # notification stays due and the next run tries again.
            code = getattr(error, "smtp_code", None)
            suffix = f" {code}" if code else ""
            print(f"alerts: delivery failed ({type(error).__name__}{suffix})", file=sys.stderr)
            delivered = False
    return 0 if state_file.save(state) and delivered else 1


def parse_address(value):
    host, _, port = value.rpartition(":")
    return host, int(port)


def main():
    parser = argparse.ArgumentParser(description="Portfolio host alert evaluator")
    parser.add_argument("--evidence", type=Path, default=Path("/var/lib/portfolio/evidence"))
    parser.add_argument("--observation", type=Path, default=Path("/run/portfolio/evidence"))
    commands = parser.add_subparsers(dest="action", required=True)
    observer = commands.add_parser("observe")
    observer.add_argument(
        "--environment", type=Path, default=Path("/etc/portfolio/portfolio.env")
    )
    observer.add_argument("--project", default="portfolio")
    observer.add_argument("--origins", type=Path, default=Path("/var/lib/portfolio/origins"))
    observer.set_defaults(handler=observe)
    runner = commands.add_parser("run")
    runner.add_argument("job", choices=("backup", "backup-verify", "erasure-export"))
    runner.add_argument("command", nargs="+")
    runner.set_defaults(handler=run_job)
    evaluator = commands.add_parser("evaluate")
    evaluator.add_argument(
        "--state", type=Path, default=Path(os.environ.get("STATE_DIRECTORY", "/nonexistent"))
    )
    evaluator.add_argument(
        "--memory", type=Path, default=Path(os.environ.get("RUNTIME_DIRECTORY", "/nonexistent"))
    )
    evaluator.add_argument("--origin", default="https://alfredopetri.dev.br")
    evaluator.add_argument("--address", type=parse_address, default=("127.0.0.1", 443))
    evaluator.add_argument("--proc", type=Path, default=Path("/proc"))
    evaluator.add_argument("--now", type=float)
    evaluator.set_defaults(handler=evaluate)
    arguments = parser.parse_args()
    return arguments.handler(arguments)


if __name__ == "__main__":
    sys.exit(main())

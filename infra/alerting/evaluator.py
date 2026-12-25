#!/usr/bin/env python3
"""Host alert evaluator (Spec 004, 10.2, DP-04/D-036 and T18).

It covers what SigNoz cannot see and reports SigNoz itself, so it depends on neither SigNoz nor
Docker to deliver an e-mail. Only the Python standard library is used, as in the Nginx sanitizer.

  observe   (root)          writes the container and unit states to the evidence directory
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


def read_json(path):
    try:
        return json.loads(path.read_text("utf8"))
    except FileNotFoundError:
        return None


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
    lines = capture([*docker, "inspect", "--format", CONTAINER_FORMAT, *listed], 20).splitlines()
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
        fields = dict(line.split("=", 1) for line in block.splitlines() if "=" in line)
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
    rows = [line.split(None, 1) for line in output.splitlines()[1:]]
    return [{"target": row[1], "percent": int(row[0].rstrip("%"))} for row in rows if row[0] != "-"]


def observe_origins(directory):
    origins = []
    for path in sorted(directory.glob("*/origin.json")):
        try:
            state = json.loads(path.read_text("utf8"))
            due = dt.datetime.fromisoformat(state["discardAfter"]).timestamp()
            origins.append({"due_at": due, "discarded": state["discardedAt"] is not None})
        except (OSError, ValueError, KeyError, TypeError):
            origins.append({"due_at": None, "discarded": False})
    return origins


def observe(arguments):
    observation = {"observed_at": time.time()}
    for name, probe in {
        "containers": lambda: observe_containers(arguments.context, arguments.project),
        "units": observe_units,
        "disks": observe_disks,
        "origins": lambda: observe_origins(arguments.origins),
    }.items():
        try:
            observation[name] = probe()
        except (LookupError, OSError, TypeError, ValueError, subprocess.SubprocessError):
            observation[name] = None
            print(f"observe: {name} are not observable", file=sys.stderr)
    write_json(arguments.evidence / "host.json", observation)
    return 0


# --- run -----------------------------------------------------------------------------------------


def valid_until(job, finished_at, backup_day):
    """Instant after which the last success of a job no longer counts."""
    if job == "backup":
        # The CLI only succeeds with a verified set of this UTC day; the schedule is 03:00 UTC.
        day = dt.datetime.fromisoformat(f"{backup_day}T03:00:00+00:00")
        return day.timestamp() + 36 * HOUR
    return finished_at + {"backup-verify": 30 * HOUR, "erasure-export": HOUR}[job]


def record(path, evidence):
    # The job matters more than its evidence, whose absence already raises an alert.
    try:
        write_json(path, evidence)
    except OSError:
        print("run: the evidence could not be written", file=sys.stderr)


def run_job(arguments):
    path = arguments.evidence / f"{arguments.job}.json"
    try:
        evidence = read_json(path) or {}
    except (OSError, ValueError):
        evidence = {}
    evidence["started_at"] = time.time()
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
    succeeded = exit_code == 0 and (arguments.job != "backup" or backup_day is not None)
    evidence.update(finished_at=finished_at, succeeded=succeeded, codes=sorted(codes))
    if succeeded:
        evidence["valid_until"] = valid_until(arguments.job, finished_at, backup_day)
    record(path, evidence)
    return exit_code if exit_code >= 0 else 128 - exit_code


# --- evaluate ------------------------------------------------------------------------------------


class Findings:
    """Problems per code. A code that could not be observed keeps its previous state."""

    def __init__(self):
        self.problems = {code: [] for code, rule in CATALOG.items() if rule["evaluator"] == "host"}
        self.critical = set()
        self.unknown = set()

    def add(self, code, detail, critical=False):
        self.problems[code].append(detail)
        if critical:
            self.critical.add(code)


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
            findings.add("stack-degraded", f"container {service} is missing")
        elif reason := problem(by_service[service]):
            findings.add("stack-degraded", f"container {service} is {reason}")
    for service in ONE_SHOTS:
        container = by_service.get(service)
        if container is None:
            findings.add("stack-degraded", f"one-shot {service} did not run")
        elif container["status"] != "exited" or container["exit_code"] != 0:
            findings.add("stack-degraded", f"one-shot {service} did not succeed")
    if not healthy("postgres"):
        findings.add("availability", "PostgreSQL does not answer SELECT 1")
    for label, slots in SLOTS.items():
        if not any(healthy(slot) for slot in slots):
            findings.add("availability", f"no {label} slot is ready")
        for slot in slots:
            if slot in by_service and problem(by_service[slot]) in ("unhealthy", "restarting"):
                findings.add("stack-degraded", f"container {slot} is {problem(by_service[slot])}")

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


def check_host(findings, state, evidence, now):
    observation = read_json(evidence / "host.json") or {}
    age = now - observation.get("observed_at", 0)
    if not -MINUTE <= age <= OBSERVATION_MAX_AGE:
        observation = {}
    if observation.get("containers") is None:
        findings.add("stack-degraded", "container states are not observable")
        findings.unknown |= {"availability", "container-restart"}
    else:
        check_containers(findings, state, observation["containers"], now)
    if observation.get("units") is None:
        findings.add("stack-degraded", "unit states are not observable")
        findings.unknown.add("certificate-expiry")
    else:
        check_units(findings, observation["units"])
    if not observation.get("disks"):
        findings.add("stack-degraded", "disk usage is not observable")
        findings.unknown.add("disk-usage")
    for disk in observation.get("disks") or []:
        if disk["percent"] >= 70:
            detail = f"{disk['target']} at {disk['percent']}%"
            findings.add("disk-usage", detail, critical=disk["percent"] >= 85)
    if observation.get("origins") is None:
        findings.add("stack-degraded", "isolated origins are not observable")
        findings.unknown.add("erasure-origin-expiry")
    for origin in observation.get("origins") or []:
        if origin["due_at"] is None:
            findings.add("erasure-origin-expiry", "an isolated origin state is not readable")
        elif not origin["discarded"] and origin["due_at"] <= now:
            findings.add("erasure-origin-expiry", "an isolated origin is due for discard")


def check_jobs(findings, state, evidence, now):
    # A fresh host has no evidence yet: its jobs get one validity period from the first evaluation.
    first_seen = state.setdefault("first_seen", now)
    grace = {"backup": 39 * HOUR, "backup-verify": 39 * HOUR, "erasure-export": HOUR}
    for job, code in {
        "backup": "backup-failed",
        "backup-verify": "backup-failed",
        "erasure-export": "erasure-coverage-delay",
    }.items():
        record = read_json(evidence / f"{job}.json") or {}
        codes = set(record.get("codes", []))
        if codes & INVALID_SET_CODES:
            findings.add("backup-set-invalid", f"{job} found an invalid backup set")
        if codes & COVERAGE_CODES:
            findings.add("erasure-coverage-delay", f"{job} found missing or delayed batches")
        started, finished = record.get("started_at"), record.get("finished_at")
        explained = codes and codes <= INVALID_SET_CODES | COVERAGE_CODES
        if record.get("succeeded") is False and not (job == "backup-verify" and explained):
            findings.add(code, f"the last {job} attempt failed")
        elif started and started > (finished or 0) and now - started > JOB_MAX_RUNTIME:
            findings.add(code, f"the last {job} attempt never finished")
        elif now > record.get("valid_until", first_seen + grace[job]) and not explained:
            findings.add(code, f"no recent successful {job}")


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
            findings.add("cpu-usage", f"CPU at {used:.0f}%")
    state["cpu"] = [*samples, {"at": now, "total": total, "busy": busy}]


def check_memory(findings, proc):
    fields = dict(
        line.split(":", 1) for line in (proc / "meminfo").read_text().splitlines() if ":" in line
    )
    total, available = (int(fields[key].split()[0]) for key in ("MemTotal", "MemAvailable"))
    used = 100 * (total - available) / total
    if used > 85:
        findings.add("memory-usage", f"RAM at {used:.0f}%")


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
            findings.add("certificate-expiry", f"certificate expires in {max(days, 0):.0f} days")
    except ssl.SSLCertVerificationError:
        findings.add("certificate-expiry", "certificate is not trusted", critical=True)
        findings.add("availability", "public origin certificate is not trusted")
    except OSError:
        findings.add("availability", "public origin does not answer")
        findings.unknown.add("certificate-expiry")


def transitions(findings, alerts, now):
    """Updates the conditions and returns the notifications due, without marking them as sent."""
    due = []
    for code, details in findings.problems.items():
        alert = alerts.setdefault(code, {})
        if details:
            critical = code in findings.critical or CATALOG[code]["severity"] == "critical"
            severity = "critical" if critical else "warning"
            alert.pop("ok_since", None)
            held = now - alert.setdefault("bad_since", now)
            notified_at = alert.get("notified_at")
            if (
                (notified_at is None and held >= HOLD.get(code, 0))
                or (notified_at is not None and now - notified_at >= REMIND_AFTER)
                or (notified_at is not None and critical and alert["severity"] != "critical")
            ):
                due.append({"code": code, "state": "firing", "severity": severity, "details": details})
        elif code not in findings.unknown:
            alert.pop("bad_since", None)
            if "notified_at" not in alert:
                continue
            if now - alert.setdefault("ok_since", now) >= RESOLVE_AFTER:
                due.append(
                    {"code": code, "state": "resolved", "severity": alert["severity"], "details": []}
                )
    return due


def mark_sent(alerts, due, now):
    for notification in due:
        if notification["state"] == "resolved":
            alerts[notification["code"]] = {}
        else:
            alerts[notification["code"]].update(
                notified_at=now, severity=notification["severity"]
            )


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
    timeout = env.get("ALERTS_SMTP_TIMEOUT_MS", "10000")
    config["timeout"] = integer("ALERTS_SMTP_TIMEOUT_MS", timeout, 1000, 30000) / 1000
    config["prefix"] = env.get("ALERTS_SUBJECT_PREFIX", "").strip() or "[portfolio]"
    if len(config["prefix"]) > 60 or not config["prefix"].isprintable():
        raise ConfigError("ALERTS_SUBJECT_PREFIX is invalid")
    return config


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
            *(f"detail: {detail}" for detail in item["details"]),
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
    state_path = arguments.state / "state.json"
    try:
        state = read_json(state_path) or {}
    except ValueError:
        state = {}
        print("alerts: the previous state is not readable and starts over", file=sys.stderr)
    findings = Findings()
    host = (
        "availability",
        "certificate-expiry",
        "container-restart",
        "disk-usage",
        "erasure-origin-expiry",
    )
    jobs = ("backup-failed", "backup-set-invalid", "erasure-coverage-delay")
    checks = (
        ("host", host, lambda: check_host(findings, state, arguments.evidence, now)),
        ("jobs", jobs, lambda: check_jobs(findings, state, arguments.evidence, now)),
        ("CPU", ("cpu-usage",), lambda: check_cpu(findings, state, arguments.proc, now)),
        ("RAM", ("memory-usage",), lambda: check_memory(findings, arguments.proc)),
        ("origin", host[:2], lambda: check_origin(findings, arguments.origin, arguments.address, now)),
    )
    for name, codes, check in checks:
        try:
            check()
        except (LookupError, OSError, TypeError, ValueError, subprocess.SubprocessError):
            # A check that breaks is itself a problem, and says nothing about its codes.
            findings.unknown.update(codes)
            findings.add("stack-degraded", f"the {name} check failed")
            print(f"alerts: the {name} check failed", file=sys.stderr)
    alerts = state.setdefault("alerts", {})
    due = transitions(findings, alerts, now)
    write_json(state_path, state, 0o600)
    if not due:
        return 0
    try:
        deliver(config, render(config, due, now))
    except (OSError, smtplib.SMTPException) as error:
        # The reply text may echo the credentials, so only the type and code are reported. The
        # notification stays due and the next run tries again.
        code = getattr(error, "smtp_code", None)
        suffix = f" {code}" if code else ""
        print(f"alerts: delivery failed ({type(error).__name__}{suffix})", file=sys.stderr)
        return 1
    mark_sent(alerts, due, now)
    write_json(state_path, state, 0o600)
    print("alerts delivered: " + ",".join(f"{item['code']}={item['state']}" for item in due))
    return 0


def parse_address(value):
    host, _, port = value.rpartition(":")
    return host, int(port)


def main():
    parser = argparse.ArgumentParser(description="Portfolio host alert evaluator")
    parser.add_argument("--evidence", type=Path, default=Path("/var/lib/portfolio/evidence"))
    commands = parser.add_subparsers(dest="action", required=True)
    observer = commands.add_parser("observe")
    observer.add_argument("--context", default=os.environ.get("PORTFOLIO_DOCKER_CONTEXT", "default"))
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
    evaluator.add_argument("--origin", default="https://alfredopetri.dev.br")
    evaluator.add_argument("--address", type=parse_address, default=("127.0.0.1", 443))
    evaluator.add_argument("--proc", type=Path, default=Path("/proc"))
    evaluator.add_argument("--now", type=float)
    evaluator.set_defaults(handler=evaluate)
    arguments = parser.parse_args()
    return arguments.handler(arguments)


if __name__ == "__main__":
    sys.exit(main())

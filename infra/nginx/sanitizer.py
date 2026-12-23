#!/usr/bin/env python3
"""Local error_log sanitizer for the Portfolio Nginx vhost (spec 004, 3.2/T40/A3).

Nginx writes the vhost error_log as syslog datagrams to a dedicated Unix socket. This daemon
removes client addresses, request lines, URLs/queries, Host/Referer, cookies and other header
values before appending a one-line record to a local rotated file (default 10 MiB x 5). Nothing is
sent over the network. If the daemon is unavailable, Nginx has no file destination and the
messages are discarded. A local JSONL audit records only outcome, syslog severity and the field
names removed - never message content or values.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import signal
import socket
import sys

SYSLOG_RE = re.compile(
    r"^<(?P<pri>\d{1,3})>(?P<header>[A-Z][a-z]{2} [ 0-9]\d \d{2}:\d{2}:\d{2}) "
    r"(?P<host>\S+) (?P<tag>[^:]+): (?P<message>.*)$",
    re.DOTALL,
)
FIELD_RE = re.compile(
    r',\s*(?P<key>[A-Za-z0-9_-]+)\s*:\s*(?P<value>"(?:\\.|[^"])*"|[^,]*)'
)
DENIED_FIELDS = {
    "client",
    "server",
    "request",
    "host",
    "referrer",
    "referer",
    "upstream",
    "subrequest",
    "request_id",
    "remote_addr",
    "remote_user",
    "http_host",
    "cookie",
    "set-cookie",
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "x-real-ip",
    "forwarded",
}
DENIED_PREFIXES = ("x-forwarded-",)
HEADER_RE = re.compile(
    r"(?i)\b(?:set-cookie|cookie|authorization|proxy-authorization|x-api-key|x-real-ip|"
    r"forwarded|x-forwarded-[a-z0-9-]+|referer|referrer|user-agent)\s*:\s*"
    r'(?:"(?:\\.|[^"])*"|[^\s,;]+)'
)
URL_RE = re.compile(r"(?i)https?://[^\s\"',)]+")
QUERY_RE = re.compile(r"\?[^\s\"',)]*")
BEARER_RE = re.compile(r"(?i)\bbearer\s+[^\s,\"']+")
IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
IPV6_RE = re.compile(
    r"(?<![\w:])(?:"
    r"(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{0,4}"
    r"|(?:[0-9a-fA-F]{1,4}:){0,7}:[0-9a-fA-F:]{1,}"
    r")(?![\w:])"
)
SEVERITIES = ["emerg", "alert", "crit", "err", "warning", "notice", "info", "debug"]


def is_denied(key: str) -> bool:
    lowered = key.lower()
    return lowered in DENIED_FIELDS or lowered.startswith(DENIED_PREFIXES)


def scrub_text(value: str) -> str:
    value = URL_RE.sub("[url]", value)
    value = QUERY_RE.sub("?[redacted]", value)
    value = HEADER_RE.sub("[header]", value)
    value = BEARER_RE.sub("Bearer [redacted]", value)
    value = IPV4_RE.sub("[ip]", value)
    value = IPV6_RE.sub("[ip]", value)
    return value


def sanitize_message(message: str) -> tuple[str, list[str]]:
    removed: list[str] = []
    output: list[str] = []
    last = 0
    for match in FIELD_RE.finditer(message):
        key = match.group("key")
        output.append(scrub_text(message[last : match.start()]))
        if is_denied(key):
            removed.append(key.lower())
            # Drop the separator along with the field so no dangling comma remains.
            last = match.end()
        else:
            value = scrub_text(match.group("value"))
            output.append(f", {key}: {value}")
            last = match.end()
    output.append(scrub_text(message[last:]))
    sanitized = "".join(output)
    sanitized = re.sub(r"\s+", " ", sanitized).strip()
    return sanitized, sorted(set(removed))


def sanitize_datagram(raw: bytes) -> tuple[str, dict] | None:
    try:
        text = raw.decode("utf-8", "replace").replace("\x00", "")
    except Exception:
        return None
    text = text.replace("\r", " ").replace("\n", " ")
    match = SYSLOG_RE.match(text)
    if not match:
        return None
    try:
        priority = int(match.group("pri"))
    except ValueError:
        return None
    if priority < 0 or priority > 191:
        return None
    severity = SEVERITIES[priority & 7]
    sanitized, removed = sanitize_message(match.group("message"))
    if sanitized == "":
        return None
    line = f"{match.group('header')} - {match.group('tag').strip()}: {sanitized}"
    meta = {"severity": severity, "fields": removed}
    return line, meta


def append_rotating(path: str, line: str, max_bytes: int, keep: int) -> None:
    data = (line + "\n").encode("utf-8")
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
    if keep < 1:
        raise ValueError("keep must be at least 1")
    try:
        size = os.path.getsize(path)
    except FileNotFoundError:
        size = 0
    if size > 0 and size + len(data) > max_bytes:
        if keep == 1:
            os.unlink(path)
        else:
            oldest = f"{path}.{keep - 1}"
            if os.path.exists(oldest):
                os.unlink(oldest)
            for index in range(keep - 2, 0, -1):
                source = f"{path}.{index}"
                if os.path.exists(source):
                    os.replace(source, f"{path}.{index + 1}")
            if os.path.exists(path):
                os.replace(path, f"{path}.1")
    with open(path, "ab") as handle:
        handle.write(data)


def append_audit(path: str, record: dict) -> None:
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n")


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def serve(socket_path: str, output: str, audit: str, max_bytes: int, keep: int) -> int:
    if os.path.exists(socket_path):
        os.unlink(socket_path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    server.bind(socket_path)
    os.chmod(socket_path, 0o660)
    server.settimeout(0.5)
    running = True

    def stop(_signum: int, _frame: object) -> None:
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        while running:
            try:
                payload, _ = server.recvfrom(65535)
            except socket.timeout:
                continue
            except InterruptedError:
                continue
            parsed = sanitize_datagram(payload)
            if parsed is None:
                try:
                    append_audit(
                        audit,
                        {
                            "time": now_iso(),
                            "severity": "unknown",
                            "outcome": "dropped",
                            "reason": "invalid_syslog",
                        },
                    )
                except OSError:
                    pass
                continue
            line, meta = parsed
            try:
                append_rotating(output, line, max_bytes, keep)
                append_audit(
                    audit,
                    {
                        "time": now_iso(),
                        "severity": meta["severity"],
                        "outcome": "persisted",
                        "fields": meta["fields"],
                    },
                )
            except OSError:
                try:
                    append_audit(
                        audit,
                        {
                            "time": now_iso(),
                            "severity": meta["severity"],
                            "outcome": "dropped",
                            "reason": "write_failed",
                        },
                    )
                except OSError:
                    pass
    finally:
        server.close()
        try:
            os.unlink(socket_path)
        except FileNotFoundError:
            pass
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Sanitize Nginx error_log syslog messages.")
    parser.add_argument("--socket", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--audit")
    parser.add_argument("--max-bytes", type=int, default=10 * 1024 * 1024)
    parser.add_argument("--keep", type=int, default=5)
    args = parser.parse_args(argv)
    if args.max_bytes < 1 or args.keep < 1:
        parser.error("--max-bytes and --keep must be at least 1")
    audit = args.audit or f"{args.output}.audit.jsonl"
    return serve(args.socket, args.output, audit, args.max_bytes, args.keep)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

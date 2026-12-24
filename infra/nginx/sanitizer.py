#!/usr/bin/env python3
"""Local error_log sanitizer for the Portfolio Nginx vhost (spec 004, 3.2/T40/A3).

Nginx writes the vhost error_log as syslog datagrams to a dedicated Unix socket. This daemon never
applies a regular expression to client content. It parses the syslog envelope linearly, discards
everything from the first `", client:"` context field, and persists only a closed catalogue of
known Nginx messages (with extracted numbers); unknown messages become a generic category. Invalid
UTF-8, NUL bytes and malformed envelopes are dropped fail-closed. Output and audit are rotated and
share one configurable total byte cap; burst audit is aggregated by count. When unavailable, Nginx
has no file destination and messages are discarded. A local JSONL audit records only counts,
severity and outcome - never message content or values.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import signal
import socket
import stat
import sys
import time

SEVERITIES = ["emerg", "alert", "crit", "err", "warning", "notice", "info", "debug"]
LEVELS = {"emerg", "alert", "crit", "err", "error", "warning", "warn", "notice", "info", "debug"}
MONTHS = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}


def _ascii_digits(value: str) -> bool:
    return bool(value) and value.isascii() and value.isdigit()


def _parse_envelope(data: bytes) -> tuple[int, str, str, str] | None:
    if not data or b"\x00" in data:
        return None
    try:
        text = data.decode("utf-8", "strict")
    except UnicodeDecodeError:
        return None
    if not text.startswith("<"):
        return None
    end = text.find(">", 1)
    if end < 2 or end > 4:
        return None
    priority_text = text[1:end]
    if not _ascii_digits(priority_text):
        return None
    priority = int(priority_text)
    if priority > 191:
        return None
    rest = text[end + 1 :]
    if len(rest) < 17 or rest[15] != " ":
        return None
    date = rest[:15]
    if (
        date[0:3] not in MONTHS
        or date[3] != " "
        or not (date[4:6].strip().isascii() and date[4:6].strip().isdigit())
        or date[6] != " "
        or not _ascii_digits(date[7:9])
        or date[9] != ":"
        or not _ascii_digits(date[10:12])
        or date[12] != ":"
        or not _ascii_digits(date[13:15])
    ):
        return None
    rest = rest[16:]
    space = rest.find(" ")
    if space <= 0:
        return None
    host = rest[:space]
    if any(character in " \t\r\n" for character in host):
        return None
    rest = rest[space + 1 :]
    colon = rest.find(": ")
    if colon <= 0:
        return None
    tag = rest[:colon]
    if not tag or any(character in " \t\r\n" for character in tag):
        return None
    message = rest[colon + 2 :].replace("\r", " ").replace("\n", " ")
    return priority, date, tag, message


def _description(message: str) -> str:
    """Extracts the Nginx description after the fixed server-generated prefix."""
    open_bracket = message.find("[")
    if open_bracket < 0:
        return ""
    close_bracket = message.find("]", open_bracket + 1)
    if close_bracket < 0:
        return ""
    rest = message[close_bracket + 1 :]
    marker = rest.find(": *")
    if marker < 0:
        return rest.strip()
    after = rest[marker + 3 :]
    index = 0
    while index < len(after) and index < 20 and after[index].isascii() and after[index].isdigit():
        index += 1
    if index == 0:
        return rest.strip()
    return after[index:].lstrip(" ")


def _level(message: str, priority: int) -> str:
    open_bracket = message.find("[")
    if open_bracket >= 0:
        close_bracket = message.find("]", open_bracket + 1)
        if close_bracket > open_bracket:
            candidate = message[open_bracket + 1 : close_bracket]
            if candidate in LEVELS:
                return "error" if candidate == "err" else candidate
    return SEVERITIES[priority & 7]


def _number_after(description: str, marker: str) -> str | None:
    position = description.find(marker)
    if position < 0:
        return None
    start = position + len(marker)
    end = start
    while end < len(description) and (description[end].isascii() and description[end].isdigit()):
        end += 1
    return description[start:end] if end > start else None


def categorize(description: str) -> str:
    """Closed catalogue over known Nginx messages; everything else is a generic category."""
    stripped = description.strip()
    if stripped.startswith(
        "upstream prematurely closed connection while reading response header from upstream"
    ):
        return "upstream prematurely closed connection while reading response header from upstream"
    if stripped.startswith(
        "upstream prematurely closed connection while reading response body from upstream"
    ):
        return "upstream prematurely closed connection while reading response body from upstream"
    if stripped.startswith("upstream timed out"):
        number = _number_after(stripped, "upstream timed out (")
        return f"upstream timed out number={number}" if number else "upstream timed out"
    if stripped.startswith("connect() to "):
        number = _number_after(stripped, " failed (")
        return f"connect to upstream failed number={number}" if number else "connect to upstream failed"
    if stripped.startswith("recv() failed"):
        number = _number_after(stripped, "recv() failed (")
        return f"recv failed number={number}" if number else "recv failed"
    if stripped.startswith("send() failed"):
        number = _number_after(stripped, "send() failed (")
        return f"send failed number={number}" if number else "send failed"
    if stripped.startswith("open() "):
        number = _number_after(stripped, " failed (")
        return f"open failed number={number}" if number else "open failed"
    if stripped.startswith("client intended to send too large body"):
        number = _number_after(stripped, "client intended to send too large body: ")
        return f"client intended to send too large body number={number}" if number else "client intended to send too large body"
    if stripped.startswith("limiting requests, excess:"):
        number = _number_after(stripped, "limiting requests, excess: ")
        return f"limiting requests number={number}" if number else "limiting requests"
    if stripped.startswith("an upstream response is buffered to a temporary file"):
        return "upstream response is buffered to a temporary file"
    if stripped.startswith("a client request body is buffered to a temporary file"):
        return "a client request body is buffered to a temporary file"
    if stripped.startswith("upstream sent no valid HTTP/1.0 header"):
        return "upstream sent no valid HTTP/1.0 header"
    if stripped.startswith("upstream sent too big header"):
        return "upstream sent too big header"
    if stripped.startswith("no live upstreams"):
        return "no live upstreams"
    if stripped.startswith("no resolver defined to resolve"):
        return "no resolver defined to resolve"
    if stripped.startswith("host not found in upstream"):
        return "host not found in upstream"
    if stripped.startswith("SSL_do_handshake() failed"):
        return "ssl handshake failed"
    if stripped.startswith("upstream SSL certificate verify error"):
        return "upstream ssl certificate verify error"
    if stripped.startswith("client SSL certificate verify error"):
        return "client ssl certificate verify error"
    if stripped.startswith("access forbidden by rule"):
        return "access forbidden by rule"
    if stripped.startswith("client closed connection"):
        return "client closed connection"
    if stripped.startswith("upstream server temporarily disabled"):
        return "upstream server temporarily disabled"
    return "nginx error category=generic"


def sanitize_datagram(data: bytes) -> tuple[str, str, str] | None:
    parsed = _parse_envelope(data)
    if parsed is None:
        return None
    priority, date, tag, message = parsed
    marker = message.find(", client:")
    core = message[:marker] if marker >= 0 else message
    description = _description(core)
    level = _level(core, priority)
    category = categorize(description)
    severity = SEVERITIES[priority & 7]
    line = f"{date} - {tag}: [{level}] {category}"
    return line, severity, level


class AuditCounters:
    def __init__(self) -> None:
        self.window_start = time.monotonic()
        self.outcomes: dict[str, int] = {}
        self.severities: dict[str, int] = {}
        self.drop_reasons: dict[str, int] = {}
        self.context_truncated = 0

    def persisted(self, severity: str, truncated: bool) -> None:
        self.outcomes["persisted"] = self.outcomes.get("persisted", 0) + 1
        self.severities[severity] = self.severities.get(severity, 0) + 1
        if truncated:
            self.context_truncated += 1

    def dropped(self, reason: str) -> None:
        self.outcomes["dropped"] = self.outcomes.get("dropped", 0) + 1
        self.drop_reasons[reason] = self.drop_reasons.get(reason, 0) + 1

    def empty(self) -> bool:
        return not self.outcomes

    def take_record(self) -> dict:
        elapsed = max(0.001, round(time.monotonic() - self.window_start, 3))
        record = {
            "time": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat(),
            "window_seconds": elapsed,
            "outcome": dict(self.outcomes),
            "severity": dict(self.severities),
            "drop_reason": dict(self.drop_reasons),
            "context_truncated": self.context_truncated,
        }
        self.__init__()
        return record


def _rotation_files(base: str, keep: int) -> list[str]:
    files: list[str] = []
    if os.path.exists(base):
        files.append(base)
    for index in range(1, keep):
        candidate = f"{base}.{index}"
        if os.path.exists(candidate):
            files.append(candidate)
    return files


def _enforce_total_cap(streams: list[tuple[str, int]], max_total_bytes: int) -> None:
    files: list[tuple[float, str]] = []
    for base, keep in streams:
        for path in _rotation_files(base, keep):
            try:
                files.append((os.path.getmtime(path), path))
            except FileNotFoundError:
                continue
    total = sum(os.path.getsize(path) for _, path in files)
    # Remove oldest files first (rotated files usually have the oldest mtimes).
    for _, path in sorted(files):
        if total <= max_total_bytes:
            break
        try:
            size = os.path.getsize(path)
            os.unlink(path)
            total -= size
        except FileNotFoundError:
            continue


def append_rotating(
    path: str,
    line: str,
    max_bytes: int,
    keep: int,
    stores: list[tuple[str, int]],
    max_total_bytes: int,
) -> None:
    data = (line + "\n").encode("utf-8")
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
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
    _enforce_total_cap(stores, max_total_bytes)


def _unlink_own_socket(path: str, identity: tuple[int, int] | None) -> None:
    if identity is None:
        return
    try:
        current = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISSOCK(current.st_mode) and (current.st_dev, current.st_ino) == identity:
        os.unlink(path)


def _bind_own_socket(path: str) -> tuple[socket.socket, tuple[int, int]]:
    if os.path.lexists(path):
        existing = os.lstat(path)
        if not stat.S_ISSOCK(existing.st_mode):
            raise RuntimeError("socket path exists and is not a socket")
        probe = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        try:
            try:
                probe.sendto(b"", path)
                raise RuntimeError("socket path is already in use")
            except ConnectionRefusedError:
                pass
        finally:
            probe.close()
        try:
            again = os.lstat(path)
        except FileNotFoundError:
            again = None
        if again is not None and (again.st_dev, again.st_ino) == (existing.st_dev, existing.st_ino):
            os.unlink(path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    try:
        server.bind(path)
        os.chmod(path, 0o660)
        bound = os.lstat(path)
    except Exception:
        server.close()
        raise
    return server, (bound.st_dev, bound.st_ino)


def serve(socket_path: str, output: str, audit: str, max_bytes: int, keep: int, max_total_bytes: int, flush_interval: float) -> int:
    running = True

    def stop(_signum: int, _frame: object) -> None:
        nonlocal running
        running = False

    # Install handlers before binding so a stop during startup is never fatal.
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    server, own_identity = _bind_own_socket(socket_path)
    server.settimeout(min(0.2, max(0.01, flush_interval)))
    counters = AuditCounters()
    stores = [(output, keep), (audit, keep)]

    def flush() -> None:
        if counters.empty():
            return
        record = counters.take_record()
        try:
            append_rotating(
                audit,
                json.dumps(record, sort_keys=True, separators=(",", ":")),
                max_bytes,
                keep,
                stores,
                max_total_bytes,
            )
        except OSError:
            pass

    try:
        while running:
            try:
                payload, _ = server.recvfrom(65535)
            except socket.timeout:
                if time.monotonic() - counters.window_start >= flush_interval:
                    flush()
                continue
            except InterruptedError:
                continue
            parsed = sanitize_datagram(payload)
            if parsed is None:
                counters.dropped("invalid_syslog")
            else:
                line, severity, _level_name = parsed
                try:
                    append_rotating(output, line, max_bytes, keep, stores, max_total_bytes)
                    counters.persisted(severity, ", client:" in payload.decode("utf-8", "ignore"))
                except OSError:
                    counters.dropped("write_failed")
            if time.monotonic() - counters.window_start >= flush_interval:
                flush()
        flush()
    finally:
        server.close()
        _unlink_own_socket(socket_path, own_identity)
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Sanitize Nginx error_log syslog messages.")
    parser.add_argument("--socket", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--audit")
    parser.add_argument("--max-bytes", type=int, default=10 * 1024 * 1024)
    parser.add_argument("--keep", type=int, default=5)
    parser.add_argument("--max-total-bytes", type=int)
    parser.add_argument("--flush-interval-ms", type=int, default=1000)
    args = parser.parse_args(argv)
    if args.max_bytes < 1 or args.keep < 1 or args.flush_interval_ms < 10:
        parser.error("--max-bytes, --keep and --flush-interval-ms are invalid")
    audit = args.audit or f"{args.output}.audit.jsonl"
    max_total = args.max_total_bytes if args.max_total_bytes is not None else args.max_bytes * args.keep
    if max_total < 1:
        parser.error("--max-total-bytes must be at least 1")
    try:
        return serve(
            args.socket,
            args.output,
            audit,
            args.max_bytes,
            args.keep,
            max_total,
            args.flush_interval_ms / 1000.0,
        )
    except (OSError, RuntimeError) as error:
        print(f"sanitizer: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

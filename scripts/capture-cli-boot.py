#!/usr/bin/env python3
"""capture-cli-boot.py — capture the first ~30s of a coding CLI's PTY boot stream.

WHY THIS EXISTS (card 4 of the opencode-terminal-freeze postmortem — see
docs/opencode-terminal-freeze-postmortem.md): the two-day hunt proved that
every harness ran against unminified code, so the esbuild dead-store defect
was structurally invisible until a probe was baked into a production build.
The fix for that class of bug is golden fixtures: byte-exact captures of what
each supported CLI actually emits at boot, replayed through the REAL terminal
renderer (source-level via src/lib/cliBootFixtures.test.ts, and built-bundle
via scripts/prod-parity-repro.mjs). This script productizes the hunt's
hand-written PTY captures.

For each supported CLI (opencode, claude, codex — whichever are installed;
missing ones are skipped with a note) it captures the first ~30s of PTY output
in these variants:

  direct        — the CLI exec'd straight into the PTY (what `chatoss launch`
                  does after the launcher banner).
  login-shell   — the CLI typed into an interactive login shell ($SHELL -l -i),
                  so the capture includes the shell's own boot output.
  query-reply   — direct exec, but terminal mode queries (DECRQM, DA1, DSR,
                  XTGETTCAP, OSC color probes, XTVERSION, Kitty graphics …)
                  are answered the way a real terminal would, so the CLI
                  proceeds past its capability handshake.
  trust-dialog  — the CLI run in a FRESH untrusted directory, capturing the
                  "do you trust this folder?" dialog path (claude, codex).

Output: fixtures/cli-boot-streams/<cli>-<variant>.json — ordered base64
chunks with RAW PTY read boundaries preserved, plus metadata (cli name +
version, variant, timestamps, PTY size, auth presence).

GOTCHAS FROM THE HUNT (each one cost time — do not re-learn them):
  * macOS has no `setsid`(1) — Python's start_new_session=True (the setsid(2)
    syscall) is the equivalent, and os.killpg() tears down the whole tree.
  * macOS PTY reads cap at 1024 bytes, so multi-byte UTF-8 splits across
    chunks — record boundaries faithfully, never re-chunk or re-encode.
  * CLI vendors drift (opencode went 1.18.25 → 1.18.26 mid-hunt) — the
    version is recorded per fixture; re-capture when behavior drifts
    (`npm run capture:cli-fixtures`).
  * Never capture `ps eww`-style env dumps: this script only records the
    PTY output stream, and it REFUSES to save a fixture that contains the
    literal value of any env var that looks like a credential.

Usage:
  python3 scripts/capture-cli-boot.py            # all installed CLIs, all variants
  python3 scripts/capture-cli-boot.py opencode   # one CLI
  python3 scripts/capture-cli-boot.py --seconds 15 --variants direct,query-reply
"""

import argparse
import base64
import fcntl
import json
import os
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES_DIR = os.path.join(REPO_ROOT, "fixtures", "cli-boot-streams")

SUPPORTED_CLIS = ["opencode", "claude", "codex"]
DEFAULT_VARIANTS = ["direct", "login-shell", "query-reply", "trust-dialog"]
# Which CLIs have a trust dialog worth capturing (claude always; codex does
# too in recent versions; opencode does not).
TRUST_DIALOG_CLIS = {"claude", "codex"}

COLS, ROWS = 120, 34
DEFAULT_SECONDS = 30

# Env vars that look like credentials — a fixture containing their literal
# value is refused (secret hygiene, postmortem card 10).
SECRET_ENV_PATTERNS = [
    re.compile(r"API[_-]?KEY", re.IGNORECASE),
    re.compile(r"TOKEN", re.IGNORECASE),
    re.compile(r"SECRET", re.IGNORECASE),
    re.compile(r"PASSWORD", re.IGNORECASE),
    re.compile(r"CREDENTIAL", re.IGNORECASE),
]


def log(msg: str) -> None:
    print(f"capture-cli-boot: {msg}", flush=True)


def cli_version(cli: str) -> str:
    """Best-effort version string for a CLI (never fatal)."""
    try:
        out = subprocess.run(
            [cli, "--version"], capture_output=True, text=True, timeout=15
        )
        first = (out.stdout or out.stderr or "").strip().splitlines()
        return first[0] if first else "unknown"
    except Exception:
        return "unknown"


def auth_present(cli: str) -> bool:
    """Is this CLI likely authenticated? (boolean only — never the value)."""
    if cli == "claude":
        return bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"))
    if cli == "codex":
        return bool(os.environ.get("OPENAI_API_KEY"))
    if cli == "opencode":
        for candidate in (
            os.path.expanduser("~/.local/share/opencode/auth.json"),
            os.path.expanduser("~/.config/opencode/auth.json"),
        ):
            if os.path.exists(candidate):
                return True
    return False


def secret_values() -> list:
    """Literal values of env vars that look like credentials (for refusal)."""
    values = []
    for name, value in os.environ.items():
        if any(p.search(name) for p in SECRET_ENV_PATTERNS) and value:
            values.append(value)
    return values


def set_pty_size(fd: int, rows: int, cols: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


# ── The query-reply engine ──────────────────────────────────────────────────
# Answers terminal mode queries the way a real terminal would, so the CLI
# proceeds past its capability handshake. Queries may split across PTY reads
# (1024-byte cap), so matching runs on a rolling byte buffer, anchored at the
# front; anything that is not a query is discarded from the scan window.

def _dec_rqm_reply(match: re.Match) -> bytes:
    # DECRQM: CSI ? Ps $ p  →  CSI ? Ps ; Pm $ y
    # Pm: 1=set, 2=reset. A real terminal answers with its current state:
    # bracketed paste (2004) is on in modern terminals; everything else off.
    modes = match.group(1).split(b";")
    values = [b"1" if m == b"2004" else b"2" for m in modes]
    return b"\x1b[?" + b";".join(values) + b"$y"


def _xtgettcap_reply(match: re.Match) -> bytes:
    # XTGETTCAP: ESC P + q <hex caps> ESC \  →  ESC P 1 + r <hex caps>=<hex value> ESC \
    caps = match.group(1)
    known = {
        b"544e": b"78697465726d",      # TN  = "xterm"
        b"524742": b"382f382f38",      # RGB = "8/8/8"
        b"436f": b"323536",            # Co  = "256"
    }
    replies = []
    for cap in caps.split(b";"):
        if cap in known:
            replies.append(cap + b"=" + known[cap])
    if not replies:
        return b"\x1bP0+r\x1b\\"
    return b"\x1bP1+r" + b";".join(replies) + b"\x1b\\"


def _osc_color_reply(match: re.Match) -> bytes:
    # OSC 10/11 ; ? ST  →  OSC 10/11 ; rgb:… ST  (fg white, bg black)
    num = match.group(1)
    color = b"ffff/ffff/ffff" if num == b"10" else b"0000/0000/0000"
    return b"\x1b]" + num + b";rgb:" + color + b"\x07"


def _osc_palette_reply(match: re.Match) -> bytes:
    # OSC 4 ; n ; ? ST  →  OSC 4 ; n ; rgb:… ST
    return b"\x1b]4;" + match.group(1) + b";rgb:8080/8080/8080\x07"


# (name, regex, reply-builder). Patterns are UNANCHORED: the engine matches
# them with re.match at the front of the scan buffer, and uses re.search to
# find the earliest query anywhere in it (queries arrive mid-read, after
# ordinary output). The engine keeps a tail window so split queries still
# match.
QUERY_RULES = [
    ("DECRQM", re.compile(rb"\x1b\[\?([0-9;]+)\$p"), _dec_rqm_reply),
    ("DA1", re.compile(rb"\x1b\[(?:0)?c"), lambda m: b"\x1b[?62;22c"),
    ("DSR-cursor", re.compile(rb"\x1b\[6n"), lambda m: b"\x1b[1;1R"),
    ("DSR-status", re.compile(rb"\x1b\[5n"), lambda m: b"\x1b[0n"),
    ("XTGETTCAP", re.compile(rb"\x1bP\+q([0-9a-fA-F;]*)\x1b\\"), _xtgettcap_reply),
    ("OSC-color", re.compile(rb"\x1b\](10|11);\?\x07"), _osc_color_reply),
    ("OSC-color-ST", re.compile(rb"\x1b\](10|11);\?\x1b\\"), _osc_color_reply),
    ("OSC-palette", re.compile(rb"\x1b\]4;([0-9]+);\?\x07"), _osc_palette_reply),
    ("OSC-palette-ST", re.compile(rb"\x1b\]4;([0-9]+);\?\x1b\\"), _osc_palette_reply),
    ("iterm2-caps", re.compile(rb"\x1b\]1337;Capabilities\x1b\\"), lambda m: b"\x1b]1337;Capabilities=\x1b\\"),
    ("text-area", re.compile(rb"\x1b\[14t"), lambda m: f"\x1b[4;{ROWS * 12};{COLS * 6}t".encode()),
    ("win-size", re.compile(rb"\x1b\[18t"), lambda m: f"\x1b[8;{ROWS};{COLS}t".encode()),
    ("XTVERSION", re.compile(rb"\x1b\[>[0-9;]*q"), lambda m: b"\x1bP>|xterm(400)\x1b\\"),
    ("secondary-DA", re.compile(rb"\x1b\[>c"), lambda m: b"\x1b[>41;400;0c"),
    ("kitty-query", re.compile(rb"\x1b_Gi=([0-9]+)[,;][^\x1b]*\x1b\\"), lambda m: b"\x1b_Gi=" + m.group(1) + b";OK\x1b\\"),
]

# The longest query prefix we must keep to catch a split query (XTGETTCAP can
# be long; 256 bytes is generous).
SCAN_TAIL = 256


class QueryReplier:
    """Scans the CLI's output for terminal queries and writes replies back."""

    def __init__(self, master_fd: int):
        self.master_fd = master_fd
        self.buf = b""
        self.replied = 0

    def feed(self, data: bytes) -> None:
        self.buf += data
        while True:
            for name, pattern, builder in QUERY_RULES:
                m = pattern.match(self.buf)  # match() anchors at the front
                if m:
                    reply = builder(m)
                    os.write(self.master_fd, reply)
                    self.replied += 1
                    self.buf = self.buf[m.end():]
                    break
            else:
                # No query at the front: find the earliest query anywhere and
                # drop everything before it (it is ordinary output, not a
                # query). search() is unanchored, so this works mid-buffer.
                earliest = None
                for name, pattern, builder in QUERY_RULES:
                    m = pattern.search(self.buf)
                    if m and (earliest is None or m.start() < earliest[0]):
                        earliest = (m.start(), m.end())
                if earliest is None:
                    if len(self.buf) > SCAN_TAIL:
                        self.buf = self.buf[-SCAN_TAIL:]
                    return
                self.buf = self.buf[earliest[0]:]
                continue


# ── The capture itself ──────────────────────────────────────────────────────

def capture(cli: str, variant: str, seconds: int, cwd: str) -> dict:
    """Run one capture; return the fixture dict (or None on skip)."""
    cli_path = shutil.which(cli)
    if cli_path is None:
        log(f"SKIP {cli}-{variant}: {cli} not on PATH")
        return None

    master, slave = os.openpty()
    set_pty_size(slave, ROWS, COLS)

    env = dict(os.environ)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"

    if variant == "login-shell":
        shell = os.environ.get("SHELL") or "/bin/zsh"
        cmd = [shell, "-l", "-i"]
    else:
        cmd = [cli_path]

    started = time.time()
    proc = subprocess.Popen(
        cmd,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        cwd=cwd,
        env=env,
        start_new_session=True,  # macOS has no setsid(1); this is setsid(2)
        close_fds=True,
    )
    os.close(slave)

    replier = QueryReplier(master) if variant == "query-reply" else None
    chunks = []  # [{b64, tMs}] — RAW read boundaries preserved
    raw = b""
    exit_code = None

    if variant == "login-shell":
        # Let the shell print its prompt, then type the command.
        time.sleep(1.2)
        os.write(master, f"{cli_path}\r".encode())

    deadline = time.time() + seconds
    try:
        while time.time() < deadline:
            if proc.poll() is not None:
                exit_code = proc.returncode
                break
            r, _, _ = select.select([master], [], [], 0.2)
            if not r:
                continue
            try:
                data = os.read(master, 1024)  # macOS PTY reads cap at 1024
            except OSError:
                break
            if not data:
                break
            raw += data
            chunks.append({"b64": base64.b64encode(data).decode("ascii"), "tMs": int((time.time() - started) * 1000)})
            if replier is not None:
                replier.feed(data)
    finally:
        # Tear down the whole tree (the CLI may have spawned children).
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
        time.sleep(0.3)
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        # Drain whatever arrived during teardown.
        end = time.time() + 1.0
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.1)
            if not r:
                continue
            try:
                data = os.read(master, 1024)
            except OSError:
                break
            if not data:
                break
            raw += data
            chunks.append({"b64": base64.b64encode(data).decode("ascii"), "tMs": int((time.time() - started) * 1000)})
        os.close(master)
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass

    # Secret hygiene: refuse to save a fixture that echoes a credential.
    for secret in secret_values():
        if secret and secret.encode() in raw:
            log(f"REFUSED {cli}-{variant}: the captured stream contains a credential value — not saved")
            return None

    fixture = {
        "format": "chatoss-cli-boot-stream-v1",
        "cli": cli,
        "cliVersion": cli_version(cli),
        "variant": variant,
        "capturedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "captureDurationMs": int((time.time() - started) * 1000),
        "cols": COLS,
        "rows": ROWS,
        "command": " ".join(cmd),
        "cwd": cwd,
        "shell": os.environ.get("SHELL") if variant == "login-shell" else None,
        "authPresent": auth_present(cli),
        "exitCode": exit_code,
        "queryRepliesSent": replier.replied if replier is not None else 0,
        "notes": {
            "direct": "CLI exec'd straight into the PTY (what `chatoss launch` does after the launcher banner).",
            "login-shell": "CLI typed into an interactive login shell; the capture includes the shell's own boot output.",
            "query-reply": "Direct exec with terminal mode queries (DECRQM, DA1, DSR, XTGETTCAP, OSC probes, XTVERSION, Kitty) answered like a real terminal.",
            "trust-dialog": "CLI run in a FRESH untrusted directory to capture the folder-trust dialog path — whatever the CLI actually shows first there (e.g. codex 0.149.1 shows its update banner before the trust prompt).",
        }[variant],
        "chunks": chunks,
    }
    return fixture


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("clis", nargs="*", default=SUPPORTED_CLIS, help="CLIs to capture (default: all supported)")
    parser.add_argument("--seconds", type=int, default=DEFAULT_SECONDS, help="capture duration per variant")
    parser.add_argument("--variants", default=",".join(DEFAULT_VARIANTS), help="comma-separated variants")
    parser.add_argument("--fixtures-dir", default=FIXTURES_DIR, help="output directory")
    args = parser.parse_args()

    variants = [v.strip() for v in args.variants.split(",") if v.strip()]
    os.makedirs(args.fixtures_dir, exist_ok=True)

    saved, skipped = [], []
    for cli in args.clis:
        if cli not in SUPPORTED_CLIS:
            log(f"SKIP {cli}: not a supported CLI ({', '.join(SUPPORTED_CLIS)})")
            skipped.append(cli)
            continue
        if shutil.which(cli) is None:
            log(f"SKIP {cli}: not installed on this machine")
            skipped.append(cli)
            continue
        for variant in variants:
            if variant == "trust-dialog" and cli not in TRUST_DIALOG_CLIS:
                log(f"SKIP {cli}-{variant}: {cli} has no trust dialog")
                continue
            cwd = tempfile.mkdtemp(prefix=f"chatoss-capture-{cli}-") if variant == "trust-dialog" else REPO_ROOT
            log(f"capturing {cli}-{variant} ({args.seconds}s, cwd={cwd})…")
            fixture = capture(cli, variant, args.seconds, cwd)
            if fixture is None:
                skipped.append(f"{cli}-{variant}")
                continue
            path = os.path.join(args.fixtures_dir, f"{cli}-{variant}.json")
            with open(path, "w") as f:
                json.dump(fixture, f, indent=2)
                f.write("\n")
            nbytes = sum(len(c["b64"]) * 3 // 4 for c in fixture["chunks"])
            log(f"  saved {path} — {len(fixture['chunks'])} chunks, ~{nbytes} bytes, "
                f"v{fixture['cliVersion']}, {fixture['queryRepliesSent']} query replies sent")
            saved.append(f"{cli}-{variant}")

    print()
    print(f"capture-cli-boot: {len(saved)} fixture(s) saved to {args.fixtures_dir}")
    if skipped:
        print(f"capture-cli-boot: skipped: {', '.join(skipped)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

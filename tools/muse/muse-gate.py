#!/usr/bin/python3 -I
"""muse's gate: the only code that holds Muse's key (README.md).

Runs on the host as the owner's user, in muse's own process for `muse ask`,
`muse probe` and `muse qualify`, or as a local proxy (`muse-gate.py serve`) for
a harness that can't hold the key (step 2: a box reaches it on a unix socket,
as codex-box's boxes reach egress-proxy.py). Either way, for every request it

  - allows only GET models, POST chat/completions and POST responses, on the
    configured base URL's one host: TLS by name on port 443 (no IP literal, no
    plain HTTP), the name resolved here to IPv4 addresses that must all be
    public (egress-proxy.py's rules), then connected to that checked address;
  - adds the key itself (the client's own Authorization is never forwarded);
  - forces streaming (RunPod's proxy cuts a connection that sends nothing for
    100 s) and reassembles the answer unless the client asked for a stream;
  - caps the request's size and the answer's tokens to the job's and the day's
    budgets, and refuses once they are spent;
  - scans what leaves for secrets (private keys, common token shapes, long
    random values assigned to secret-like names, its own key) and for paths and
    names closed to Muse, and refuses the request saying what kind of thing
    matched and where, never the thing itself;
  - logs one line per call: time, job, tokens, latency, outcome, and the
    SHA-256 and length of the bodies; never a body, never a header.

Standard library only. Usage (the proxy):
  muse-gate.py serve --job NAME (--socket PATH | --port N)
"""

import argparse
import base64
import binascii
import fcntl
import fnmatch
import hashlib
import http.client
import http.server
import importlib.util
import json
import math
import os
import re
import signal
import socket
import socketserver
import ssl
import stat
import sys
import threading
import time
import tomllib
import urllib.parse

sys.dont_write_bytecode = True
TOOL = os.path.dirname(os.path.realpath(__file__))
CODEX_BOX = os.path.join(os.path.dirname(TOOL), "codex-box")
for _path in (TOOL, CODEX_BOX):
    if _path not in sys.path:
        sys.path.insert(0, _path)

import codexbox as cb  # noqa: E402  (shown, write_private, ensure_dir, SECRET_NAMES)


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


egress = _load("codex_box_egress", os.path.join(CODEX_BOX, "egress-proxy.py"))  # HOST_RE, public_v4

HOME = os.path.expanduser("~")
CLOSED_PROJECTS = ("evoplayground", "omv-prototype")
# This repository itself (/opt/project, public on GitHub), allowed like a project by its
# name in [privacy] projects: its tracked files outside projects/, never the folder
# projects/genie-local (README.md, "genie-local").
GENIE_LOCAL = "genie-local"
ENDPOINTS = {"models": "GET", "chat/completions": "POST", "responses": "POST"}
JOB_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$")
LOG_CAP = 32 << 20

# exit codes of muse (README.md); the proxy answers with the HTTP status beside each
EXIT = {"failed": 1, "usage": 2, "refused": 65, "pod_down": 69, "dropped": 69, "timeout": 70, "budget": 75, "auth": 77, "config": 78}
HTTP_STATUS = {"failed": 502, "usage": 400, "refused": 403, "pod_down": 502, "dropped": 502, "timeout": 504, "budget": 429, "auth": 502, "config": 500}

DEFAULTS = {
    "endpoint": {"base_url": "", "model": "", "wire_api": "chat"},
    "timeouts": {"connect": 10, "first_byte": 90, "idle": 120, "request": 900, "health": 5, "retry_waits": [1, 3]},
    "limits": {
        "max_request_bytes": 8 << 20,
        "max_response_bytes": 16 << 20,
        "max_output_tokens": 16000,
        "min_output_tokens": 16000,
        "max_images": 4,
        "max_image_bytes": 5 << 20,
        "max_image_side": 1568,
        "max_file_bytes": 512 << 10,
    },
    "budget": {"job_tokens": 500_000, "job_seconds": 3600, "day_tokens": 5_000_000},
    "privacy": {"projects": [], "deny": []},
}

TEMPLATE = """\
# muse's settings (tools/muse/README.md). Outside every repository; the key is
# not here but in its own file beside this one, `key` (one line, mode 600),
# which only the gate reads: `muse config key` writes it from stdin.

[endpoint]
# The pod's OpenAI-compatible address, with its /v1, e.g.
# "https://<pod-id>-8000.proxy.runpod.net/v1". TLS by name on port 443 only.
base_url = ""
# The model's name as the pod serves it (`muse probe` lists them).
model = ""
# "chat" (POST /v1/chat/completions) or "responses" (POST /v1/responses).
wire_api = "chat"

[timeouts]
# seconds
connect = 10
first_byte = 90
idle = 120
request = 900
health = 5
retry_waits = [1, 3]

[limits]
max_request_bytes = 8388608
max_response_bytes = 16777216
# the answer's cap when a request names none
max_output_tokens = 16000
# the least room muse's own requests (probe, qualify) and that default leave an
# answer: a reasoning model can think for thousands of tokens before it answers
min_output_tokens = 16000
max_images = 4
max_image_bytes = 5242880
max_image_side = 1568
max_file_bytes = 524288

[budget]
# per job (a `--job` name, or one per command), and per UTC day for all jobs
job_tokens = 500000
job_seconds = 3600
day_tokens = 5000000

[privacy]
# Folders under /opt/project/projects whose files `muse ask --file` may send
# and `muse run` may open. "*" covers current and future eligible folders.
# Separately, "genie-local" is the
# repository /opt/project itself (its tracked files outside projects/), never
# a folder of that name under projects/. evoplayground and omv-prototype are
# refused in code whatever this says.
projects = []
# Extra names or file patterns never to send, added to the list in code
# (which this can't shorten), e.g. ["customer-x", "*.sqlite"].
deny = []
"""


class GateError(Exception):
    """A request the gate didn't carry out; kind is one of EXIT's keys."""

    def __init__(self, kind, message, status=None):
        super().__init__(message)
        self.kind = kind
        self.status = status

    @property
    def exit_code(self):
        return EXIT.get(self.kind, 1)


def config_dir():
    return os.environ.get("MUSE_CONFIG_DIR") or os.path.join(HOME, ".config", "muse")


def state_dir():
    return os.environ.get("MUSE_STATE_DIR") or os.path.join(HOME, ".local", "state", "muse")


def projects_root():
    return os.environ.get("MUSE_PROJECTS_ROOT") or "/opt/project/projects"


def genie_local_root():
    """The repository the name genie-local means: /opt/project. MUSE_GENIE_LOCAL_ROOT moves it
    for the tests alone: honoured only with their marker MUSE_TEST_LOOPBACK=1, never in the
    projects root (a folder there is a project's, by its own name) nor with a closed component
    in its path, given or real (links resolved); else a refusal."""
    root = os.environ.get("MUSE_GENIE_LOCAL_ROOT")
    if not root:
        return "/opt/project"
    shown = cb.shown(root, 200)
    if not loopback_ok():
        raise GateError("usage", f"MUSE_GENIE_LOCAL_ROOT ({shown}) is the tests' only, with their MUSE_TEST_LOOPBACK=1: unset it ({GENIE_LOCAL} is /opt/project)")
    real, top = os.path.realpath(root), os.path.realpath(projects_root())
    if real == top or real.startswith(top + "/"):
        raise GateError("usage", f"MUSE_GENIE_LOCAL_ROOT ({shown}) is in the projects root ({top}): a folder there is a project's, never {GENIE_LOCAL}")
    for path in (os.path.abspath(root), real):
        reason = denied_components(path.split("/"))
        if reason:
            raise GateError("usage", f"MUSE_GENIE_LOCAL_ROOT ({shown}) is {reason}, never {GENIE_LOCAL}")
    return root


def config_path():
    return os.path.join(config_dir(), "config.toml")


def key_path():
    return os.path.join(config_dir(), "key")


def loopback_ok():
    """Tests and the mock pod only: plain HTTP to 127.0.0.1 (never set in a real run)."""
    return os.environ.get("MUSE_TEST_LOOPBACK") == "1"


def now_utc():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ---------------------------------------------------------------- the settings


def parse_base(url):
    """(scheme, host, port, path) of a base URL the gate may talk to, or a GateError."""
    if not isinstance(url, str) or not url:
        raise GateError("config", f"no base_url in {config_path()} yet (the pod's address, with its /v1)")
    parts = urllib.parse.urlsplit(url)
    if parts.username or parts.password or parts.query or parts.fragment:
        raise GateError("config", "base_url: no user, password, query or fragment")
    host = (parts.hostname or "").lower().rstrip(".")
    try:
        port = parts.port
    except ValueError:
        raise GateError("config", "base_url: bad port")
    path = parts.path.rstrip("/") or ""
    if not re.match(r"^(/[A-Za-z0-9._~-]+)*$", path):
        raise GateError("config", "base_url: the path must be plain, like /v1")
    if parts.scheme == "http" and host == "127.0.0.1" and loopback_ok():
        if not port:
            raise GateError("config", "base_url: a loopback test address needs its port")
        return "http", host, port, path
    if parts.scheme != "https":
        raise GateError("config", "base_url must be https:// (TLS by name; plain HTTP would show the key and the data)")
    if host.startswith("[") or egress.IPV4_RE.match(host) or ":" in host or not egress.HOST_RE.match(host):
        raise GateError("config", "base_url must name a host (no IP address)")
    if port not in (None, 443):
        raise GateError("config", "base_url: port 443 only")
    return "https", host, 443, path


def load_config(required=True):
    """The settings, checked, with defaults filled in. Never reads the key."""
    path = config_path()
    data = {}
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        if required:
            raise GateError("config", f"no settings: {path} (run `muse config init`)")
        fd = None
    except OSError as error:
        raise GateError("config", f"{path}: {error.strerror}")
    if fd is not None:
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
                raise GateError("config", f"{path} is not a file of this user")
            if st.st_mode & 0o022:
                raise GateError("config", f"{path} can be changed by others (mode {st.st_mode & 0o777:o}): chmod 600 it")
            try:
                data = tomllib.loads(f.read(1 << 20).decode("utf-8"))
            except (UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
                raise GateError("config", f"{path}: {cb.shown(str(error), 200)}")
    cfg = {}
    for section, defaults in DEFAULTS.items():
        given = data.get(section, {})
        if not isinstance(given, dict):
            raise GateError("config", f"[{section}] must be a table")
        unknown = set(given) - set(defaults)
        if unknown:
            raise GateError("config", f"[{section}]: unknown setting {cb.shown(sorted(unknown)[0], 40)}")
        merged = dict(defaults)
        for key, value in given.items():
            want = type(defaults[key])
            if want is int and isinstance(value, float) and section == "timeouts":
                pass
            elif want is int and (not isinstance(value, int) or isinstance(value, bool)):
                raise GateError("config", f"[{section}] {key} must be a number")
            elif want is not int and not isinstance(value, want):
                raise GateError("config", f"[{section}] {key} must be a {want.__name__}")
            merged[key] = value
        cfg[section] = merged
    unknown = set(data) - set(DEFAULTS)
    if unknown:
        raise GateError("config", f"unknown section [{cb.shown(sorted(unknown)[0], 40)}]")
    endpoint = cfg["endpoint"]
    if endpoint["wire_api"] not in ("chat", "responses"):
        raise GateError("config", 'wire_api: "chat" or "responses"')
    if endpoint["model"] and not MODEL_RE.match(endpoint["model"]):
        raise GateError("config", "model: letters, digits and . _ : / @ + - only")
    for key, value in list(cfg["timeouts"].items()) + list(cfg["limits"].items()) + list(cfg["budget"].items()):
        if key == "retry_waits":
            if len(value) > 5 or not all(isinstance(v, (int, float)) and 0 <= v <= 60 for v in value):
                raise GateError("config", "retry_waits: up to 5 waits of 0 to 60 s")
        elif not isinstance(value, (int, float)) or value <= 0:
            raise GateError("config", f"{key} must be above 0")
    projects = cfg["privacy"]["projects"]
    for name in projects:
        if name == "*":
            continue
        if not isinstance(name, str) or not NAME_RE.match(name):
            raise GateError("config", f"projects: {cb.shown(str(name), 40)} is not a project folder's name")
        if name in CLOSED_PROJECTS:
            raise GateError("config", f"projects: {name} is closed to Muse (in code; no setting opens it)")
    for entry in cfg["privacy"]["deny"]:
        if not isinstance(entry, str) or not entry.strip() or len(entry) > 100 or "/" in entry:
            raise GateError("config", "deny: names or file patterns (no /), up to 100 characters each")
    if "*" in projects:
        # Resolve at load time so every consumer sees concrete names. The parent
        # repository needs its own explicit entry, even with a same-named clone.
        try:
            with os.scandir(projects_root()) as entries:
                folders = sorted(e.name for e in entries if NAME_RE.fullmatch(e.name)
                                 and e.name != GENIE_LOCAL and e.is_dir(follow_symlinks=False)
                                 and not denied_components([e.name], cfg["privacy"]["deny"]))
        except OSError as error:
            raise GateError("config", f"cannot list Muse projects: {error.strerror}") from error
        explicit = [name for name in projects if name != "*"]
        cfg["privacy"]["projects"] = list(dict.fromkeys(explicit + folders))
    return cfg


def write_template(force=False):
    folder = config_dir()
    cb.ensure_dir(folder, 0o700)
    path = config_path()
    if os.path.lexists(path) and not force:
        raise GateError("usage", f"{path} exists (--force writes the template over it)")
    cb.write_private(path, TEMPLATE.encode())
    return path


# ---------------------------------------------------------------- the key


def key_status():
    """Whether the key file is there and safe, from lstat only: it is never opened here."""
    path = key_path()
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return {"path": path, "set": False, "mode": None, "ok": False, "problem": "not set"}
    mode = st.st_mode & 0o777
    problem = None
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        problem = "not a plain file"
    elif st.st_uid != os.getuid():
        problem = "not this user's file"
    elif mode & 0o077:
        problem = f"readable or writable by others (mode {mode:o}): chmod 600 {path}"
    elif st.st_size == 0:
        problem = "empty"
    folder = folder_problem()
    if folder and not problem:
        problem = folder
    return {"path": path, "set": st.st_size > 0, "mode": f"{mode:o}", "ok": problem is None, "problem": problem}


def folder_problem():
    try:
        st = os.lstat(config_dir())
    except FileNotFoundError:
        return "no settings folder"
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        return f"{config_dir()} is not a folder of this user"
    if st.st_mode & 0o022:
        return f"{config_dir()} can be changed by others: chmod 700 it"
    return None


def read_key():
    status = key_status()
    if not status["ok"]:
        raise GateError("config", f"the key ({status['path']}): {status['problem']}")
    fd = os.open(status["path"], os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o077 or st.st_uid != os.getuid():
            raise GateError("config", "the key file changed while being read")
        data = f.read(4097)
    text = data.decode("ascii", "replace").strip()
    if len(data) > 4096 or len(text) < 8 or not re.match(r"^[\x21-\x7e]+$", text):
        raise GateError("config", "the key file must hold one line: the key (printable, no spaces)")
    return text


def store_key(text):
    text = (text or "").strip()
    if len(text) < 8 or len(text) > 4096 or not re.match(r"^[\x21-\x7e]+$", text):
        raise GateError("usage", "a key is one line of printable characters, no spaces (8 or more)")
    cb.ensure_dir(config_dir(), 0o700)
    cb.write_private(key_path(), (text + "\n").encode())
    return key_path()


# ---------------------------------------------------------------- what may leave


SECRET_PATTERNS = [
    # (what it is, the pattern, whether the match must mix lower, upper and digits)
    ("a private key block", re.compile(r"-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----"), False),
    ("a GitHub token", re.compile(r"(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})"), False),
    ("an Anthropic key", re.compile(r"(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}"), False),
    ("an OpenAI key", re.compile(r"(?<![A-Za-z0-9_-])sk-(?:(?:proj|svcacct|admin)-)?[A-Za-z0-9_-]{32,}"), True),
    ("an AWS access key", re.compile(r"(?<![A-Z0-9])(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|ANPA|ANVA|APKA)[A-Z0-9]{16}(?![A-Z0-9])"), False),
    ("an AWS secret key", re.compile(r"(?i)aws.{0,20}?secret.{0,20}?['\"]?\s*[:=]\s*['\"]?[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])"), False),
    ("a JSON web token", re.compile(r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"), False),
    ("a Slack token", re.compile(r"(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}"), False),
    ("a Google API key", re.compile(r"(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}"), False),
    ("a Stripe key", re.compile(r"(?<![A-Za-z0-9])(?:sk|rk)_live_[0-9A-Za-z]{20,}"), False),
    ("a Hugging Face token", re.compile(r"(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}"), False),
    ("an npm token", re.compile(r"(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}"), False),
    ("a bearer token", re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{24,}"), True),
]
URL_PASSWORD = re.compile(r"(?i)\b[a-z][a-z0-9+.-]{1,20}://[^\s:/@'\"<>]{1,64}:([^\s@/'\"<>]{3,128})@[A-Za-z0-9.\[-]")
ASSIGNMENT = re.compile(r"([A-Za-z][A-Za-z0-9_.-]{0,60})['\"]?\s*(?:=|:|=>)\s*['\"`]?([A-Za-z0-9+/_\-.~]{20,}={0,2})")
SECRET_WORDS = {"secret", "secrets", "token", "password", "passwd", "pwd", "pass", "passphrase", "credential", "credentials", "apikey", "auth", "authorization"}
KEY_QUALIFIERS = {"api", "access", "private", "secret", "signing", "encryption", "master", "auth", "app", "service", "client"}
PLACEHOLDER = re.compile(r"(?i)x{4}|^your|example|placeholder|changeme|redacted|dummy|<|\$\{|process\.env|environ")
DOTTED_NAME = re.compile(r"^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$")
DATA_URL = re.compile(r"data:([a-z]+/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)")
PATH_TOKEN = re.compile(r"(?:~|\.{1,2})?/?(?:[A-Za-z0-9_@+.-]+/)+[A-Za-z0-9_@+.-]*")
CLOSED_NAMES = re.compile(r"(?i)(?<![A-Za-z0-9])(?:evoplayground|omv[-_]?prototype)(?![A-Za-z0-9])")

# A path component closed to Muse (files by their real path; bodies by path-like text).
DENY_COMPONENTS = [
    (re.compile(r"^\.env"), "an .env file"),
    (re.compile(r"^client_secret"), "a client secret file"),
    (re.compile(r"\.pem$"), "a certificate or key file (.pem)"),
    (re.compile(r"\.key$"), "a key file (.key)"),
    (re.compile(r"^id_"), "an ssh key (id_*)"),
    (re.compile(r"^(\.npmrc|\.netrc|\.pgpass|auth\.json)$"), "a credentials file"),
    (re.compile(r"^\.?credentials"), "a credentials file"),
    (re.compile(r"\.(p12|pfx|keystore|jks)$"), "a key store"),
]
# In bodies, id_* only as an ssh key's name (code has files like id_map.ts).
BODY_ID = re.compile(r"^id_(rsa|dsa|ecdsa|ed25519)(_sk)?(\.pub)?$")
# Folders closed to Muse wherever they are (consecutive path components).
DENY_FOLDERS = [
    ((".config", "muse"), "the muse settings folder"),
    ((".config", "frontier-bridge"), "the frontier-bridge settings folder"),
    ((".ssh",), "an .ssh folder"),
    ((".gnupg",), "a .gnupg folder"),
    ((".aws",), "an .aws folder"),
    ((".codex",), "Codex's login folder"),
    ((".codex-box",), "codex-box's state folder"),
    ((".docker",), "Docker's settings folder"),
    ((".kube",), "a .kube folder"),
]


def entropy(text):
    counts = {}
    for ch in text:
        counts[ch] = counts.get(ch, 0) + 1
    return -sum(c / len(text) * math.log2(c / len(text)) for c in counts.values())


def mixed(text):
    return bool(re.search(r"[a-z]", text) and re.search(r"[A-Z]", text) and re.search(r"[0-9]", text))


def name_words(name):
    return [w.lower() for w in re.findall(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+", name)]


def secret_name(name):
    words = name_words(name)
    if any(w in SECRET_WORDS for w in words):
        return True
    return any(w == "key" and i > 0 and words[i - 1] in KEY_QUALIFIERS for i, w in enumerate(words))


def random_value(value):
    if len(value) < 20 or not re.search(r"[0-9]", value) or not re.search(r"[A-Za-z]", value):
        return False
    if PLACEHOLDER.search(value) or DOTTED_NAME.match(value):
        return False
    return entropy(value) >= 3.5


def denied_components(parts, extra=(), body=False, builtin=True):
    """Why a path (its components) is closed to Muse, or None. BUILTIN False: only
    config.toml's deny list (a path in genie-local's text, where mentions don't count)."""
    parts = [p for p in parts if p not in ("", ".", "..", "~")]
    for i in range(len(parts) if builtin else 0):
        for folder, reason in DENY_FOLDERS:
            if tuple(parts[i : i + len(folder)]) == folder:
                return reason
    for part in parts:
        if builtin and (part in CLOSED_PROJECTS or CLOSED_NAMES.fullmatch(part)):
            return "a project closed to Muse"
        for pattern, reason in DENY_COMPONENTS if builtin else ():
            if pattern.search(part):
                if body and reason.startswith("an ssh key") and not BODY_ID.match(part):
                    continue
                return reason
        for entry in extra:
            if fnmatch.fnmatchcase(part.lower(), entry.lower()):
                return "a name on the deny list in config.toml"
    return None


def scan_text(text, where, key=None, extra=(), found=None, mentions=True):
    """Append (what, where) for each kind of thing in TEXT that must not leave.

    MENTIONS False (genie-local's own text, README "genie-local: this repository"):
    the closed projects' names and paths to closed files or folders written in the
    text don't count; every secret shape, the gate's key and config.toml's deny
    list (names, and names in paths) count as always."""
    found = [] if found is None else found

    def hit(what):
        if (what, where) not in found:
            found.append((what, where))

    if "data:" in text:
        for match in DATA_URL.finditer(text):
            scan_data_url(match.group(1), match.group(2), where, key, extra, found, mentions)
        text = DATA_URL.sub(" ", text)
    for what, pattern, needs_mixed in SECRET_PATTERNS:
        for match in pattern.finditer(text):
            if not needs_mixed or mixed(match.group(0)):
                hit(what)
                break
    for match in URL_PASSWORD.finditer(text):
        password = match.group(1)
        if not re.match(r"^[$<{*x]|^(password|pass|secret|\*+)$", password, re.I):
            hit("a password in an address")
            break
    for match in ASSIGNMENT.finditer(text):
        if secret_name(match.group(1)) and random_value(match.group(2)):
            hit("a long random value given to a secret-like name")
            break
    if key and key in text:
        hit("the gate's own key")
    if mentions and CLOSED_NAMES.search(text):
        hit("the name of a project closed to Muse")
    names = [e for e in extra if re.match(r"^[A-Za-z0-9_-]+$", e)]
    for name in names:
        if re.search(rf"(?i)(?<![A-Za-z0-9]){re.escape(name)}(?![A-Za-z0-9])", text):
            hit("a name on the deny list in config.toml")
            break
    if "/" in text and (mentions or extra):
        for match in PATH_TOKEN.finditer(text):
            token = match.group(0)
            if "/" not in token:
                continue
            reason = denied_components(token.split("/"), extra, body=True, builtin=mentions)
            if reason:
                hit(f"a path to {reason}")
                break
    return found


def scan_data_url(mime, payload, where, key, extra, found, mentions=True):
    try:
        raw = base64.b64decode(re.sub(r"\s+", "", payload), validate=True)
    except (binascii.Error, ValueError):
        found.append(("a data URL that doesn't decode", where))
        return
    if mime.startswith("image/"):
        if raw[:8] != b"\x89PNG\r\n\x1a\n" and raw[:3] != b"\xff\xd8\xff" and raw[:6] not in (b"GIF87a", b"GIF89a") and not (raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"):
            found.append(("a data URL that says it is a picture and isn't one", where))
            return
        text = raw.decode("latin-1")
        for what, pattern, needs_mixed in SECRET_PATTERNS:
            for match in pattern.finditer(text):
                if not needs_mixed or mixed(match.group(0)):
                    found.append((f"{what} inside a picture's data", where))
                    break
        if key and key in text:
            found.append(("the gate's own key inside a picture's data", where))
        return
    scan_text(raw.decode("utf-8", "replace"), where + " (data URL)", key, extra, found, mentions)


def scan_body(body, key=None, extra=(), mentions=True):
    """Every (what, where) in a request body (parsed JSON) that must not leave
    (MENTIONS as for scan_text)."""
    found = []

    def walk(value, where):
        if isinstance(value, str):
            scan_text(value, where, key, extra, found, mentions)
        elif isinstance(value, dict):
            for k, v in value.items():
                scan_text(str(k), f"{where}.{k}" if where else str(k), key, extra, found, mentions)
                walk(v, f"{where}.{k}" if where else str(k))
        elif isinstance(value, list):
            for i, v in enumerate(value):
                walk(v, f"{where}[{i}]")

    walk(body, "")
    return found


# genie-local's own .npmrc (admin/.npmrc: npm's settings, no token) goes as it is when it holds
# nothing but plain settings: every line a comment or key=value, no key scoped to a registry's
# address (//host/:_authToken and the like), none about auth, tokens, passwords, users,
# certificates or keys (_auth, _authToken, _password, always-auth, username, email, certfile,
# keyfile, otp...), no value with an @ but a scope's (an address's user:password@ or token@,
# whatever its slashes: npm's URL parser reads https:u:p@host too), no [section], and the
# whole scan finding nothing (README, genie-local)
NPMRC_LINE = re.compile(r"^([A-Za-z0-9@_][A-Za-z0-9_.:@-]*)\s*=(.*)$")
NPMRC_AUTH = re.compile(r"(?i)auth|token|pass|secret|user|email|cert|key|otp")
NPMRC_USERINFO = re.compile(r"(?<=[^/])@")  # an @ with something before it but a / (@scope, .../@scope pass)
NPMRC_CAP = 16384


def npmrc_problem(text, extra=()):
    """Why the text of an .npmrc may not go as genie-local's (never quoting it), or None."""
    if len(text) > NPMRC_CAP:
        return f"over {NPMRC_CAP} characters, more than settings"
    for line in text.splitlines():
        line = line.strip()
        if not line or line[0] in "#;":
            continue
        if line.startswith("//") or line.split("=", 1)[0].strip().startswith("//"):
            return "a setting scoped to a registry's address (//host/:...), where npm keeps credentials"
        match = NPMRC_LINE.match(line)
        if not match:
            return "a line that is not a comment nor key=value"
        if NPMRC_AUTH.search(match.group(1)):
            return "a setting about auth, a token, a password, a user, a certificate or a key"
        if NPMRC_USERINFO.search(match.group(2).strip().strip("\"'")):
            return "a value with an @ that is not a scope's, where an address keeps a user, a password or a token (user:password@host)"
    if scan_text(text, ".npmrc", None, extra):
        return "text the gate's scan refuses"
    return None


def refusal(found):
    kinds = []
    for what, where in found:
        item = f"{what} (at {cb.shown(where, 80)})"
        if item not in kinds:
            kinds.append(item)
    more = f", and {len(kinds) - 3} more" if len(kinds) > 3 else ""
    return "refused by the gate, nothing was sent: the request holds " + "; ".join(kinds[:3]) + more


# ---------------------------------------------------------------- the budgets


class Ledger:
    """Tokens and seconds spent, per job and per UTC day, in the state folder."""

    def __init__(self, cfg):
        self.cfg = cfg["budget"]
        self.dir = state_dir()
        cb.ensure_dir(self.dir, 0o700)
        cb.ensure_dir(os.path.join(self.dir, "jobs"), 0o700)
        cb.ensure_dir(os.path.join(self.dir, "days"), 0o700)

    def _paths(self, job):
        day = time.strftime("%Y-%m-%d", time.gmtime())
        return os.path.join(self.dir, "jobs", f"{job}.json"), os.path.join(self.dir, "days", f"{day}.json")

    def _locked(self):
        fd = os.open(os.path.join(self.dir, "ledger.lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        return fd

    @staticmethod
    def _read(path):
        try:
            with open(path, "rb") as f:
                data = json.loads(f.read(65536) or b"{}")
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def spent(self, job):
        job_path, day_path = self._paths(job)
        return self._read(job_path), self._read(day_path)

    def room(self, job):
        """(tokens left for the job, for the day, seconds left for the job)."""
        spent_job, spent_day = self.spent(job)
        job_tokens = self.cfg["job_tokens"] - spent_job.get("tokens_in", 0) - spent_job.get("tokens_out", 0)
        day_tokens = self.cfg["day_tokens"] - spent_day.get("tokens_in", 0) - spent_day.get("tokens_out", 0)
        seconds = self.cfg["job_seconds"] - spent_job.get("seconds", 0)
        return job_tokens, day_tokens, seconds

    def record(self, job, tokens_in, tokens_out, seconds):
        fd = self._locked()
        try:
            for path in self._paths(job):
                data = self._read(path)
                data.setdefault("first", now_utc())
                data["last"] = now_utc()
                data["calls"] = data.get("calls", 0) + 1
                data["tokens_in"] = data.get("tokens_in", 0) + int(tokens_in)
                data["tokens_out"] = data.get("tokens_out", 0) + int(tokens_out)
                data["seconds"] = round(data.get("seconds", 0) + seconds, 3)
                cb.write_private(path, json.dumps(data).encode())
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)


def log_call(entry):
    """One line in the gate's log: sizes, hashes, tokens and times; never content."""
    folder = state_dir()
    cb.ensure_dir(folder, 0o700)
    path = os.path.join(folder, "gate.jsonl")
    line = (json.dumps({"time": now_utc(), **entry}, sort_keys=True) + "\n").encode()
    try:
        if os.path.getsize(path) + len(line) > LOG_CAP:
            os.replace(path, path + ".1")
    except FileNotFoundError:
        pass
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "ab") as f:
        f.write(line)


def digest(data):
    return {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}


# ---------------------------------------------------------------- the wire


class PinnedHTTPS(http.client.HTTPSConnection):
    """HTTPS to a host name, connected to an address the gate checked itself (no second lookup)."""

    def __init__(self, host, address, timeout):
        super().__init__(host, 443, timeout=timeout, context=ssl.create_default_context())
        self.address = address

    def connect(self):
        sock = socket.create_connection((self.address, 443), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class Stream:
    """An SSE body read as it comes, reassembled into the answer the client would have got whole."""

    def __init__(self, endpoint):
        self.endpoint = endpoint
        self.pending = b""
        self.event, self.data = None, []
        self.done = False
        self.error = None
        self.chunks = 0
        self.first_token = None
        self.usage = None
        self.out_chars = 0
        # chat
        self.meta = {}
        self.role = "assistant"
        self.content = []
        self.reasoning = []
        self.calls = {}
        self.finish = None
        # responses
        self.response = None
        self.text = []

    def feed(self, chunk, at):
        self.pending += chunk
        while b"\n" in self.pending:
            line, self.pending = self.pending.split(b"\n", 1)
            self.line(line.rstrip(b"\r").decode("utf-8", "replace"), at)

    def line(self, line, at):
        if not line:
            if self.data:
                self.dispatch("\n".join(self.data), at)
            self.event, self.data = None, []
        elif line.startswith("data:"):
            self.data.append(line[5:].lstrip(" "))
        elif line.startswith("event:"):
            self.event = line[6:].strip()

    def finish_input(self, at):
        if self.pending:
            self.line(self.pending.rstrip(b"\r").decode("utf-8", "replace"), at)
            self.pending = b""
        if self.data:
            self.dispatch("\n".join(self.data), at)
            self.data = []

    def dispatch(self, data, at):
        if data.strip() == "[DONE]":
            self.done = True
            return
        try:
            obj = json.loads(data)
        except ValueError:
            return
        if not isinstance(obj, dict):
            return
        self.chunks += 1
        if self.endpoint == "responses":
            return self.responses_event(obj, at)
        if isinstance(obj.get("error"), (dict, str)):
            self.error = obj["error"]
            return
        for key in ("id", "model", "created", "system_fingerprint"):
            if key in obj and key not in self.meta:
                self.meta[key] = obj[key]
        if isinstance(obj.get("usage"), dict):
            self.usage = obj["usage"]
        for choice in obj.get("choices") or []:
            if not isinstance(choice, dict):
                continue
            delta = choice.get("delta") or {}
            if delta.get("role"):
                self.role = delta["role"]
            for key, sink in (("content", self.content), ("reasoning_content", self.reasoning), ("reasoning", self.reasoning)):
                if isinstance(delta.get(key), str) and delta[key]:
                    sink.append(delta[key])
                    self.out_chars += len(delta[key])
                    if key == "content" and self.first_token is None:
                        self.first_token = at
            for call in delta.get("tool_calls") or []:
                if not isinstance(call, dict):
                    continue
                slot = self.calls.setdefault(call.get("index", len(self.calls)), {"id": None, "type": "function", "function": {"name": "", "arguments": ""}})
                if call.get("id"):
                    slot["id"] = call["id"]
                fn = call.get("function") or {}
                name = fn.get("name")
                if isinstance(name, str) and name and name != slot["function"]["name"]:
                    slot["function"]["name"] += name  # whole in one chunk from vLLM and OpenAI; in pieces from some servers
                if isinstance(fn.get("arguments"), str):
                    slot["function"]["arguments"] += fn["arguments"]
                    self.out_chars += len(fn["arguments"])
                if self.first_token is None:
                    self.first_token = at
            if choice.get("finish_reason"):
                self.finish = choice["finish_reason"]

    def responses_event(self, obj, at):
        kind = obj.get("type") or self.event or ""
        if kind in ("response.completed", "response.incomplete", "response.failed") and isinstance(obj.get("response"), dict):
            self.response = obj["response"]
            self.done = True
            if isinstance(self.response.get("usage"), dict):
                self.usage = self.response["usage"]
            if kind == "response.failed":
                self.error = self.response.get("error") or "response.failed"
        elif kind == "error" or (kind == "" and "error" in obj):
            self.error = obj.get("error") or obj.get("message") or "error"
        elif kind.endswith(".delta") and isinstance(obj.get("delta"), str):
            self.out_chars += len(obj["delta"])
            if kind == "response.output_text.delta":
                self.text.append(obj["delta"])
            if self.first_token is None:
                self.first_token = at

    def ended(self):
        if self.endpoint == "responses":
            return self.response is not None
        return self.done or self.finish is not None

    def assembled(self):
        if self.endpoint == "responses":
            return self.response
        message = {"role": self.role, "content": "".join(self.content) or None}
        if self.reasoning:
            message["reasoning_content"] = "".join(self.reasoning)
        if self.calls:
            message["tool_calls"] = [self.calls[i] for i in sorted(self.calls)]
        result = {
            "id": self.meta.get("id", "muse-gate"),
            "object": "chat.completion",
            "created": self.meta.get("created", int(time.time())),
            "model": self.meta.get("model"),
            "choices": [{"index": 0, "message": message, "finish_reason": self.finish}],
        }
        if self.usage:
            result["usage"] = self.usage
        return result


def usage_of(endpoint, usage):
    """(tokens in, tokens out) from a usage object, or None."""
    if not isinstance(usage, dict):
        return None
    if endpoint == "responses":
        a, b = usage.get("input_tokens"), usage.get("output_tokens")
    else:
        a, b = usage.get("prompt_tokens"), usage.get("completion_tokens")
    if isinstance(a, int) and isinstance(b, int):
        return a, b
    return None


IMAGE_DATA = re.compile(rb"data:image/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+")


def estimate_in(raw):
    """(an estimate of the tokens a request holds, its pictures): 4 bytes of text a token, 1,000 a picture."""
    images = len(IMAGE_DATA.findall(raw))
    return max(1, len(IMAGE_DATA.sub(b"", raw)) // 4 + 1000 * images), images


class Result:
    def __init__(self, **kw):
        self.__dict__.update(kw)


class Gate:
    """One configured endpoint, its key, budgets and log. All of muse's model calls go through here."""

    def __init__(self, cfg=None, context=None, mentions=True):
        self.cfg = cfg or load_config()
        self.scheme, self.host, self.port, self.base_path = parse_base(self.cfg["endpoint"]["base_url"])
        self._key = None
        self.ledger = Ledger(self.cfg)
        self.usage_in_stream = True
        # the model's context in tokens, when known (the proxy learns it from /v1/models):
        # an answer's cap is then also kept within what the request leaves of it
        self.context = context
        # False for genie-local's (muse run's gate with --allow-mentions, muse ask with only its
        # files): names and paths written in the text don't refuse; secrets always do (scan_text)
        self.mentions = mentions

    def __repr__(self):
        return f"<muse gate to {self.host}>"

    # the key is read on the first call, never before, and is never shown
    def key(self):
        if self._key is None:
            self._key = read_key()
        return self._key

    def redact(self, text):
        text = cb.shown(text, 400) if not isinstance(text, str) else text[:400]
        key = self._key
        if key:
            text = text.replace(key, "[the key]")
            for size in (12, 8):
                for i in range(0, max(0, len(key) - size) + 1):
                    if key[i : i + size] in text:
                        text = text.replace(key[i : i + size], "[part of the key]")
        return cb.shown(text, 400)

    def connection(self, timeout):
        if self.scheme == "http":
            return http.client.HTTPConnection(self.host, self.port, timeout=timeout)
        try:
            infos = socket.getaddrinfo(self.host, 443, family=socket.AF_INET, type=socket.SOCK_STREAM)
        except OSError:
            raise ConnectionError("the pod's name doesn't resolve")
        addresses = list(dict.fromkeys(info[4][0] for info in infos))
        if not addresses:
            raise ConnectionError("the pod's name has no address")
        if not all(egress.public_v4(a) for a in addresses):
            raise GateError("refused", "refused by the gate: the pod's name resolves to a private or reserved address")
        return PinnedHTTPS(self.host, addresses[0], timeout)

    def prepare(self, endpoint, body, room):
        """The body as sent: model, streaming, the answer's cap; then the scan."""
        if not isinstance(body, dict):
            raise GateError("usage", "the request body must be a JSON object")
        body = json.loads(json.dumps(body))
        if self.cfg["endpoint"]["model"]:
            body["model"] = self.cfg["endpoint"]["model"]
        elif not body.get("model"):
            raise GateError("config", "no model set in config.toml (muse probe lists what the pod serves)")
        body["stream"] = True
        if endpoint == "chat/completions":
            options = body.get("stream_options") if isinstance(body.get("stream_options"), dict) else {}
            if self.usage_in_stream:
                options["include_usage"] = True
                body["stream_options"] = options
            else:
                body.pop("stream_options", None)
        job_left, day_left, _ = room
        raw = json.dumps(body, ensure_ascii=False).encode()
        need, images = estimate_in(raw)
        if job_left - need <= 0:
            raise GateError("budget", "the job's token budget is spent (config.toml [budget] job_tokens)")
        if day_left - need <= 0:
            raise GateError("budget", "today's token budget is spent (config.toml [budget] day_tokens)")
        room_out = min(job_left - need, day_left - need)
        if room_out < 16:
            raise GateError("budget", "not enough of the job's or the day's budget left for an answer")
        # the answer's cap: what the client asked (or the default, never under the
        # floor a reasoning model needs), never past the budgets nor past what the
        # request leaves of the model's context (when known; the estimate is padded)
        if self.context:
            room_out = min(room_out, max(1024, int(self.context - need * 1.1) - 512))
        names = ("max_output_tokens",) if endpoint == "responses" else ("max_tokens", "max_completion_tokens")
        asked = [n for n in names if isinstance(body.get(n), int) and not isinstance(body.get(n), bool) and body[n] > 0]
        for name in asked:
            body[name] = min(body[name], room_out)
        if not asked:
            limits = self.cfg["limits"]
            body[names[0]] = min(max(limits["max_output_tokens"], limits["min_output_tokens"]), room_out)
        found = scan_body(body, self.key(), self.cfg["privacy"]["deny"], self.mentions)
        if found:
            error = GateError("refused", refusal(found))
            error.found = sorted({what for what, _ in found})
            raise error
        data = json.dumps(body, ensure_ascii=False).encode()
        cap = self.cfg["limits"]["max_request_bytes"]
        if len(data) > cap:
            error = GateError("refused", f"refused by the gate, nothing was sent: the request is {len(data)} bytes, over max_request_bytes ({cap})")
            error.found = ["oversize"]
            raise error
        return body, data, images

    def call(self, endpoint, body=None, job="muse", *, sink=None, auth=True, timeout=None):
        """One request to the pod. Returns a Result; raises GateError. SINK, if given,
        gets the raw stream as it comes (the proxy's pass-through)."""
        if endpoint not in ENDPOINTS:
            raise GateError("refused", f"refused by the gate: {cb.shown(endpoint, 60)} is not an endpoint muse uses")
        if not JOB_RE.match(job or ""):
            raise GateError("usage", "job: lower-case letters, digits and . _ - (up to 64)")
        method = ENDPOINTS[endpoint]
        started = time.monotonic()
        entry = {"job": job, "call": f"{method} /{endpoint}", "auth": bool(auth)}
        data, images, cap = b"", 0, None
        try:
            if method == "POST":
                room = self.ledger.room(job)
                if room[2] <= 0:
                    raise GateError("budget", "the job's time budget is spent (config.toml [budget] job_seconds)")
                try:
                    body, data, images = self.prepare(endpoint, body, room)
                except GateError as error:
                    if error.kind == "refused":
                        entry["refused"] = getattr(error, "found", ["refused"])
                    raise
                cap = next((body[n] for n in ("max_output_tokens", "max_tokens", "max_completion_tokens") if isinstance(body.get(n), int)), None)
                entry["request"] = digest(data)
                entry["cap"] = cap
                limit = min(timeout or self.cfg["timeouts"]["request"], room[2])
            else:
                if auth:
                    self.key()
                limit = timeout or self.cfg["timeouts"]["request"]
            result = self.exchange(endpoint, method, data, auth, started + limit, limit, sink, timeout)
        except GateError as error:
            entry.update({"outcome": error.kind, "ms": int((time.monotonic() - started) * 1000)})
            if error.status:
                entry["status"] = error.status
            if getattr(error, "spent", None):
                entry.update(error.spent)
                self.ledger.record(job, error.spent["tokens_in"], error.spent["tokens_out"], time.monotonic() - started)
            log_call(entry)
            raise
        seconds = time.monotonic() - started
        if method == "POST":
            counted = usage_of(endpoint, result.usage)
            estimated = counted is None
            tokens_in, tokens_out = counted or (estimate_in(data)[0], max(1, result.out_chars // 4))
            self.ledger.record(job, tokens_in, tokens_out, seconds)
        else:
            tokens_in, tokens_out, estimated = 0, 0, False
        result.tokens_in, result.tokens_out, result.estimated, result.seconds = tokens_in, tokens_out, estimated, seconds
        result.cap = cap
        entry.update({
            "outcome": "ok", "status": result.status, "tokens_in": tokens_in, "tokens_out": tokens_out, "estimated": estimated,
            "first_byte_ms": int(result.first_byte * 1000), "ms": int(seconds * 1000), "response": digest(result.raw),
            "retries": result.retries,
        })
        if result.first_token is not None:
            entry["first_token_ms"] = int(result.first_token * 1000)
        log_call(entry)
        return result

    def exchange(self, endpoint, method, data, auth, deadline, limit, sink, timeout):
        t = self.cfg["timeouts"]
        waits = list(t["retry_waits"])
        retries = 0
        path = f"{self.base_path}/{endpoint}"
        first_limit = t["first_byte"] if method == "POST" else (timeout or t["health"])
        while True:
            sent_at = time.monotonic()
            conn = None
            try:
                conn = self.connection(min(t["connect"], limit))
                headers = {"Host": self.host, "User-Agent": "muse-gate/1", "Accept": "text/event-stream" if method == "POST" else "application/json", "Connection": "close"}
                if method == "POST":
                    headers["Content-Type"] = "application/json"
                if auth:
                    headers["Authorization"] = f"Bearer {self.key()}"
                conn.connect()
                sock = conn.sock  # kept: http.client lets go of it once a response says it will close
                sock.settimeout(max(0.05, min(first_limit, deadline - time.monotonic())))
                conn.request(method, path, body=data if method == "POST" else None, headers=headers)
                response = conn.getresponse()
            except GateError:
                raise
            except (socket.timeout, TimeoutError):
                if conn:
                    conn.close()
                raise GateError("timeout", f"no answer from the pod within {min(first_limit, limit):g} s")
            except (ConnectionError, OSError, http.client.HTTPException) as error:
                if conn:
                    conn.close()
                if waits and time.monotonic() + waits[0] < deadline:
                    time.sleep(waits.pop(0))
                    retries += 1
                    continue
                raise GateError("pod_down", f"the pod doesn't answer ({self.redact(type(error).__name__ + ': ' + str(error))})")
            first_byte = time.monotonic() - sent_at
            status = response.status
            if status in (429, 502, 503, 504) or 520 <= status <= 530:
                wait = None
                if waits:
                    wait = waits[0]
                    if status == 429:
                        try:
                            wait = min(10.0, max(0.0, float(response.getheader("Retry-After"))))
                        except (TypeError, ValueError):
                            pass
                conn.close()
                if wait is not None and time.monotonic() + wait < deadline:
                    waits.pop(0)
                    time.sleep(wait)
                    retries += 1
                    continue
                raise GateError("pod_down", f"the pod is {'busy' if status == 429 else 'down or unreachable'} (HTTP {status}, after {retries} retries)", status)
            if status != 200:
                text = self.read_capped(response, conn, 65536)
                conn.close()
                message = self.error_message(text)
                if status == 400 and endpoint == "chat/completions" and self.usage_in_stream and "stream_options" in message:
                    self.usage_in_stream = False
                    body = json.loads(data)
                    body.pop("stream_options", None)
                    data = json.dumps(body, ensure_ascii=False).encode()
                    continue
                if status in (401, 403):
                    raise GateError("auth", f"the pod refused {'the key' if auth else 'a request without the key'} (HTTP {status})", status)
                raise GateError("failed", f"the pod answered HTTP {status}: {message}", status)
            if method == "GET":
                sock.settimeout(max(0.05, deadline - time.monotonic()))
                raw = self.read_capped(response, conn, 1 << 20)
                conn.close()
                try:
                    parsed = json.loads(raw)
                except ValueError:
                    raise GateError("failed", "the pod's answer is not JSON", status)
                return Result(status=status, data=parsed, raw=raw, usage=None, first_byte=first_byte, first_token=None, out_chars=0, retries=retries, chunks=0, streamed=False)
            return self.read_stream(endpoint, response, conn, sock, sent_at, first_byte, deadline, sink, retries, data)

    def read_capped(self, response, conn, cap):
        try:
            return response.read(cap)
        except (OSError, http.client.HTTPException, ValueError):
            return b""

    def error_message(self, raw):
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict):
                err = obj.get("error", obj.get("detail", obj.get("message", obj)))
                if isinstance(err, dict):
                    err = err.get("message", err)
                return self.redact(str(err))
        except ValueError:
            pass
        return self.redact(raw.decode("utf-8", "replace"))

    def read_stream(self, endpoint, response, conn, sock, sent_at, first_byte, deadline, sink, retries, data):
        idle = self.cfg["timeouts"]["idle"]
        cap = self.cfg["limits"]["max_response_bytes"]
        stream = Stream(endpoint)
        if "application/json" in (response.getheader("Content-Type") or ""):
            # a server that ignored stream: true and answered whole (probe reports it: past 100 s it would be cut)
            sock.settimeout(max(0.05, deadline - time.monotonic()))
            raw = self.read_capped(response, conn, cap)
            conn.close()
            try:
                whole = json.loads(raw)
            except ValueError:
                raise GateError("failed", "the pod's answer is neither a stream nor JSON", 200)
            if sink:
                sink(b"data: " + json.dumps(whole).encode() + b"\n\ndata: [DONE]\n\n")
            usage = whole.get("usage") if isinstance(whole, dict) else None
            text = json.dumps(whole)
            return Result(status=200, data=whole, raw=raw, usage=usage, first_byte=first_byte, first_token=first_byte, out_chars=len(text),
                          retries=retries, chunks=1, streamed=False)
        raw = bytearray()
        broke = None
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                conn.close()
                raise self.partial(GateError("timeout", f"the answer took longer than the limit ({int(deadline - sent_at)} s)"), endpoint, stream, data)
            sock.settimeout(min(idle, left))
            try:
                chunk = response.read1(65536)
            except (socket.timeout, TimeoutError):
                conn.close()
                which = f"no byte from the pod for {idle:g} s" if left > idle else f"the answer took longer than the limit ({int(deadline - sent_at)} s)"
                raise self.partial(GateError("timeout", which), endpoint, stream, data)
            except (OSError, http.client.HTTPException, ValueError) as error:
                broke = type(error).__name__
                break
            if not chunk:
                break
            raw += chunk
            if len(raw) > cap:
                conn.close()
                raise self.partial(GateError("failed", f"the answer is over max_response_bytes ({cap})"), endpoint, stream, data)
            if sink:
                sink(chunk)
            stream.feed(chunk, time.monotonic() - sent_at)
        conn.close()
        stream.finish_input(time.monotonic() - sent_at)
        if stream.error is not None:
            raise self.partial(GateError("failed", f"the pod reported an error in its answer: {self.redact(json.dumps(stream.error)[:300])}"), endpoint, stream, data)
        if not stream.ended():
            how = f" ({broke})" if broke else ""
            raise self.partial(GateError("dropped", f"the pod dropped the answer after {len(raw)} bytes{how}: no end mark"), endpoint, stream, data)
        return Result(status=200, data=stream.assembled(), raw=bytes(raw), usage=stream.usage, first_byte=first_byte, first_token=stream.first_token,
                      out_chars=stream.out_chars, retries=retries, chunks=stream.chunks, streamed=True)

    def partial(self, error, endpoint, stream, data):
        """An error after the pod started answering: what it cost still counts."""
        counted = usage_of(endpoint, stream.usage)
        tokens_in, tokens_out = counted or (estimate_in(data)[0], stream.out_chars // 4)
        error.spent = {"tokens_in": tokens_in, "tokens_out": tokens_out, "estimated": counted is None}
        return error

    def health(self):
        """GET models within the health limit: (ok, detail)."""
        try:
            result = self.call("models", job="health", timeout=self.cfg["timeouts"]["health"])
            return True, result
        except GateError as error:
            return False, error


# ---------------------------------------------------------------- the proxy (step 2)


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "muse-gate"
    sys_version = ""

    def address_string(self):
        return "client"

    def log_message(self, *args):
        pass

    def answer(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)
        self.close_connection = True

    def refuse(self, status, code, message):
        self.answer(status, {"error": {"type": "muse_gate", "code": code, "message": message}})

    def route(self):
        path = self.path.split("?", 1)[0]
        for endpoint in ENDPOINTS:
            if path in (f"/v1/{endpoint}", f"/{endpoint}"):
                return endpoint
        return None

    def do_GET(self):
        endpoint = self.route()
        if endpoint != "models":
            return self.refuse(404 if endpoint is None else 405, "not_allowed", "the gate serves GET /v1/models, POST /v1/chat/completions and POST /v1/responses only")
        self.forward(endpoint, None, False)

    def do_POST(self):
        endpoint = self.route()
        if endpoint not in ("chat/completions", "responses"):
            return self.refuse(404 if endpoint is None else 405, "not_allowed", "the gate serves GET /v1/models, POST /v1/chat/completions and POST /v1/responses only")
        if self.headers.get("Transfer-Encoding"):
            return self.refuse(411, "length_required", "send the body with a Content-Length")
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.refuse(411, "length_required", "send the body with a Content-Length")
        cap = self.server.gate.cfg["limits"]["max_request_bytes"]
        if size < 0 or size > cap:
            log_call({"job": self.server.job, "call": f"POST /{endpoint}", "outcome": "refused", "refused": ["oversize"], "request": {"bytes": size}})
            message = f"refused by the gate, nothing was sent: the request is {size} bytes, over max_request_bytes ({cap})"
            if "refused" in self.server.stop_on and not self.server.stopped:
                self.server.stopped = message
                self.server.event("stop", {"kind": "refused", "exit": EXIT["refused"], "message": message})
            return self.refuse(413, "refused_by_gate", message)
        raw = self.rfile.read(size)
        try:
            body = json.loads(raw)
        except ValueError:
            return self.refuse(400, "bad_request", "the body is not JSON")
        if not isinstance(body, dict):
            return self.refuse(400, "bad_request", "the body must be a JSON object")
        self.forward(endpoint, body, body.get("stream") is True)

    def do_CONNECT(self):
        self.refuse(405, "not_allowed", "the gate is not a tunnel")

    do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = do_CONNECT

    def forward(self, endpoint, body, streamed):
        gate = self.server.gate
        if self.server.stopped:
            return self.refuse(403, "job_stopped", f"the gate stopped this job: {self.server.stopped}")
        if not self.server.slots.acquire(blocking=False):
            return self.refuse(503, "busy", "the gate has too many requests at once")
        started = [False]

        def start():
            started[0] = True
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()

        def sink(chunk):
            if not started[0]:
                start()
            if chunk:
                self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                self.wfile.flush()

        try:
            result = gate.call(endpoint, body, self.server.job, sink=sink if streamed else None)
            if method_of(endpoint) == "POST":
                self.server.event("call", {"endpoint": endpoint, "tokens_in": result.tokens_in, "tokens_out": result.tokens_out,
                                           "estimated": result.estimated, "seconds": round(result.seconds, 2)})
            if streamed:
                if not started[0]:
                    start()
                self.wfile.write(b"0\r\n\r\n")
                self.close_connection = True
            else:
                self.answer(200, result.data)
        except GateError as error:
            message = str(error)
            if error.kind in self.server.stop_on and not self.server.stopped:
                # a job's gate: a refusal (or its budget, or the key) ends the job, not just this request
                self.server.stopped = message
                self.server.event("stop", {"kind": error.kind, "exit": error.exit_code, "message": message})
            elif not self.server.stopped:
                self.server.event("failed", {"kind": error.kind, "message": message})  # the client may retry
            if started[0]:
                event = json.dumps({"error": {"type": "muse_gate", "code": error.kind, "message": message}})
                payload = f"data: {event}\n\n".encode()
                self.wfile.write(f"{len(payload):x}\r\n".encode() + payload + b"\r\n0\r\n\r\n")
                self.close_connection = True
            else:
                code = "refused_by_gate" if error.kind == "refused" else error.kind
                status = HTTP_STATUS.get(error.kind, 502)
                if error.kind == "failed" and error.status and 400 <= error.status < 500:
                    status = error.status  # the pod's own refusal (a context too long, a bad field): not worth retrying
                self.refuse(status, code, message)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        finally:
            self.server.slots.release()


def method_of(endpoint):
    return ENDPOINTS.get(endpoint)


class TCPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class UnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def emit(kind, obj):
    """One event line on stdout for the launcher (muse run): `KIND {json}`. Never content, never the key."""
    with _emit_lock:
        print(f"{kind} {json.dumps(obj, sort_keys=True)}", flush=True)


_emit_lock = threading.Lock()
STOP_KINDS = ("refused", "budget", "auth", "config")


def health_report(gate, job):
    """GET /v1/models for a job about to start: (ok, what to tell the launcher)."""
    try:
        result = gate.call("models", job=job, timeout=max(gate.cfg["timeouts"]["health"], 10))
    except GateError as error:
        return False, {"ok": False, "kind": error.kind, "exit": error.exit_code, "message": str(error)}
    model = gate.cfg["endpoint"]["model"]
    cards = [m for m in (result.data or {}).get("data") or [] if isinstance(m, dict) and isinstance(m.get("id"), str)]
    ids = [m["id"] for m in cards]
    if not model:
        return False, {"ok": False, "kind": "config", "exit": EXIT["config"], "message": f"no model set in {config_path()} (the pod serves {', '.join(ids[:5]) or 'none'})"}
    if model not in ids:
        return False, {"ok": False, "kind": "config", "exit": EXIT["config"], "message": f"the pod doesn't serve {model} (it serves {', '.join(ids[:5]) or 'none'})"}
    length = next((m.get("max_model_len") for m in cards if m["id"] == model), None)
    return True, {"ok": True, "model": model, "max_model_len": length if isinstance(length, int) and length > 0 else None}


def job_record(job):
    """What muse run wrote for JOB (its folder's job.json, saved before the gate starts), or None:
    the job's folder is state's runs/JOB itself (no link on the way), the record a plain file of
    this user's that no one else may write (no link), and it names JOB as a muse run's."""
    folder = os.path.join(state_dir(), "runs", job)
    if os.path.realpath(folder) != os.path.join(os.path.realpath(state_dir()), "runs", job):
        return None
    try:
        fd = os.open(os.path.join(folder, "job.json"), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022:
            return None
        try:
            meta = json.loads(f.read(1 << 20))
        except ValueError:
            return None
    return meta if isinstance(meta, dict) and meta.get("id") == job and meta.get("kind") == "muse run" else None


def serve(job, port=None, socket_path=None, ready=None, health=False, stop_on=(), job_tokens=None, job_seconds=None, context=None, mentions=True):
    """The gate as a local proxy for one job, until SIGTERM or SIGINT.

    For a box's job (muse run): HEALTH checks the pod and the model first and says
    so on stdout ("health {...}"), before listening; the context it reports bounds
    every answer's cap. STOP_ON: the kinds of error that end the job: after one,
    every request is refused and "stop {...}" is printed. JOB_TOKENS and
    JOB_SECONDS replace the settings' budget for this job. MENTIONS False: a
    genie-local job's (scan_text), every request of the job scanned so; only for a
    job whose own record (job_record) says it is genie-local's, else nothing starts."""
    if not JOB_RE.match(job or ""):
        raise GateError("usage", "--job: lower-case letters, digits and . _ - (up to 64)")
    if not mentions:
        meta = job_record(job)
        if not meta or meta.get("project") != GENIE_LOCAL:
            said = f"says project {cb.shown(str(meta.get('project')), 40)}" if meta else "is not one muse run wrote"
            raise GateError("usage", f"--allow-mentions is a {GENIE_LOCAL} job's only: the record of job {job} "
                                     f"({os.path.join(state_dir(), 'runs', job, 'job.json')}) {said}; nothing was started")
    cfg = load_config()
    if job_tokens is not None:
        cfg["budget"]["job_tokens"] = job_tokens
    if job_seconds is not None:
        cfg["budget"]["job_seconds"] = job_seconds
    gate = Gate(cfg, context=context, mentions=mentions)
    gate.key()  # refuse to start without a safe key
    if health:
        ok, report = health_report(gate, job)
        emit("health", report)
        if not ok:
            return report["exit"]
        if report["max_model_len"] and not gate.context:
            gate.context = report["max_model_len"]
    if socket_path:
        old = os.umask(0o111)
        try:
            server = UnixServer(socket_path, Handler)
        finally:
            os.umask(old)
        os.chmod(socket_path, 0o666)  # a box's user connects; its folder is the launcher's to restrict
        where = socket_path
    else:
        server = TCPServer(("127.0.0.1", port or 0), Handler)
        where = f"127.0.0.1:{server.server_address[1]}"
    server.gate, server.job, server.slots = gate, job, threading.BoundedSemaphore(8)
    server.stop_on, server.stopped = tuple(stop_on), None
    server.event = (lambda kind, obj: emit(kind, obj)) if (health or stop_on) else (lambda kind, obj: None)
    stop = threading.Event()

    def stopping(*_):
        stop.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stopping)
    signal.signal(signal.SIGINT, stopping)
    print(f"muse-gate: serving {where} for job {job} (to {gate.host}){'' if mentions else '; names and paths in the text allowed (genie-local), secrets refused'}",
          file=sys.stderr, flush=True)
    if ready:
        print(f"listening {where}", flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        server.server_close()
        if socket_path:
            try:
                os.unlink(socket_path)
            except OSError:
                pass
    return 0


def main(argv=None):
    os.umask(0o077)
    parser = argparse.ArgumentParser(prog="muse-gate.py", description="muse's gate as a local proxy (README.md)")
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("serve", help="serve the OpenAI-compatible API for one job, the key added here")
    p.add_argument("--job", required=True)
    where = p.add_mutually_exclusive_group(required=True)
    where.add_argument("--port", type=int, help="on 127.0.0.1 (0: a free port, printed)")
    where.add_argument("--socket", help="on a unix socket (the box's way out, step 2)")
    p.add_argument("--health", action="store_true", help="check the pod and the model first; print `health {...}` (muse run)")
    p.add_argument("--stop-on-refusal", action="store_true", help="a refusal, the budget or the key ends the job: every request after it is refused")
    p.add_argument("--job-tokens", type=int, help="this job's token budget (instead of config.toml's)")
    p.add_argument("--job-seconds", type=int, help="this job's time budget in seconds (instead of config.toml's)")
    p.add_argument("--context", type=int, help="the model's context in tokens (default: from /v1/models with --health)")
    p.add_argument("--allow-mentions", action="store_true",
                   help="a genie-local job's (muse run): the closed projects' names and paths in the text don't refuse a request; "
                        "every secret shape, the key and config.toml's deny list still do")
    args = parser.parse_args(argv)
    if os.getuid() == 0:
        print("muse-gate: run it as the owner's user, not root", file=sys.stderr)
        return 2
    for value in (args.job_tokens, args.job_seconds, args.context):
        if value is not None and value <= 0:
            print("muse-gate: budgets and the context must be above 0", file=sys.stderr)
            return 2
    try:
        return serve(args.job, port=args.port, socket_path=args.socket, ready=True, health=args.health,
                     stop_on=STOP_KINDS if args.stop_on_refusal else (), job_tokens=args.job_tokens,
                     job_seconds=args.job_seconds, context=args.context, mentions=not args.allow_mentions)
    except GateError as error:
        print(f"muse-gate: {error}", file=sys.stderr)
        return error.exit_code


if __name__ == "__main__":
    sys.exit(main())

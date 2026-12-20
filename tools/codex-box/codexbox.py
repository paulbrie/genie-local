"""codex-box's launcher: Codex in a locked-down container (README.md).

Everything here runs on the host as the owner's user. It never runs Codex
itself (only `docker run` of the box image does), never reads the owner's
~/.codex, and treats everything that comes back from a box as hostile data:
nothing the box wrote is executed, sourced or used as git configuration here.
Programs are run with argument lists and an explicit environment, no shell.
"""

import argparse
import fcntl
import json
import os
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import tomllib

TOOL = os.path.dirname(os.path.realpath(__file__))
STATE = "/opt/project/.codex-box"
IMAGE = "codex-box:0.177.4-1"
UID = 61000
CODEX_VERSION = "0.177.4"
PROJECTS = os.path.join(TOOL, "projects.toml")
ALLOWLIST = os.path.join(TOOL, "allowlist.txt")
PROXY = os.path.join(TOOL, "egress-proxy.py")
DOCKER = "/usr/bin/docker"
GIT = "/usr/bin/git"
PYTHON = "/usr/bin/python3"
PROJECTS_ROOT = "/opt/project/projects/"

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
COMMIT_RE = re.compile(r"^[0-9a-f]{7,40}$")
MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
SIZE_RE = re.compile(r"^([0-9]{1,5})([mg])$")
TIME_RE = re.compile(r"^([0-9]{1,4})([smh]?)$")
JOB_RE = re.compile(r"^[a-z0-9-]{1,40}-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{7}-[0-9a-f]{4}$")

LOG_CAP = 64 << 20
STDERR_CAP = 8 << 20
PATCH_CAP = 128 << 20
FRAME_CAPS = {
    "patch": PATCH_CAP,
    "errors": 65536,
    "ignored": 262144,
    "special": 65536,
    "last-message": 1 << 20,
    "auth": 65536,
}

# Codex's configuration in the box, written fresh for every box. The box can
# change it while it runs (it is Codex's own file), so these are defaults that
# keep Codex from reaching for what it can't have, not a boundary.
CODEX_CONFIG = """\
# written by codex-box for this box only
approval_policy = "never"
sandbox_mode = "danger-full-access"
cli_auth_credentials_store = "file"
check_for_update_on_startup = false
web_search = "disabled"

[analytics]
enabled = false

[feedback]
enabled = false

[history]
persistence = "none"

[features]
apps = false
plugins = false
remote_plugin = false
plugin_sharing = false
browser_use = false
browser_use_external = false
browser_use_full_cdp_access = false
computer_use = false
in_app_browser = false
image_generation = false
memories = false
daemon_auto_start = false
daemon_updates = false
in_app_updates = false
skill_mcp_dependency_install = false
tool_suggest = false

[projects."/box/work"]
trust_level = "trusted"
"""


class Refused(Exception):
    """A request the launcher won't carry out (bad input, missing setup)."""


def say(*parts):
    print("codex-box:", *parts, file=sys.stderr, flush=True)


def shown(data, limit=300):
    """Bytes or text from a box or a project, safe to print or write to a listing."""
    if isinstance(data, str):
        data = data.encode("utf-8", "surrogateescape")
    out = []
    for byte in data[:limit]:
        if 0x20 <= byte < 0x7F and byte != 0x5C:
            out.append(chr(byte))
        elif byte == 0x5C:
            out.append("\\\\")
        elif byte == 0x0A:
            out.append("\\n")
        elif byte == 0x09:
            out.append("\\t")
        else:
            out.append(f"\\x{byte:02x}")
    if len(data) > limit:
        out.append("...")
    return "".join(out)


def program_env(**extra):
    """The environment of every program the launcher starts: an allowlist."""
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": os.environ.get("HOME", "/nonexistent")}
    env.update(extra)
    return env


def git_env(home):
    return program_env(
        HOME=home,
        XDG_CONFIG_HOME=home,
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL="/dev/null",
        GIT_TERMINAL_PROMPT="0",
        GIT_OPTIONAL_LOCKS="0",
        GIT_PAGER="cat",
        GIT_ADVICE="0",
    )


# -c options for every git the launcher runs: no hooks, no fsmonitor, no pager.
GIT_SAFE = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false",
    "-c", "core.pager=cat",
    "-c", "core.quotePath=true",
    "-c", "diff.external=",
    "-c", "protocol.allow=never",
    "-c", "protocol.file.allow=always",
]


def run(argv, **kw):
    kw.setdefault("env", program_env())
    kw.setdefault("stdin", subprocess.DEVNULL)
    return subprocess.run(argv, **kw)


def docker(*args, check=True, capture=True, timeout=120):
    result = run([DOCKER, *args], capture_output=capture, timeout=timeout)
    if check and result.returncode != 0:
        raise Refused(f"docker {args[0]} failed: {shown(result.stderr or b'', 400)}")
    return result


def parse_size(text, low, high, what):
    m = SIZE_RE.match(text or "")
    if not m:
        raise Refused(f"{what}: give it like 512m or 8g")
    value = int(m.group(1)) * (1 if m.group(2) == "m" else 1024)
    if not low <= value <= high:
        raise Refused(f"{what}: between {low}m and {high}m")
    return f"{value}m"


def parse_time(text):
    m = TIME_RE.match(text or "")
    if not m:
        raise Refused("--time: give it like 90m, 2h or 600s")
    seconds = int(m.group(1)) * {"": 60, "s": 1, "m": 60, "h": 3600}[m.group(2)]
    if not 10 <= seconds <= 6 * 3600:
        raise Refused("--time: between 10s and 6h")
    return seconds


def parse_cpus(text):
    try:
        value = float(text)
    except (TypeError, ValueError):
        raise Refused("--cpus: a number, like 2 or 1.5")
    if not 0.25 <= value <= max(1, (os.cpu_count() or 2) - 1):
        raise Refused("--cpus: out of range")
    return f"{value:g}"


def ensure_dir(path, mode):
    os.makedirs(path, mode=mode, exist_ok=True)
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        raise Refused(f"{path} is not a folder of this user")
    os.chmod(path, mode)


def state_dir():
    ensure_dir(STATE, 0o700)
    ensure_dir(os.path.join(STATE, "jobs"), 0o700)
    ensure_dir(os.path.join(STATE, "login"), 0o700)
    ensure_dir(os.path.join(STATE, "logs"), 0o700)
    return STATE


class Lock:
    """One box with the login at a time: two would break each other's token renewal."""

    def __init__(self, name, wait=True):
        self.path = os.path.join(state_dir(), name)
        self.wait = wait

    def __enter__(self):
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | (0 if self.wait else fcntl.LOCK_NB))
        except BlockingIOError:
            os.close(self.fd)
            raise Refused("another codex-box job or login is running")
        return self

    def __exit__(self, *exc):
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        os.close(self.fd)


def load_projects():
    with open(PROJECTS, "rb") as f:
        data = tomllib.load(f)
    projects = {}
    for name, entry in data.items():
        if not NAME_RE.match(name) or not isinstance(entry, dict):
            raise Refused(f"projects.toml: bad entry {shown(name)}")
        projects[name] = entry
    return projects


def project_config(name):
    if not NAME_RE.match(name or ""):
        raise Refused("--project: a name from projects.toml")
    projects = load_projects()
    if name not in projects:
        raise Refused(f"project {name} is not in projects.toml")
    entry = projects[name]
    repo = entry.get("repo")
    if not isinstance(repo, str) or not repo.startswith(PROJECTS_ROOT):
        raise Refused(f"{name}: repo must be under {PROJECTS_ROOT}")
    if os.path.realpath(repo) != os.path.normpath(repo) or not os.path.isdir(os.path.join(repo, ".git")):
        raise Refused(f"{name}: repo must be a plain git checkout (no links)")
    modules = entry.get("node_modules")
    if modules is not None:
        if not isinstance(modules, str) or os.path.realpath(modules) != os.path.normpath(modules):
            raise Refused(f"{name}: node_modules must be a plain folder (no links)")
        if not modules.startswith(PROJECTS_ROOT) or not os.path.isdir(modules):
            raise Refused(f"{name}: node_modules not found")
    hide = entry.get("hide", [])
    if not isinstance(hide, list) or not all(isinstance(h, str) and re.match(r"^\.?[A-Za-z0-9._-]+$", h) and h not in (".", "..") for h in hide):
        raise Refused(f"{name}: hide must list folder names inside node_modules")
    checks = entry.get("checks", [])
    if not isinstance(checks, list) or not all(isinstance(c, str) for c in checks):
        raise Refused(f"{name}: checks must be a list of commands")
    return {"name": name, "repo": repo, "node_modules": modules, "hide": hide, "checks": checks}


# ---------------------------------------------------------------- the image


def image_ok():
    result = docker("image", "inspect", "--format", "{{json .Config.Labels}}", IMAGE, check=False)
    if result.returncode != 0:
        return False
    labels = json.loads(result.stdout or b"null") or {}
    return labels.get("codex-box.codex") == CODEX_VERSION


def require_image():
    if not image_ok():
        raise Refused(f"no image {IMAGE}: run `codex-box build` first")


def history(image):
    """The local image IDs an image is built from (the legacy builder keeps each step)."""
    result = docker("history", "-q", "--no-trunc", image, check=False)
    return [i for i in result.stdout.decode().split() if i.startswith("sha256:")]


def cmd_build(args):
    old = docker("image", "inspect", "--format", "{{.Id}}", IMAGE, check=False)
    old_id = old.stdout.decode().strip() if old.returncode == 0 else None
    old_chain = history(IMAGE) if old_id else []
    say(f"building {IMAGE} (downloads Debian packages and Codex {CODEX_VERSION}; sha256 checked)")
    result = run(
        [DOCKER, "build", "--network", "host", "--pull=false", "--label", "codex-box=1", "-t", IMAGE, TOOL],
        timeout=1800,
    )
    if result.returncode != 0:
        raise Refused("the build failed")
    new = docker("image", "inspect", "--format", "{{.Id}}", IMAGE).stdout.decode().strip()
    # the fetch stage's images (the Codex archive) are cache only
    stage = docker("image", "ls", "-a", "-q", "--no-trunc", "--filter", "label=codex-box.stage=fetch").stdout.decode().split()
    for image in stage:
        docker("image", "rm", image, check=False)
    # the previous build's image and its own intermediate images, newest first
    if old_id and old_id != new:
        keep = set(history(IMAGE))
        for image in old_chain:
            if image not in keep:
                docker("image", "rm", image, check=False)
    size = docker("image", "inspect", "--format", "{{.Size}}", IMAGE).stdout.decode().strip()
    say(f"built {IMAGE} ({int(size) >> 20} MB)")


# ---------------------------------------------------------------- the box


def box_args(role, job_id, deadline, *, memory="8192m", cpus="2", pids=1024, tmp="1024m", mounts=(), env=None, interactive=False, cidfile=None, entrypoint=None):
    """`docker run` for one container of a job: the same lockdown for every role."""
    argv = [
        DOCKER, "run", "--rm", "--init",
        "--network", "none",
        "--read-only",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--user", f"{UID}:{UID}",
        "--ipc", "private",
        "--cgroupns", "private",
        "--pids-limit", str(pids),
        "--memory", memory,
        "--memory-swap", memory,
        "--oom-score-adj", "800",
        "--cpus", cpus,
        "--ulimit", "core=0",
        "--ulimit", "nofile=8192:8192",
        "--shm-size", "64m",
        "--log-driver", "none",
        "--no-healthcheck",
        "--stop-timeout", "5",
        "--hostname", "codex-box",
        "--tmpfs", f"/tmp:rw,nosuid,nodev,size={tmp},mode=1777",
        "--tmpfs", f"/home/box:rw,nosuid,nodev,size=256m,uid={UID},gid={UID},mode=0700",
        "--label", "codex-box=1",
        "--label", f"codex-box.job={job_id}",
        "--label", f"codex-box.role={role}",
        "--label", f"codex-box.deadline={int(deadline)}",
    ]
    if interactive:
        argv.append("-i")
    if cidfile:
        argv += ["--cidfile", cidfile]
    if entrypoint:
        argv += ["--entrypoint", entrypoint]
    for mount in mounts:
        argv += ["--mount", mount]
    box_env = {
        "HOME": "/home/box",
        "CODEX_HOME": "/box/codex",
        "SHELL": "/bin/bash",
        "LANG": "C.UTF-8",
        "HTTPS_PROXY": "http://127.0.0.1:3128",
        "https_proxy": "http://127.0.0.1:3128",
        "HTTP_PROXY": "http://127.0.0.1:3128",
        "http_proxy": "http://127.0.0.1:3128",
        "NO_PROXY": "localhost,127.0.0.1,::1",
        "no_proxy": "localhost,127.0.0.1,::1",
        "NEXT_TELEMETRY_DISABLED": "1",
        "NO_UPDATE_NOTIFIER": "1",
        "npm_config_update_notifier": "false",
        "npm_config_fund": "false",
        "npm_config_audit": "false",
        "npm_config_offline": "true",
        "CODEX_BOX_CONFIG": CODEX_CONFIG,
    }
    box_env.update(env or {})
    for key, value in box_env.items():
        argv += ["--env", f"{key}={value}"]
    argv.append(IMAGE)
    return argv


def volume_create(name, size):
    docker(
        "volume", "create", "--driver", "local",
        "--opt", "type=tmpfs", "--opt", "device=tmpfs",
        "--opt", f"o=size={size},uid={UID},gid={UID},mode=0700,nosuid,nodev",
        "--label", "codex-box=1", "--label", f"codex-box.volume={name}",
        name,
    )


def read_frames(data, allowed):
    """Split a box's framed output ("NAME SIZE\\n" then SIZE bytes, repeated)."""
    frames, i = {}, 0
    while i < len(data):
        end = data.find(b"\n", i, i + 64)
        if end < 0:
            raise Refused("hand-back: bad frame header")
        head = data[i:end].split(b" ")
        if len(head) != 2 or not head[1].isdigit():
            raise Refused("hand-back: bad frame header")
        name, size = head[0].decode("ascii", "replace"), int(head[1])
        if name not in allowed or name in frames or size > FRAME_CAPS.get(name, 0):
            raise Refused(f"hand-back: unexpected or oversized part {shown(name, 20)}")
        body = data[end + 1 : end + 1 + size]
        if len(body) != size:
            raise Refused("hand-back: truncated")
        frames[name] = body
        i = end + 1 + size
    return frames


def check_auth(data, account=None):
    """A box's auth.json, checked before it is kept: Codex's file login, same account."""
    if not data or len(data) > 65536:
        return None
    try:
        auth = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    tokens = auth.get("tokens") if isinstance(auth, dict) else None
    if not isinstance(tokens, dict):
        return None
    for key in ("id_token", "access_token", "refresh_token", "account_id"):
        if not isinstance(tokens.get(key), str) or not tokens[key]:
            return None
    if account is not None and tokens["account_id"] != account:
        return None
    return tokens["account_id"]


def write_private(path, data):
    tmp = f"{path}.{secrets.token_hex(4)}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def read_private(path, cap=65536):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            raise Refused(f"{path} is not a file")
        return f.read(cap + 1)


class Proxy:
    """The job's egress filter, a child process of the launcher."""

    def __init__(self, folder, log_path, also_allow=()):
        self.folder = os.path.join(folder, "egress")
        ensure_dir(self.folder, 0o711)
        self.socket = os.path.join(self.folder, "egress.sock")
        self.log = open(log_path, "ab")
        argv = [PYTHON, "-I", PROXY, "--socket", self.socket, "--allowlist", ALLOWLIST]
        for name in also_allow:
            argv += ["--also-allow", name]
        self.process = subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log,
            env=program_env(), start_new_session=True,
        )
        for _ in range(100):
            if os.path.exists(self.socket):
                return
            if self.process.poll() is not None:
                raise Refused("the egress filter did not start (see its log)")
            time.sleep(0.05)
        raise Refused("the egress filter did not start")

    def mount(self):
        return f"type=bind,src={self.folder},dst=/run/egress,readonly"

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.log.close()


def capped_copy(stream, path, cap, on_line=None):
    """Write a box's stream to a file, at most CAP bytes; read the rest to keep it flowing."""
    written = 0
    pending = b""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as out:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            if written < cap:
                part = chunk[: cap - written]
                out.write(part)
                written += len(part)
            if on_line:
                pending += chunk
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    on_line(line)
                if len(pending) > 1 << 20:
                    pending = b""
    return written


def run_capped(argv, cap, timeout, cidfile, show_stderr=False):
    """Run a box; keep at most CAP bytes of its stdout (64 KB of stderr) and stop it
    by its id if it says more or runs past TIMEOUT. Returns (exit, stdout, stderr, stopped)."""
    process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=None if show_stderr else subprocess.PIPE, env=program_env(), start_new_session=True)
    out, err, over = bytearray(), bytearray(), threading.Event()

    def pump(stream, buffer, limit, stop):
        while True:
            chunk = stream.read(65536)
            if not chunk:
                return
            room = limit - len(buffer)
            buffer += chunk[: max(room, 0)]
            if len(chunk) > room and stop:
                over.set()
                kill_cidfile(cidfile)

    threads = [threading.Thread(target=pump, args=(process.stdout, out, cap, True), daemon=True)]
    if not show_stderr:
        threads.append(threading.Thread(target=pump, args=(process.stderr, err, 65536, False), daemon=True))
    for thread in threads:
        thread.start()
    try:
        process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        over.set()
        kill_cidfile(cidfile)
        process.wait(60)
    except KeyboardInterrupt:
        kill_cidfile(cidfile)
        process.wait(60)
        raise
    for thread in threads:
        thread.join(30)
    return process.returncode, bytes(out), bytes(err), over.is_set()


def watchdog(job_id, at):
    """A detached process that tears a job down if the launcher dies first."""
    process = subprocess.Popen(
        [PYTHON, "-I", os.path.join(TOOL, "codex-box"), "_reap", "--job", job_id, "--at", str(int(at))],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env=program_env(), start_new_session=True,
    )
    return process


def remove_job_containers(job_id):
    ids = docker("ps", "-a", "-q", "--no-trunc", "--filter", "label=codex-box=1", "--filter", f"label=codex-box.job={job_id}", check=False)
    for cid in (ids.stdout or b"").decode().split():
        if re.match(r"^[0-9a-f]{64}$", cid):
            docker("kill", cid, check=False)
            docker("rm", "-f", cid, check=False)


def remove_volume(name):
    for _ in range(20):
        result = docker("volume", "rm", name, check=False)
        if result.returncode == 0 or b"no such volume" in (result.stderr or b"").lower():
            return True
        time.sleep(0.5)
    return False


def proxy_pids(folder):
    """Live egress filters of this user whose socket is under FOLDER (by their command line)."""
    pids = []
    prefix = os.path.join(folder, "").encode()
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/cmdline", "rb") as f:
                argv = f.read().split(b"\0")
            if os.stat(f"/proc/{entry}").st_uid != os.getuid():
                continue
        except OSError:
            continue
        if PROXY.encode() in argv and "--socket".encode() in argv:
            sock = argv[argv.index(b"--socket") + 1] if argv.index(b"--socket") + 1 < len(argv) else b""
            if sock.startswith(prefix):
                pids.append(int(entry))
    return pids


def remove_tree(path):
    """Remove a job's folder: the launcher's own files only (the box never wrote here)."""
    if not path.startswith(os.path.join(STATE, "")) or os.path.islink(path):
        raise Refused(f"won't remove {path}")
    if os.path.isdir(path):
        shutil.rmtree(path)


# ---------------------------------------------------------------- the copy


def resolve_commit(repo, commit, home):
    if not COMMIT_RE.match(commit or ""):
        raise Refused("--commit: a hex commit id (7 to 40 characters)")
    result = run(
        [GIT, *GIT_SAFE, "-C", repo, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{commit}^{{commit}}"],
        env=git_env(home), capture_output=True, timeout=30,
    )
    sha = result.stdout.decode().strip()
    if result.returncode != 0 or not re.match(r"^[0-9a-f]{40}$", sha):
        raise Refused(f"commit {commit} not found in {repo}")
    return sha


SECRET_NAMES = re.compile(
    r"(^|/)(\.env(\.(?!example$)[^/]*)?|\.npmrc|\.netrc|\.pgpass|auth\.json|credentials[^/]*|id_(rsa|ed25519|ecdsa|dsa)[^/]*|[^/]*\.(pem|key|p12|pfx|keystore|jks))$"
)


def make_copy(repo, sha, dest, home, depth=None, branch="codex-box", allow=None):
    """A standalone repository holding one commit and its history (DEPTH 1: the commit
    alone, as muse run takes it): no remote, no other branches or tags, no hooks, no
    link back to the repo (its objects are copied). ALLOW (muse run's, for genie-local):
    called with a tracked path SECRET_NAMES flags, once the copy is checked out; True
    lets that one file through (its caller has checked its content); None, none is."""
    old = os.umask(0o022)  # readable by the box's user through the read-only mounts
    shallow = ["--depth", str(int(depth))] if depth else []
    try:
        for argv in (
            ["init", "--quiet", "--template=", "--", dest],
            ["-C", dest, "fetch", "--quiet", *shallow, "--no-tags", "--no-write-fetch-head", "--", repo, sha],
            ["-C", dest, "checkout", "--quiet", "-b", branch, sha],
        ):
            result = run([GIT, *GIT_SAFE, *argv], env=git_env(home), capture_output=True, timeout=600)
            if result.returncode != 0:
                raise Refused(f"git {argv[0] if argv[0] != '-C' else argv[2]} failed: {shown(result.stderr, 300)}")
    finally:
        os.umask(old)
    git_dir = os.path.join(dest, ".git")
    if not os.path.isdir(git_dir) or os.path.islink(git_dir):
        raise Refused("the copy's .git is not a plain folder")
    for leftover in ("objects/info/alternates", "commondir", "gitdir", "hooks"):
        if os.path.lexists(os.path.join(git_dir, leftover)):
            raise Refused(f"the copy's .git has {leftover}: refusing")
    listed = run([GIT, *GIT_SAFE, "-C", dest, "ls-files", "-z"], env=git_env(home), capture_output=True, timeout=60)
    flagged = [p for p in listed.stdout.split(b"\0") if p and SECRET_NAMES.search(p.decode("utf-8", "replace"))]
    if allow is not None:
        flagged = [p for p in flagged if allow(p.decode("utf-8", "surrogateescape")) is not True]
    if flagged:
        raise Refused("the commit tracks files that look like secrets: " + ", ".join(shown(p, 80) for p in flagged[:10]))


def scan_node_modules(path, hide):
    """Refuse node_modules that would bring secrets or links out of it into the box."""
    problems = []
    top = os.path.realpath(path)
    for root, dirs, files in os.walk(path):
        if root == path:
            dirs[:] = [d for d in dirs if d not in hide]
        for name in files + dirs:
            full = os.path.join(root, name)
            if os.path.islink(full):
                target = os.path.realpath(full)
                if not (target == top or target.startswith(top + "/")):
                    problems.append(f"link out of node_modules: {shown(os.path.relpath(full, path), 120)}")
            elif name in files and SECRET_NAMES.search(name) and name != ".env.example":
                problems.append(f"secret-like file: {shown(os.path.relpath(full, path), 120)}")
        if len(problems) > 20:
            break
    return problems


# ---------------------------------------------------------------- the listing


RISKY = [
    (r"(^|/)package\.json$", "npm scripts and dependencies: run by npm on the host"),
    (r"(^|/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$", "lockfile: what npm install fetches and runs"),
    (r"(^|/)(\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.cjs|\.nvmrc|\.node-version|\.tool-versions)$", "package manager or runtime settings"),
    (r"(^|/)[^/]*\.config\.(js|cjs|mjs|ts|cts|mts|json)$", "a tool's config: code that tools run on the host"),
    (r"(^|/)(tsconfig[^/]*\.json|\.eslintrc[^/]*|\.babelrc[^/]*|\.swcrc|\.prettierrc[^/]*|\.browserslistrc|components\.json)$", "a tool's config"),
    (r"(^|/)(scripts|bin|\.husky|\.githooks|\.railway)/", "scripts run on the host"),
    (r"(^|/)migrations/", "database migrations: run against the host's database"),
    (r"(^|/)(Makefile|Dockerfile[^/]*|docker-compose[^/]*|compose\.ya?ml|[^/]*\.sh)$", "build or container scripts"),
    (r"(^|/)(\.github|\.gitlab|\.circleci)/|(^|/)\.gitlab-ci\.yml$", "CI workflows"),
    (r"(^|/)(\.gitattributes|\.gitmodules|\.gitignore|\.pre-commit-config\.yaml|lefthook\.ya?ml)$", "git settings: filters, submodules, hidden files"),
    (r"(^|/)(CLAUDE\.md|AGENTS\.md|\.claude/|\.codex/|\.cursor/|\.mcp\.json|\.vscode/|\.idea/|\.envrc|\.env)", "instructions or settings for agents and editors on the host"),
]


def listing(src, sha, patch_path, home):
    """Files and modes the patch changes, by git's own reading of it, in the launcher's clone."""
    index = os.path.join(home, "index")
    env = git_env(home)
    env["GIT_INDEX_FILE"] = index
    run([GIT, *GIT_SAFE, "-C", src, "read-tree", sha], env=env, check=True, capture_output=True, timeout=60)
    applied = run(
        [GIT, *GIT_SAFE, "-C", src, "apply", "--cached", "--binary", "--", patch_path],
        env=env, capture_output=True, timeout=300,
    )
    if applied.returncode != 0:
        return None, f"git apply refused the patch: {shown(applied.stderr, 600)}"
    raw = run(
        [GIT, *GIT_SAFE, "-C", src, "diff", "--cached", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", sha],
        env=env, capture_output=True, timeout=120, check=True,
    ).stdout
    numstat = run(
        [GIT, *GIT_SAFE, "-C", src, "diff", "--cached", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", sha],
        env=env, capture_output=True, timeout=120, check=True,
    ).stdout
    counts = {}
    for item in numstat.split(b"\0"):
        if item.count(b"\t") >= 2:
            added, deleted, path = item.split(b"\t", 2)
            counts[path] = (added.decode(), deleted.decode())
    entries = []
    parts = raw.split(b"\0")
    i = 0
    while i + 1 < len(parts):
        meta, path = parts[i], parts[i + 1]
        i += 2
        fields = meta.lstrip(b":").split(b" ")
        if len(fields) < 5:
            continue
        old_mode, new_mode, _old_sha, new_sha, status = (f.decode() for f in fields[:5])
        target = None
        if new_mode == "120000":
            blob = run([GIT, *GIT_SAFE, "-C", src, "cat-file", "blob", new_sha], env=env, capture_output=True, timeout=30)
            target = blob.stdout[:300]
        entries.append({"path": path, "old": old_mode, "new": new_mode, "status": status, "counts": counts.get(path, ("?", "?")), "target": target})
    return entries, None


def warnings_for(entry):
    path = entry["path"].decode("utf-8", "surrogateescape")
    found = []
    for pattern, reason in RISKY:
        if re.search(pattern, path):
            found.append(reason)
    if entry["new"] == "120000":
        found.append("a symbolic link, to " + shown(entry["target"] or b"", 200))
    if entry["new"] == "160000" or entry["old"] == "160000":
        found.append("a submodule (gitlink)")
    if entry["new"] == "100755" and entry["old"] != "100755":
        found.append("made executable")
    if entry["status"] == "T":
        found.append("its type changed")
    if shown(entry["path"], 10_000) != path:
        found.append("an unusual file name (shown escaped)")
    if entry["counts"][0] == "-":
        found.append("binary")
    return found


def write_listing(path, header, entries, error, frames):
    lines = list(header)
    if error:
        lines += ["", "THE PATCH DOES NOT APPLY to the commit: " + error]
    if entries is not None:
        warned = [(e, warnings_for(e)) for e in entries]
        risky = [(e, w) for e, w in warned if w]
        lines += ["", f"{len(entries)} file(s) changed; {len(risky)} with a warning."]
        if risky:
            lines += ["", "LOOK AT THESE before applying (they run or are trusted on the host later):"]
            for e, w in risky:
                lines.append(f"  {shown(e['path'], 300)}: " + "; ".join(w))
        lines += ["", "Files (status, old mode -> new mode, +added -deleted, path):"]
        for e, _ in warned:
            added, deleted = e["counts"]
            lines.append(f"  {e['status']} {e['old']} -> {e['new']} +{added} -{deleted} {shown(e['path'], 300)}")
    special = [s for s in frames.get("special", b"").split(b"\0") if s]
    if special:
        lines += ["", "Not handed back (pipes, sockets, devices the box made):"]
        lines += [f"  {shown(s, 300)}" for s in special[:200]]
    ignored = [s for s in frames.get("ignored", b"").split(b"\0") if s]
    if ignored:
        lines += ["", "Not handed back (ignored by .gitignore):"]
        lines += [f"  {shown(s, 300)}" for s in ignored[:200]]
    errors = frames.get("errors", b"").strip()
    if errors:
        lines += ["", "git's complaints while collecting the work:"]
        lines += [f"  {shown(line, 300)}" for line in errors.split(b"\n")[:50]]
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as f:
        f.write("\n".join(lines) + "\n")


# ---------------------------------------------------------------- commands


def new_job_id(project, sha):
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    return f"{project}-{stamp}-{sha[:7]}-{secrets.token_hex(2)}"


class Job:
    """One job's folder, filter, volume and containers, and their teardown."""

    def __init__(self, project, sha, seconds, disk, kind="run"):
        state_dir()
        self.id = new_job_id(project, sha)
        self.folder = os.path.join(STATE, "jobs", self.id)
        ensure_dir(self.folder, 0o700)
        self.volume = f"codex-box-{self.id}"
        self.deadline = time.time() + seconds + 600
        self.seconds = seconds
        self.disk = disk
        self.proxy = None
        self.holder = None
        self.reaper = None
        self.home = tempfile.mkdtemp(prefix="git-home-", dir=self.folder)
        self.meta = {"id": self.id, "project": project, "commit": sha, "kind": kind, "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        self.save()

    def save(self):
        write_private(os.path.join(self.folder, "job.json"), json.dumps(self.meta, indent=2).encode())

    def path(self, name):
        return os.path.join(self.folder, name)

    def start(self, also_allow=()):
        self.reaper = watchdog(self.id, self.deadline)
        self.proxy = Proxy(self.folder, self.path("egress.log"), also_allow)
        self.start_volume()

    def start_volume(self):
        """The job's tmpfs volume and the container that holds it between the steps."""
        volume_create(self.volume, self.disk)
        holder = box_args("hold", self.id, self.deadline, memory="64m", cpus="0.25", pids=16, tmp="1m",
                          mounts=[f"type=volume,src={self.volume},dst=/box,volume-nocopy"])
        holder.insert(2, "-d")
        holder += ["hold", str(int(self.deadline - time.time()))]
        result = run(holder, capture_output=True, timeout=60)
        if result.returncode != 0:
            raise Refused(f"the job's volume holder did not start: {shown(result.stderr, 300)}")
        self.holder = result.stdout.decode().strip()

    def seed(self, src, auth=None, env=None):
        argv = box_args("seed", self.id, self.deadline, memory="1024m", cpus="1", pids=64, interactive=auth is not None, env=env,
                        mounts=[f"type=volume,src={self.volume},dst=/box,volume-nocopy", f"type=bind,src={src},dst=/seed,readonly"])
        argv += ["seed"] + (["--auth"] if auth is not None else [])
        if auth is not None:
            result = subprocess.run(argv, input=auth, capture_output=True, timeout=600, env=program_env())
        else:
            result = run(argv, capture_output=True, timeout=600)
        if result.returncode != 0:
            raise Refused(f"seeding the job's volume failed: {shown(result.stderr, 300)}")

    def work_mounts(self, project):
        mounts = [f"type=volume,src={self.volume},dst=/box,volume-nocopy"]
        if project["node_modules"]:
            mounts.append(f"type=bind,src={project['node_modules']},dst=/box/work/node_modules,readonly")
            for name in project["hide"]:
                if os.path.isdir(os.path.join(project["node_modules"], name)):
                    mounts.append(f"type=tmpfs,dst=/box/work/node_modules/{name},tmpfs-size=536870912,tmpfs-mode=1777")
        mounts.append(self.proxy.mount())
        return mounts

    def handback(self, src, sha):
        cidfile = self.path("handback.cid")
        if os.path.lexists(cidfile):
            os.unlink(cidfile)
        argv = box_args("handback", self.id, self.deadline, memory="2048m", cpus="1", pids=64, tmp="1024m", cidfile=cidfile,
                        mounts=[f"type=volume,src={self.volume},dst=/box,volume-nocopy,readonly", f"type=bind,src={src},dst=/base,readonly"])
        argv += ["handback", sha]
        code, out, err, over = run_capped(argv, sum(FRAME_CAPS.values()) + 4096, 900, cidfile)
        self.handback_stderr = err
        if over:
            raise Refused("the hand-back is too large or too slow")
        if code != 0:
            raise Refused(f"the hand-back failed: {shown(err, 400)}")
        return read_frames(out, set(FRAME_CAPS))

    def teardown(self, keep_copy=False):
        if self.holder and re.match(r"^[0-9a-f]{64}$", self.holder):
            docker("kill", self.holder, check=False)
        remove_job_containers(self.id)
        remove_volume(self.volume)
        if self.proxy:
            self.proxy.stop()
        for name in ("egress",) + (() if keep_copy else ("src",)):
            path = self.path(name)
            if os.path.isdir(path):
                remove_tree(path)
        if os.path.isdir(self.home):
            remove_tree(self.home)
        for name in os.listdir(self.folder):
            if name.endswith(".cid") and not os.path.islink(self.path(name)):
                os.unlink(self.path(name))
        if self.reaper and self.reaper.poll() is None:
            self.reaper.terminate()


def login_account():
    path = os.path.join(STATE, "login", "auth.json")
    if not os.path.exists(path):
        return None, None
    data = read_private(path)
    return data, check_auth(data)


def cmd_login(args):
    require_image()
    with Lock("run.lock", wait=False):
        state_dir()
        folder = tempfile.mkdtemp(prefix="login-", dir=os.path.join(STATE, "logs"))
        os.chmod(folder, 0o700)
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        log_path = os.path.join(STATE, "logs", f"login-{stamp}-egress.log")
        proxy = Proxy(folder, log_path)
        deadline = time.time() + 1200
        job_id = f"login-{stamp}"
        cidfile = os.path.join(folder, "cid")
        argv = box_args("login", job_id, deadline, memory="1024m", cpus="1", pids=128, cidfile=cidfile,
                        mounts=["type=tmpfs,dst=/box,tmpfs-size=16777216,tmpfs-mode=0777", proxy.mount()])
        argv.append("login")
        say("starting Codex's device login in a box: open the link it shows, sign in, enter the code")
        try:
            try:
                code, out, _, over = run_capped(argv, 65536 + 64, 1200, cidfile, show_stderr=True)
            except KeyboardInterrupt:
                kill_cidfile(cidfile)
                raise Refused("the login was stopped")
            if over:
                raise Refused("the login took too long, or said too much")
            if code != 0:
                raise Refused(f"the login failed (exit {code}); the filter's log: {log_path}")
            frames = read_frames(out, {"auth"})
            account = check_auth(frames.get("auth"))
            if not account:
                raise Refused("the login did not produce a ChatGPT login file")
            write_private(os.path.join(STATE, "login", "auth.json"), frames["auth"])
            say(f"logged in: the box's own login is in {os.path.join(STATE, 'login')} (mode 600, never printed)")
        finally:
            kill_cidfile(cidfile)
            proxy.stop()
            remove_tree(folder)


def kill_cidfile(path):
    try:
        with open(path) as f:
            cid = f.read().strip()
    except OSError:
        return
    if re.match(r"^[0-9a-f]{64}$", cid):
        docker("kill", cid, check=False)


def progress(line):
    """One line on the terminal for Codex's commands and messages (escaped)."""
    try:
        event = json.loads(line)
    except ValueError:
        return
    item = event.get("item") if isinstance(event, dict) else None
    if event.get("type") != "item.completed" or not isinstance(item, dict):
        return
    kind = item.get("type")
    if kind == "command_execution":
        print(f"  $ {shown(str(item.get('command', '')), 120)}  [exit {shown(str(item.get('exit_code')), 8)}]", file=sys.stderr, flush=True)
    elif kind == "agent_message":
        print(f"  codex: {shown(str(item.get('text', '')), 200)}", file=sys.stderr, flush=True)
    elif kind == "file_change":
        print(f"  edited {shown(str([c.get('path') for c in item.get('changes', []) if isinstance(c, dict)]), 200)}", file=sys.stderr, flush=True)


def cmd_run(args):
    project = project_config(args.project)
    if not COMMIT_RE.match(args.commit or ""):
        raise Refused("--commit: a hex commit id (7 to 40 characters)")
    seconds = parse_time(args.time)
    memory = parse_size(args.memory, 512, 16384, "--memory")
    disk = parse_size(args.disk, 256, 8192, "--disk")
    cpus = parse_cpus(args.cpus)
    if args.model is not None and not MODEL_RE.match(args.model):
        raise Refused("--model: letters, digits and . _ : - only")
    prompt = read_prompt(args.prompt)
    require_image()
    auth, account = login_account()
    if not account:
        raise Refused("no login for the box: run `codex-box login` first")
    with Lock("run.lock", wait=False):
        home = tempfile.mkdtemp(prefix="codex-box-git-")
        try:
            sha = resolve_commit(project["repo"], args.commit, home)
        finally:
            shutil.rmtree(home)
        job = Job(project["name"], sha, seconds, disk)
        job.meta.update({"model": args.model, "memory": memory, "cpus": cpus, "time": seconds, "disk": disk})
        say(f"job {job.id}: {job.folder}")
        status = "unknown"
        try:
            src = job.path("src")
            make_copy(project["repo"], sha, src, job.home)
            if project["node_modules"]:
                problems = scan_node_modules(project["node_modules"], project["hide"])
                if problems:
                    raise Refused("node_modules: " + "; ".join(problems[:5]))
            job.start()
            job.seed(src, auth)
            cidfile = job.path("box.cid")
            argv = box_args("run", job.id, job.deadline, memory=memory, cpus=cpus, pids=1024, interactive=True,
                            cidfile=cidfile, mounts=job.work_mounts(project))
            argv.append("run")
            if args.model:
                argv += ["--model", args.model]
            say(f"Codex is working on {project['name']} at {sha[:12]} (limit {seconds}s, {memory} memory, {cpus} CPUs)")
            status = run_box(argv, cidfile, prompt, job, seconds)
            job.meta["status"] = status
            say(f"Codex finished: {status}; collecting the work")
            frames = job.handback(src, sha)
            finish(job, project, sha, src, frames, account)
        except Refused as error:
            job.meta["status"] = f"refused: {error}"
            raise
        finally:
            job.meta["ended"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            job.save()
            job.teardown()
        say(f"done: {job.folder}")
        print(open(job.path("changes.txt"), encoding="ascii").read().split("\n\nFiles (")[0])


def read_prompt(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    except OSError as error:
        raise Refused(f"--prompt: {error.strerror}")
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise Refused("--prompt: not a file")
    with os.fdopen(fd, "rb") as f:
        data = f.read(256 * 1024 + 1)
    if len(data) > 256 * 1024 or not data.strip():
        raise Refused("--prompt: empty or over 256 KB")
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused("--prompt: not UTF-8 text")
    return data


def run_box(argv, cidfile, prompt, job, seconds):
    process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               env=program_env(), start_new_session=True)
    threads = [
        threading.Thread(target=capped_copy, args=(process.stdout, job.path("log.jsonl"), LOG_CAP, progress), daemon=True),
        threading.Thread(target=capped_copy, args=(process.stderr, job.path("stderr.log"), STDERR_CAP), daemon=True),
    ]
    for thread in threads:
        thread.start()
    try:
        process.stdin.write(prompt)
        process.stdin.close()
    except BrokenPipeError:
        pass
    timed_out = False
    try:
        process.wait(timeout=seconds)
    except subprocess.TimeoutExpired:
        timed_out = True
        say("time limit reached: stopping the box")
        kill_cidfile(cidfile)
        process.wait(30)
    except KeyboardInterrupt:
        kill_cidfile(cidfile)
        process.wait(30)
        raise Refused("stopped by you")
    for thread in threads:
        thread.join(30)
    code = process.returncode
    if timed_out:
        return "stopped at the time limit"
    if code == 0:
        return "exit 0"
    if code == 137:
        return "killed (exit 137): out of memory, most likely"
    if code == 97:
        return "refused to start (see stderr.log)"
    return f"exit {code}"


def finish(job, project, sha, src, frames, account):
    patch = frames.get("patch", b"")
    write_private(job.path("changes.patch"), patch)
    if "last-message" in frames:
        write_private(job.path("last-message.md"), frames["last-message"])
    # The box's renewed login, kept only if it is the same account's login file.
    renewed = frames.get("auth")
    if renewed is not None and not account:
        job.meta["login"] = "the box left a login file; not kept (this job had no login)"
    elif renewed is not None:
        current, _ = login_account()
        if renewed != current:
            if check_auth(renewed, account):
                write_private(os.path.join(STATE, "login", "auth.json"), renewed)
                job.meta["login"] = "renewed by the box and kept"
            else:
                job.meta["login"] = "the box's login file changed in a way not kept"
    entries, error = [], None
    if patch:
        try:
            entries, error = listing(src, sha, job.path("changes.patch"), job.home)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as failure:
            entries, error = None, f"git could not read the patch ({type(failure).__name__})"
    header = [
        f"codex-box job {job.id}",
        f"project {project['name']} at {sha}; {job.meta.get('status')}",
        f"patch: {job.path('changes.patch')} ({len(patch)} bytes)",
        f"Codex's last message: {job.path('last-message.md') if 'last-message' in frames else '(none)'}",
        f"log: {job.path('log.jsonl')}; egress: {job.path('egress.log')}",
        "",
        "Nothing was applied. To apply after review, in a checkout at that commit:",
        f"  git apply --check {job.path('changes.patch')} && git apply {job.path('changes.patch')}",
    ]
    write_listing(job.path("changes.txt"), header, entries, error, frames)


def cmd_reap(args):
    """The watchdog: wait for the deadline, then tear down what is left of the job."""
    if not JOB_RE.match(args.job) and not re.match(r"^check-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{4}$", args.job):
        return
    while time.time() < args.at:
        time.sleep(min(30, max(1, args.at - time.time())))
    remove_job_containers(args.job)
    remove_volume(f"codex-box-{args.job}")
    folder = os.path.join(STATE, "jobs", args.job)
    for pid in proxy_pids(folder):
        os.kill(pid, signal.SIGTERM)


def cmd_clean(args):
    state_dir()
    now = time.time()
    listed = docker("ps", "-a", "--no-trunc", "--filter", "label=codex-box=1", "--format", '{{.ID}} {{.Label "codex-box.deadline"}} {{.Label "codex-box.job"}}')
    live_jobs = set()
    for line in listed.stdout.decode().splitlines():
        cid, deadline, job = (line.split(" ") + ["", "", ""])[:3]
        if not re.match(r"^[0-9a-f]{64}$", cid):
            continue
        if args.all or not deadline.isdigit() or int(deadline) < now:
            docker("kill", cid, check=False)
            docker("rm", "-f", cid, check=False)
            say(f"removed container {cid[:12]} ({shown(job, 60)})")
        else:
            live_jobs.add(job)
    volumes = docker("volume", "ls", "-q", "--filter", "label=codex-box=1").stdout.decode().split()
    for name in volumes:
        if re.match(r"^codex-box-[a-z0-9TZ-]+$", name) and name[len("codex-box-"):] not in live_jobs:
            if remove_volume(name):
                say(f"removed volume {name}")
    jobs = os.path.join(STATE, "jobs")
    for name in sorted(os.listdir(jobs)):
        folder = os.path.join(jobs, name)
        if name in live_jobs or os.path.islink(folder) or not os.path.isdir(folder):
            continue
        for pid in proxy_pids(folder):
            os.kill(pid, signal.SIGTERM)
            say(f"stopped a leftover egress filter (pid {pid})")
        for leftover in ("src", "egress"):
            if os.path.isdir(os.path.join(folder, leftover)):
                remove_tree(os.path.join(folder, leftover))
        for entry in os.listdir(folder):
            if entry.startswith("git-home-"):
                remove_tree(os.path.join(folder, entry))
        if args.jobs:
            age = now - os.lstat(folder).st_mtime
            if args.older_than is None or age > args.older_than * 86400:
                remove_tree(folder)
                say(f"removed job folder {name}")
    logs = os.path.join(STATE, "logs")
    for entry in os.listdir(logs):
        folder = os.path.join(logs, entry)
        if entry.startswith(("login-", "check-")) and os.path.isdir(folder) and not os.path.islink(folder):
            if not any(entry in job for job in live_jobs):
                for pid in proxy_pids(folder):
                    os.kill(pid, signal.SIGTERM)
                remove_tree(folder)
    if args.image:
        docker("image", "rm", IMAGE, check=False)
        say(f"removed image {IMAGE}")
    say("clean")


def cmd_status(args):
    state_dir()
    print(f"image {IMAGE}: {'present' if image_ok() else 'missing (codex-box build)'}")
    _, account = login_account()
    print(f"login: {'present' if account else 'none (codex-box login)'} ({os.path.join(STATE, 'login')})")
    listed = docker("ps", "--filter", "label=codex-box=1", "--format", '{{.ID}} {{.Label "codex-box.role"}} {{.Label "codex-box.job"}} {{.Status}}')
    print("boxes running:", listed.stdout.decode().strip() or "none")


def stop_signal(number, _frame):
    raise KeyboardInterrupt(f"signal {number}")


def main(argv=None):
    os.umask(0o077)
    # SIGTERM and SIGHUP (a closed terminal) unwind like Ctrl-C: the job is torn down
    signal.signal(signal.SIGTERM, stop_signal)
    signal.signal(signal.SIGHUP, stop_signal)
    parser = argparse.ArgumentParser(prog="codex-box", description="Codex in a locked-down container (README.md)")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("build", help="build the image (needs the network: Debian packages and Codex)")
    sub.add_parser("login", help="Codex's device login for the box (its own, not ~/.codex)")
    p = sub.add_parser("run", help="Codex works on a copy of one commit; the work comes back as a patch")
    p.add_argument("--project", required=True)
    p.add_argument("--commit", required=True)
    p.add_argument("--prompt", required=True, help="a text file with the task")
    p.add_argument("--model")
    p.add_argument("--memory", default="8g")
    p.add_argument("--cpus", default="2")
    p.add_argument("--time", default="90m")
    p.add_argument("--disk", default="2g", help="the work copy's room (a tmpfs, counted in memory)")
    p = sub.add_parser("check", help="the break-out tests (and, with --project, the project's checks in a box)")
    p.add_argument("--project", help="also run this project's checks from projects.toml in a box")
    p.add_argument("--commit", help="the commit for --project (default: the repo's HEAD)")
    p.add_argument("--skip-bombs", action="store_true", help="leave out the memory and process bombs")
    p = sub.add_parser("clean", help="remove leftover boxes, volumes, filters and work copies")
    p.add_argument("--all", action="store_true", help="also stop boxes that are still within their time")
    p.add_argument("--jobs", action="store_true", help="also delete job folders (patches, logs)")
    p.add_argument("--older-than", type=int, metavar="DAYS", help="with --jobs: only those older than DAYS")
    p.add_argument("--image", action="store_true", help="also remove the image")
    sub.add_parser("status", help="image, login (present or not) and running boxes")
    p = sub.add_parser("_reap")
    p.add_argument("--job", required=True)
    p.add_argument("--at", type=int, required=True)
    args = parser.parse_args(argv)
    if os.getuid() == 0:
        say("run codex-box as the owner's user, not root")
        return 2
    try:
        if args.command == "check":
            import checks

            return checks.main(args)
        {
            "build": cmd_build,
            "login": cmd_login,
            "run": cmd_run,
            "clean": cmd_clean,
            "status": cmd_status,
            "_reap": cmd_reap,
        }[args.command](args)
    except Refused as error:
        say(str(error))
        return 2
    return 0

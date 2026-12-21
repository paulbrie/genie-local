"""muse run: Muse with hands (README.md, "Step 2").

An agent CLI (Codex, the one in codex-box's image) works on a copy of one commit
of a project allowed for Muse, inside codex-box's locked-down box, with Muse as
its model. The box's only way out is the muse gate on a unix socket, where
codex-box's boxes have their egress filter: the gate holds the key, reaches only
the pod, keeps the job's budget, scans every request and logs each call. The
work comes back as a patch that is not applied.

What is reused from codex-box (imported, not copied): the image and its
entrypoint, the `docker run` lockdown (box_args), the job's tmpfs volume and its
holder, the seed, the time limit, the hand-back from a fresh container and the
listing of what the patch changes. What differs: the project allow-list is muse's
own ([privacy] projects, plus the projects closed in code; genie-local is this
repository itself, a commit pushed to its origin); the copy is the
commit alone, without its history (the pod sees one tree); that tree is checked
against the gate's rules before anything starts; Codex is configured for a
custom provider (the gate) and has no login at all.
"""

import fcntl
import json
import os
import queue
import re
import secrets
import shutil
import signal
import stat
import subprocess
import tempfile
import threading
import time

import musecli as mc

G = mc.G
cb = G.cb
GateError = G.GateError

GATE = os.path.join(mc.TOOL, "muse-gate.py")
MUSE = os.path.join(mc.TOOL, "muse")
MAX_JOBS = 2  # no shared login (unlike codex-box), so two jobs may run at once
HIDE = [".cache", ".vite", ".vitest-cache", ".vite-temp"]  # caches of other work inside node_modules
SCAN_FILE_CAP = 4 << 20
DEFAULT_CONTEXT = 32768  # when the pod doesn't say its context: a cautious guess, said in the job's notes
RUN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,19}-[0-9]{8}t[0-9]{6}z-[0-9a-f]{7}-[0-9a-f]{4}$")
EFFORTS = ("low", "medium", "high")

OPENCODE_MISSING = (
    "--agent opencode: the box's image has no opencode, and nothing is installed at run time (the box has no network). "
    "Adding it is a Dockerfile change (a pinned release, its sha256 checked as Codex's is) and an image rebuild "
    "with the network: the owner's decision. Nothing was started."
)


def runs_dir():
    return os.path.join(G.state_dir(), "runs")


def say(*parts):
    mc.say(*parts)


# ---------------------------------------------------------------- what may go into the box


def muse_project(name, cfg):
    """The project's repo and node_modules, if Muse may see it: in [privacy] projects, not closed in code."""
    if not G.NAME_RE.match(name or ""):
        raise GateError("usage", "--project: the name of a folder under the projects root")
    if name in G.CLOSED_PROJECTS or G.CLOSED_NAMES.fullmatch(name):
        raise GateError("refused", f"refused, nothing was started: {name} is closed to Muse (in code; no setting opens it)")
    allowed = cfg["privacy"]["projects"]
    if name not in allowed:
        raise GateError("refused", f"refused, nothing was started: {name} is not allowed for Muse "
                                   f"(config.toml [privacy] projects: {', '.join(allowed) or 'none yet'}; each is the owner's decision)")
    reason = G.denied_components([name], cfg["privacy"]["deny"])
    if reason:
        raise GateError("refused", f"refused, nothing was started: {name} is {reason}")
    if name == G.GENIE_LOCAL:
        # this repository itself, never a folder of that name in the projects root; the copy is
        # what one of its commits tracks (no node_modules is mounted; projects/ refused in the tree)
        repo = G.genie_local_root()
        git_dir = os.path.join(repo, ".git")
        if os.path.realpath(repo) != os.path.normpath(repo) or os.path.islink(git_dir) or not os.path.isdir(git_dir):
            raise GateError("usage", f"{name}: {repo} must be a plain git checkout (no links, not a worktree)")
        return {"name": name, "repo": repo, "node_modules": None, "hide": [], "checks": [], "genie_local": True}
    repo = os.path.join(G.projects_root(), name)
    git_dir = os.path.join(repo, ".git")
    if os.path.realpath(repo) != os.path.normpath(repo) or os.path.islink(git_dir) or not os.path.isdir(git_dir):
        raise GateError("usage", f"{name}: {repo} must be a plain git checkout (no links, not a worktree)")
    modules = os.path.join(repo, "node_modules")
    if os.path.islink(modules) or not os.path.isdir(modules):
        modules = None
    return {"name": name, "repo": repo, "node_modules": modules, "hide": HIDE if modules else [], "checks": []}


def tracked(src, home):
    """(mode, path) of every entry the copy's commit tracks."""
    result = cb.run([cb.GIT, *cb.GIT_SAFE, "-C", src, "ls-files", "-z", "--stage"], env=cb.git_env(home), capture_output=True, timeout=120)
    if result.returncode != 0:
        raise GateError("failed", "git ls-files failed on the copy")
    out = []
    for item in result.stdout.split(b"\0"):
        if b"\t" in item:
            meta, path = item.split(b"\t", 1)
            out.append((meta.split(b" ")[0].decode(), path.decode("utf-8", "surrogateescape")))
    return out


def pushed(repo, sha, home):
    """Whether SHA is in the history of a branch of REPO's remote origin (refs/remotes/origin/*,
    as the caller's last fetch left them; nothing is fetched here): pushed to the public
    repository, not only committed (a local branch, a worktree's, another remote's, a stash, a
    dangling commit or another repository's object fetched into it is not)."""
    result = cb.run([cb.GIT, *cb.GIT_SAFE, "-C", repo, "for-each-ref", "--count=1", "--format=%(refname)", f"--contains={sha}", "refs/remotes/origin"],
                    env=cb.git_env(home), capture_output=True, timeout=120)
    return result.returncode == 0 and bool(result.stdout.strip())


def npmrc_refusal(src, path, cfg):
    """Why genie-local's tracked .npmrc at PATH in the copy SRC may not go as it is, or None
    (README, genie-local): named .npmrc, in no closed folder, not under projects/, not on
    config.toml's deny list, a plain file (no link), and G.npmrc_problem finding nothing."""
    parts = path.split("/")
    extra = cfg["privacy"]["deny"]
    if parts[-1] != ".npmrc" or parts[0] == "projects":
        return "not genie-local's own .npmrc"
    if G.denied_components(parts[:-1], extra) or G.denied_components(parts[-1:], extra, builtin=False):
        return "in a closed folder or on config.toml's deny list"
    full = os.path.join(src, path)
    try:
        fd = os.open(full, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return "not a plain file in the commit"
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            return "not a plain file in the commit"
        data = f.read(G.NPMRC_CAP + 1)
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return "not UTF-8 text"
    return G.npmrc_problem(text, extra)


def tree_problems(src, cfg, home, genie_local=False):
    """What in the commit's tree the gate would never let leave: (problems, notes).

    Paths are checked by the gate's own rules (closed folders, key and secret
    file names, the closed projects' names, config.toml's deny list); the text
    of each tracked file by the gate's scanner, as each request would be. Any
    problem refuses the job before it starts: removing the files from the box's
    copy would make the patch delete them, change what the tests see, and hide
    the problem from the owner, while the gate would still refuse a request
    that carried them. For genie-local, anything tracked under projects/ too
    (each project there is its own, never part of genie-local for Muse); its
    .npmrc of plain settings is not refused by its name (npmrc_refusal), and the
    text is scanned as its job's gate scans it (mentions don't count, secrets do)."""
    extra = cfg["privacy"]["deny"]
    problems, notes = [], []
    for mode, path in tracked(src, home):
        reason = G.denied_components(path.split("/"), extra)
        if not reason and genie_local and path.split("/")[0] == "projects":
            reason = f"in the projects folder, never {G.GENIE_LOCAL}'s for Muse"
        if reason and genie_local and path.split("/")[-1] == ".npmrc" and mode in ("100644", "100755"):
            why = npmrc_refusal(src, path, cfg)
            reason = f"{reason} ({why})" if why else None
        if reason:
            problems.append(f"{cb.shown(path, 120)}: {reason}")
            continue
        if mode not in ("100644", "100755"):
            continue
        full = os.path.join(src, path)
        try:
            st = os.lstat(full)
        except OSError:
            continue
        if not os.path.isfile(full) or os.path.islink(full):
            continue
        if st.st_size > SCAN_FILE_CAP:
            notes.append(f"{cb.shown(path, 120)} not scanned ahead ({st.st_size} bytes): the gate scans what of it is sent")
            continue
        with open(full, "rb") as f:
            data = f.read(SCAN_FILE_CAP + 1)
        if b"\0" in data[:8192]:
            continue
        for what, _ in G.scan_text(data.decode("utf-8", "replace"), path, None, extra, mentions=not genie_local):
            problems.append(f"{cb.shown(path, 120)}: holds {what}")
        if len(problems) > 50:
            break
    return problems, notes


# ---------------------------------------------------------------- Codex's settings in the box


def codex_config(model, context, effort="medium"):
    """Codex's config.toml for a muse job: Muse through the gate, no login, codex-box's defaults.

    The gate is reached in the box as codex-box's filter is, at 127.0.0.1:3128
    (box/forward.mjs, a byte pipe to the socket); NO_PROXY covers it. The
    provider names no env_key and doesn't require OpenAI's auth, so Codex sends
    no key: the gate adds its own. Responses is the only wire API Codex speaks.
    The context is the pod's (from /v1/models), history is compacted well before
    it fills (an answer may take 16,000 tokens of it: Muse reasons first), and a
    tool's output kept in the history is capped."""
    if not G.MODEL_RE.match(model or ""):
        raise GateError("config", "model: letters, digits and . _ : / @ + - only")
    if effort not in EFFORTS:
        raise GateError("usage", f"--effort: {', '.join(EFFORTS)}")
    context = int(context)
    compact = max(8192, min(int(context * 0.6), context - 20000))
    head = "\n".join([
        "# written by muse run for this box only: Codex with Muse as its model, through the muse gate",
        f"model = {json.dumps(model)}",
        'model_provider = "muse"',
        f"model_context_window = {context}",
        f"model_auto_compact_token_limit = {compact}",
        f"model_reasoning_effort = {json.dumps(effort)}",
        "tool_output_token_limit = 6000",
        "project_doc_max_bytes = 16384",
        "",
    ])
    body = cb.CODEX_CONFIG.replace("# written by codex-box for this box only\n", "")
    # tools a small context can't afford and a box can't use: sub-agents, goals,
    # opening pictures; and no compressed request bodies (the gate reads JSON)
    body = body.replace("[features]\n", "[features]\ngoals = false\nview_image = false\nenable_request_compression = false\n", 1)
    provider = "\n".join([
        "",
        "[agents]",
        "enabled = false",
        "",
        "[model_providers.muse]",
        'name = "Muse, through the muse gate"',
        'base_url = "http://127.0.0.1:3128/v1"',
        'wire_api = "responses"',
        "request_max_retries = 2",
        "stream_max_retries = 2",
        "stream_idle_timeout_ms = 300000",
        "supports_websockets = false",
        "",
    ])
    return head + body + provider


# ---------------------------------------------------------------- the gate as the box's way out


class GateProcess:
    """The job's gate (muse-gate.py serve --health --stop-on-refusal) on the unix socket
    the box mounts at /run/egress, where codex-box's filter would be. Only it reads the key."""

    def __init__(self, job, tokens, seconds, on_stop, mentions=True):
        self.folder = job.path("egress")
        cb.ensure_dir(self.folder, 0o711)
        self.socket = os.path.join(self.folder, "egress.sock")
        if len(self.socket.encode()) > 107:
            raise GateError("usage", f"the job's socket path is too long for a unix socket: {self.socket}")
        self.log = open(job.path("gate.log"), "ab")
        env = cb.program_env(**{k: v for k, v in os.environ.items() if k.startswith("MUSE_")})
        argv = [cb.PYTHON, "-I", "-B", GATE, "serve", "--job", job.id, "--socket", self.socket, "--health", "--stop-on-refusal",
                "--job-tokens", str(tokens), "--job-seconds", str(seconds)] + ([] if mentions else ["--allow-mentions"])
        self.process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=self.log, env=env, start_new_session=True)
        cb.write_private(job.path("gate.pid"), str(self.process.pid).encode())
        self.on_stop = on_stop
        self.health, self.stopped, self.ready = None, None, threading.Event()
        self.calls, self.tokens_in, self.tokens_out = 0, 0, 0
        self.lines = queue.Queue()
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for raw in self.process.stdout:
            line = raw.decode("utf-8", "replace").rstrip("\n")
            kind, _, rest = line.partition(" ")
            try:
                obj = json.loads(rest) if rest.startswith("{") else {}
            except ValueError:
                obj = {}
            if kind == "listening":
                self.ready.set()
            elif kind == "health":
                self.health = obj
            elif kind == "call":
                self.calls += 1
                self.tokens_in += int(obj.get("tokens_in") or 0)
                self.tokens_out += int(obj.get("tokens_out") or 0)
                say(f"  call {self.calls}: {obj.get('tokens_in')} in, {obj.get('tokens_out')} out, {obj.get('seconds')} s"
                    f" (job: {self.tokens_in + self.tokens_out} tokens)")
            elif kind == "failed":
                say(f"  a call failed ({obj.get('kind')}): {cb.shown(str(obj.get('message')), 200)}; Codex may retry")
            elif kind == "stop" and self.stopped is None:
                self.stopped = obj
                say(f"the gate stopped the job: {cb.shown(str(obj.get('message')), 300)}")
                self.on_stop(obj)
        self.ready.set()

    def wait_ready(self, timeout=90):
        """Until the gate listens; a GateError if it said the pod or the model isn't there."""
        self.ready.wait(timeout)
        if self.health is not None and not self.health.get("ok"):
            kind = self.health.get("kind") if self.health.get("kind") in G.EXIT else "failed"
            raise GateError(kind, f"the pod's health check: {self.health.get('message')}; nothing was started")
        if self.process.poll() is not None or not os.path.exists(self.socket):
            raise GateError("config", f"the gate did not start (exit {self.process.poll()}; its log: gate.log)")
        return self.health or {}

    def mount(self):
        return f"type=bind,src={self.folder},dst=/run/egress,readonly"

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.log.close()


class Slot:
    """At most MAX_JOBS muse jobs at once (each its own gate, volume and box)."""

    def __enter__(self):
        folder = runs_dir()
        cb.ensure_dir(G.state_dir(), 0o700)
        cb.ensure_dir(folder, 0o700)
        for i in range(MAX_JOBS):
            fd = os.open(os.path.join(folder, f"slot-{i}.lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.fd = fd
                return self
            except BlockingIOError:
                os.close(fd)
        raise GateError("usage", f"{MAX_JOBS} muse jobs are already running")

    def __exit__(self, *exc):
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        os.close(self.fd)


def remove_tree(path):
    """Remove a folder of a muse job: the launcher's own files only (the box never wrote here)."""
    if not path.startswith(os.path.join(runs_dir(), "")) or os.path.islink(path):
        raise GateError("failed", f"won't remove {path}")
    if os.path.isdir(path):
        shutil.rmtree(path)


class MuseJob(cb.Job):
    """codex-box's Job (volume, holder, seed, hand-back) with muse's folder, gate and watchdog."""

    def __init__(self, project, sha, seconds, disk):
        stamp = time.strftime("%Y%m%dt%H%M%Sz", time.gmtime())
        self.id = f"{project[:20].rstrip('-')}-{stamp}-{sha[:7]}-{secrets.token_hex(2)}"
        self.folder = os.path.join(runs_dir(), self.id)
        cb.ensure_dir(self.folder, 0o700)
        self.volume = f"muse-{self.id}"
        self.deadline = time.time() + seconds + 600
        self.seconds, self.disk = seconds, disk
        self.proxy = self.holder = self.reaper = None
        self.home = tempfile.mkdtemp(prefix="git-home-", dir=self.folder)
        self.meta = {"id": self.id, "project": project, "commit": sha, "kind": "muse run", "started": G.now_utc()}
        self.save()

    def start_watchdog(self):
        env = cb.program_env(**{k: v for k, v in os.environ.items() if k.startswith("MUSE_")})
        self.reaper = subprocess.Popen([cb.PYTHON, "-I", "-B", MUSE, "_reap", "--job", self.id, "--at", str(int(self.deadline))],
                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, start_new_session=True)

    def teardown(self, keep_copy=False):
        if self.holder and re.match(r"^[0-9a-f]{64}$", self.holder):
            cb.docker("kill", self.holder, check=False)
        cb.remove_job_containers(self.id)
        cb.remove_volume(self.volume)
        if self.proxy:
            self.proxy.stop()
        for name in ("egress",) + (() if keep_copy else ("src",)):
            if os.path.isdir(self.path(name)):
                remove_tree(self.path(name))
        if os.path.isdir(self.home):
            remove_tree(self.home)
        for name in os.listdir(self.folder):
            if (name.endswith(".cid") or name == "gate.pid") and not os.path.islink(self.path(name)):
                os.unlink(self.path(name))
        if self.reaper and self.reaper.poll() is None:
            self.reaper.terminate()


def cmd_reap(args):
    """The watchdog: at the deadline, remove what is left of a job (if muse run died first)."""
    if not RUN_ID_RE.match(args.job or ""):
        return 2
    while time.time() < args.at:
        time.sleep(min(30, max(1, args.at - time.time())))
    cb.remove_job_containers(args.job)
    cb.remove_volume(f"muse-{args.job}")
    folder = os.path.join(runs_dir(), args.job)
    try:
        with open(os.path.join(folder, "gate.pid"), "rb") as f:
            pid = int(f.read(20).strip())
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            argv = f.read().split(b"\0")
        if GATE.encode() in argv and os.path.join(folder, "egress", "egress.sock").encode() in argv and os.stat(f"/proc/{pid}").st_uid == os.getuid():
            os.kill(pid, signal.SIGTERM)
    except (OSError, ValueError):
        pass
    return 0


# ---------------------------------------------------------------- after the box


def job_calls(job_id):
    """The gate's log lines of one job (hashes, sizes, tokens, times; never content)."""
    lines = []
    for name in ("gate.jsonl.1", "gate.jsonl"):
        try:
            with open(os.path.join(G.state_dir(), name), "rb") as f:
                for raw in f:
                    try:
                        entry = json.loads(raw)
                    except ValueError:
                        continue
                    if isinstance(entry, dict) and entry.get("job") == job_id:
                        lines.append(entry)
        except OSError:
            pass
    return lines


def usage_summary(calls):
    posts = [c for c in calls if str(c.get("call", "")).startswith("POST")]
    return {
        "calls": len(posts),
        "tokens_in": sum(int(c.get("tokens_in") or 0) for c in posts),
        "tokens_out": sum(int(c.get("tokens_out") or 0) for c in posts),
        "estimated": any(c.get("estimated") for c in posts),
        "model_seconds": round(sum(int(c.get("ms") or 0) for c in posts) / 1000, 1),
        "refused": sum(1 for c in calls if c.get("outcome") == "refused"),
        "failed": sum(1 for c in posts if c.get("outcome") not in ("ok", "refused")),
    }


def codex_events(path):
    """What Codex did, from its own JSON events: commands run, files changed, messages, turns, errors."""
    seen = {"commands": 0, "failed_commands": 0, "file_changes": 0, "messages": 0, "turns": 0, "errors": []}
    try:
        with open(path, "rb") as f:
            for raw in f:
                try:
                    event = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                kind = event.get("type")
                item = event.get("item") if isinstance(event.get("item"), dict) else {}
                if kind == "turn.completed":
                    seen["turns"] += 1
                elif kind in ("turn.failed", "error"):
                    error = event.get("error")
                    message = error.get("message") if isinstance(error, dict) else event.get("message")
                    seen["errors"].append(cb.shown(str(message or kind), 200))
                elif kind == "item.completed":
                    if item.get("type") == "command_execution":
                        seen["commands"] += 1
                        if item.get("exit_code") not in (0, None):
                            seen["failed_commands"] += 1
                    elif item.get("type") == "file_change":
                        seen["file_changes"] += 1
                    elif item.get("type") == "agent_message":
                        seen["messages"] += 1
                    elif item.get("type") == "error" and not str(item.get("message", "")).startswith("Model metadata for"):
                        # (Codex has no metadata for Muse and says so at each start: expected, see README.md)
                        seen["errors"].append(cb.shown(str(item.get("message")), 200))
    except OSError:
        pass
    seen["errors"] = seen["errors"][:10]
    return seen


def finish(job, project, sha, src, frames, model):
    patch = frames.get("patch", b"")
    cb.write_private(job.path("changes.patch"), patch)
    if "last-message" in frames:
        cb.write_private(job.path("last-message.md"), frames["last-message"])
    if "auth" in frames:
        job.meta["login"] = "the box left a login file: not kept (a muse job has no login)"
    entries, error = [], None
    if patch:
        try:
            entries, error = cb.listing(src, sha, job.path("changes.patch"), job.home)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as failure:
            entries, error = None, f"git could not read the patch ({type(failure).__name__})"
    header = [
        f"muse run job {job.id}",
        f"project {project['name']} at {sha}; Codex with Muse ({model}); {job.meta.get('status')}",
        f"patch: {job.path('changes.patch')} ({len(patch)} bytes)",
        f"the agent's last message: {job.path('last-message.md') if 'last-message' in frames else '(none)'}",
        f"log: {job.path('log.jsonl')}; the gate's calls: {job.path('gate.jsonl')}",
        "",
        "Nothing was applied. To apply after review, in a checkout at that commit:",
        f"  git apply --check {job.path('changes.patch')} && git apply {job.path('changes.patch')}",
    ]
    cb.write_listing(job.path("changes.txt"), header, entries, error, frames)


def stop_signal(number, _frame):
    raise KeyboardInterrupt(f"signal {number}")


def checked_commit(project, commit):
    home = tempfile.mkdtemp(prefix="muse-run-git-")
    try:
        sha = cb.resolve_commit(project["repo"], commit, home)
        public = pushed(project["repo"], sha, home) if project.get("genie_local") else True
    except cb.Refused as error:
        raise GateError("usage", str(error))
    finally:
        shutil.rmtree(home)
    if not public:
        raise GateError("refused", f"refused, nothing was started: {sha[:12]} is on none of origin's branches (refs/remotes/origin of {project['repo']}): "
                                   f"only pushed commits of {G.GENIE_LOCAL}, a public repository, go to Muse; push it first (then fetch, if it was pushed from elsewhere)")
    return sha


def cmd_run(args):
    cfg = G.load_config()
    if args.agent != "codex":
        raise GateError("config", OPENCODE_MISSING)
    project = muse_project(args.project, cfg)
    if not cb.COMMIT_RE.match(args.commit or ""):
        raise GateError("usage", "--commit: a hex commit id (7 to 40 characters)")
    if args.check_commit:
        sha = checked_commit(project, args.commit)
        print(f"{project['name']}: commit {sha} accepted. No job started.")
        return 0
    try:
        seconds = cb.parse_time(args.time)
        memory = cb.parse_size(args.memory, 512, 16384, "--memory")
        disk = cb.parse_size(args.disk, 256, 8192, "--disk")
        cpus = cb.parse_cpus(args.cpus)
    except cb.Refused as error:
        raise GateError("usage", str(error))
    # as muse ask's --prompt-file: not from a closed path, nor from a project not allowed for Muse
    text = mc.read_text_file(args.prompt, cfg, "--prompt")
    if not text.strip():
        raise GateError("usage", "--prompt: an empty file")
    prompt = text.encode("utf-8")
    tokens = args.tokens if args.tokens is not None else cfg["budget"]["job_tokens"]
    if not 10_000 <= tokens <= cfg["budget"]["day_tokens"]:
        raise GateError("usage", f"--tokens: 10000 to the day's budget ({cfg['budget']['day_tokens']})")
    # the caller's own words: the whole scan, genie-local's job too (only its tree's text is
    # relieved of the names and paths it mentions, below and in the job's gate)
    found = G.scan_text(prompt.decode("utf-8"), "the prompt", None, cfg["privacy"]["deny"])
    if found:
        raise GateError("refused", G.refusal(found))
    genie_local = bool(project.get("genie_local"))
    model = cfg["endpoint"]["model"]
    if not model:
        raise GateError("config", f"no model set in {G.config_path()} (muse probe lists what the pod serves)")
    try:
        cb.require_image()
    except cb.Refused as error:
        raise GateError("config", f"{error} (codex-box's image; muse run uses it as it is)")
    signal.signal(signal.SIGTERM, stop_signal)
    signal.signal(signal.SIGHUP, stop_signal)
    with Slot():
        sha = checked_commit(project, args.commit)
        job = MuseJob(project["name"], sha, seconds, disk)
        job.meta.update({"agent": "codex", "model": model, "effort": args.effort, "memory": memory, "cpus": cpus, "time": seconds,
                         "disk": disk, "job_tokens": tokens, "copy": "the commit alone (depth 1), no history", "repo": project["repo"]})
        if genie_local:
            job.meta["scan"] = "genie-local: names and paths in the text allowed, secrets refused (README)"
        say(f"job {job.id}: {job.folder}")
        cidfile = job.path("box.cid")
        code = 1
        try:
            src = job.path("src")
            # codex-box refuses a commit tracking secret-like names; for genie-local, not its own
            # .npmrc of plain settings (npmrc_refusal), every other name as for any project
            allow = (lambda name: npmrc_refusal(src, name, cfg) is None) if genie_local else None
            try:
                cb.make_copy(project["repo"], sha, src, job.home, depth=1, branch="muse", allow=allow)
            except cb.Refused as error:
                raise GateError("refused" if "secrets" in str(error) else "failed", f"refused, nothing was started: {error}")
            problems, notes = tree_problems(src, cfg, job.home, genie_local=genie_local)
            if notes:
                job.meta["notes"] = notes[:20]
            if problems:
                raise GateError("refused", "refused, nothing was started: the commit holds what the gate never lets out: "
                                           + "; ".join(problems[:8]) + (f"; and {len(problems) - 8} more" if len(problems) > 8 else ""))
            if project["node_modules"]:
                problems = cb.scan_node_modules(project["node_modules"], project["hide"])
                if problems:
                    raise GateError("refused", "refused, nothing was started: node_modules: " + "; ".join(problems[:5]))
            job.start_watchdog()
            gate = GateProcess(job, tokens, seconds, on_stop=lambda _obj: cb.kill_cidfile(cidfile), mentions=not genie_local)
            job.proxy = gate
            health = gate.wait_ready()
            context = health.get("max_model_len") or DEFAULT_CONTEXT
            if not health.get("max_model_len"):
                job.meta.setdefault("notes", []).append(f"the pod didn't say its context: Codex was told {DEFAULT_CONTEXT}")
            config = codex_config(model, context, args.effort)
            cb.write_private(job.path("codex-config.toml"), config.encode())
            job.meta["context"] = context
            job.start_volume()
            job.seed(src, env={"CODEX_BOX_CONFIG": config})
            argv = cb.box_args("run", job.id, job.deadline, memory=memory, cpus=cpus, pids=1024, interactive=True,
                               cidfile=cidfile, mounts=job.work_mounts(project))
            argv.append("run")
            say(f"Codex with Muse ({model}, context {context}) is working on {project['name']} at {sha[:12]} "
                f"(limit {seconds}s, {memory} memory, {cpus} CPUs, {tokens} tokens)")
            try:
                status = cb.run_box(argv, cidfile, prompt, job, seconds)
            except cb.Refused as error:
                raise GateError("failed", str(error))
            if gate.stopped:
                status = f"stopped by the gate: {gate.stopped.get('message')}"
                code = int(gate.stopped.get("exit") or 65)
            elif status == "stopped at the time limit":
                code = G.EXIT["timeout"]
            elif status == "exit 0":
                code = 0
            job.meta["status"] = status
            say(f"Codex finished: {status}; collecting the work")
            frames = job.handback(src, sha)
            finish(job, project, sha, src, frames, model)
        except GateError as error:
            job.meta["status"] = f"{error.kind}: {error}"
            code = error.exit_code
            raise
        except cb.Refused as error:
            job.meta["status"] = f"failed: {error}"
            raise GateError("failed", str(error))
        except KeyboardInterrupt:
            job.meta["status"] = "stopped by you"
            code = 130
            raise
        finally:
            job.meta["ended"] = G.now_utc()
            calls = job_calls(job.id)
            if calls:
                cb.write_private(job.path("gate.jsonl"), b"".join(json.dumps(c, sort_keys=True).encode() + b"\n" for c in calls))
            job.meta["usage"] = usage_summary(calls)
            job.meta["agent_did"] = codex_events(job.path("log.jsonl"))
            job.meta["exit"] = code
            job.save()
            job.teardown()
        usage = job.meta["usage"]
        say(f"done: {job.folder} ({usage['calls']} model calls, {usage['tokens_in']} in, {usage['tokens_out']} out"
            f"{' (estimated)' if usage['estimated'] else ''})")
        print(open(job.path("changes.txt"), encoding="ascii").read().split("\n\nFiles (")[0])
        return code

"""servers' program on a server (README.md): sent over ssh as `python3 -I -`, its request a JSON string literal
in the last line (`main(<literal>)`), so nothing typed by an agent ever reaches a shell. One action per call:

  probe  what the server is doing: CPU, memory, disk, the jobs recorded here, and work found running without a
         record (agent unknown); one JSON line, sizes bounded
  start  start a job (refused when the server is busy, unless forced): its record is ~/.spiridus/jobs/<id>/,
         job.json beside exit.json (written when it ends) and its log; a keeper process outlives the ssh connection
  stop   ask a running job to stop (SIGTERM to each of its processes, once), or end it (SIGKILL)
  tail   a job's last log lines

Python 3.6 or later, standard library only (t2 is RHEL 9: 3.9). Answers are one JSON line on stdout.
"""

import ctypes
import errno
import fcntl
import json
import os
import re
import signal
import socket
import subprocess
import sys
import time

VERSION = 1
JOBS = os.path.join(os.path.expanduser("~"), ".spiridus", "jobs")
ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}\Z")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}\Z")
NAME_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,64}\Z")
WHAT_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,200}\Z")
# work that counts as a job when found running without a record (agent unknown)
JOBLIKE = re.compile(r"(?:^|[\s/])(?:node|nodejs|tsx|npm|npx|python[0-9.]*|bun|deno|java)(?:\s|$)|scripts/lite-|\blite:[a-z]")
LITE = re.compile(r"scripts/lite-|\blite:[a-z]")
HEAD = 4096
TAIL = 24576
CMD_CAP = 2048
ENDED_SHOWN = 8
SCANNED = 60
HZ = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100
PAGE = os.sysconf("SC_PAGE_SIZE") if hasattr(os, "sysconf") else 4096


def say(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def read(path, cap=65536):
    try:
        with open(path, "rb") as f:
            return f.read(cap)
    except OSError:
        return None


def text(data):
    return data.decode("utf-8", "replace") if data is not None else None


def read_json(path, cap=32768):
    data = read(path, cap + 1)
    if data is None or len(data) > cap:
        return None
    try:
        value = json.loads(data.decode("utf-8", "replace"))
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def write_json(path, value):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        json.dump(value, f, separators=(",", ":"))
    os.rename(tmp, path)


# ── /proc ────────────────────────────────────────────────────────────────────


def stat_of(pid):
    """(ppid, pgrp, session, ticks used, start ticks, rss pages, comm) of a process, or None."""
    data = read("/proc/%d/stat" % pid, 4096)
    if not data:
        return None
    s = data.decode("utf-8", "replace")
    close = s.rfind(")")
    if close < 0:
        return None
    comm = s[s.find("(") + 1:close]
    f = s[close + 2:].split()
    try:
        return (int(f[1]), int(f[2]), int(f[3]), int(f[11]) + int(f[12]), int(f[19]), int(f[21]), comm)
    except (IndexError, ValueError):
        return None


def cmdline(pid):
    data = read("/proc/%d/cmdline" % pid, CMD_CAP)
    if not data:
        return []
    return [a.decode("utf-8", "replace") for a in data.rstrip(b"\0").split(b"\0")]


def job_env(pid):
    """The SPIRIDUS_JOB a process was started with (our own processes only), or None."""
    data = read("/proc/%d/environ" % pid, 262144)
    if not data:
        return None
    at = data.find(b"SPIRIDUS_JOB=")
    while at > 0 and data[at - 1:at] != b"\0":
        at = data.find(b"SPIRIDUS_JOB=", at + 1)
    if at < 0:
        return None
    end = data.find(b"\0", at)
    value = data[at + 13:end if end >= 0 else len(data)].decode("ascii", "replace")
    return value if ID_RE.match(value) else None


def snapshot():
    out = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        pid = int(name)
        st = stat_of(pid)
        if st:
            out[pid] = st
    return out


def boot_time():
    for line in (text(read("/proc/stat", 262144)) or "").splitlines():
        if line.startswith("btime "):
            return int(line.split()[1])
    return 0


def cpu_ticks():
    line = (text(read("/proc/stat", 4096)) or "").split("\n", 1)[0].split()
    if not line or line[0] != "cpu":
        return None
    vals = [int(v) for v in line[1:]]
    idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
    return sum(vals), idle


def meminfo():
    out = {}
    for line in (text(read("/proc/meminfo")) or "").splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] in ("MemTotal:", "MemAvailable:"):
            out[parts[0][:-1]] = int(parts[1]) * 1024
    return {"total": out.get("MemTotal", 0), "available": out.get("MemAvailable", 0)}


def disks():
    out, seen = [], set()
    for path in ("/", os.path.expanduser("~")):
        try:
            st = os.stat(path)
            if st.st_dev in seen:
                continue
            seen.add(st.st_dev)
            v = os.statvfs(path)
            out.append({"path": path, "total": v.f_blocks * v.f_frsize, "free": v.f_bavail * v.f_frsize})
        except OSError:
            pass
    return out


def descendants(root, snap):
    kids = {}
    for pid, st in snap.items():
        kids.setdefault(st[0], []).append(pid)
    out, todo = [], [root]
    while todo:
        for kid in kids.get(todo.pop(), []):
            if kid not in out and len(out) < 4096:
                out.append(kid)
                todo.append(kid)
    return out


def log_view(path, with_head):
    """A log's size, last change and tail (bounded), with its head when the tail doesn't reach back to it: "from" is
    where the tail starts (0: the tail is the whole log). None when it can't be read."""
    try:
        st = os.stat(path)
        size = st.st_size
        start = max(0, size - TAIL)
        with open(path, "rb") as f:
            head = f.read(HEAD) if with_head and start > 0 else b""
            f.seek(start)
            tail = f.read(TAIL)
    except OSError:
        return None
    return {"size": size, "mtime": st.st_mtime, "from": start, "head": text(head), "tail": text(tail)}


def last_lines(path, n):
    try:
        size = os.stat(path).st_size
        with open(path, "rb") as f:
            f.seek(max(0, size - 65536))
            data = f.read(65536)
    except OSError:
        return None
    lines = [l for l in text(data).replace("\r", "\n").split("\n") if l.strip()]
    if size > 65536 and lines:
        lines = lines[1:]  # (cut mid-line)
    return [l[:500] for l in lines[-n:]]


# ── jobs ─────────────────────────────────────────────────────────────────────


def job_dir(job_id):
    return os.path.join(JOBS, job_id)


def job_log(job):
    log = job.get("log")
    return log if isinstance(log, str) and log.startswith("/") else os.path.join(job_dir(job["id"]), "log")


def keeper_alive(job, snap):
    pid, start = job.get("keeper"), job.get("keeperStart")
    if not isinstance(pid, int) or not isinstance(start, int):
        return False
    st = snap.get(pid)
    return bool(st and st[4] == start)


def recorded(snap, by_job):
    """The jobs recorded here, newest first: every one still running and the last few ended."""
    try:
        names = sorted((n for n in os.listdir(JOBS) if ID_RE.match(n)), reverse=True)[:SCANNED]
    except OSError:
        return []
    out, ended = [], 0
    for name in names:
        job = read_json(os.path.join(job_dir(name), "job.json"))
        if not job or job.get("id") != name:
            continue
        end = read_json(os.path.join(job_dir(name), "exit.json"), 4096)
        stop = read_json(os.path.join(job_dir(name), "stop.json"), 4096)
        procs = by_job.get(name, [])
        alive = keeper_alive(job, snap) or bool(procs)
        state = "ended" if end else ("running" if alive else "lost")
        if state != "running":
            ended += 1
            if ended > ENDED_SHOWN:
                continue
        log = job_log(job)
        entry = {"job": job, "state": state, "exit": end, "stop": stop}
        if state == "running":
            entry["log"] = log_view(log, True)
            entry["procs"] = len(procs)
        else:
            view = log_view(log, False)
            entry["log"] = {"size": view["size"], "mtime": view["mtime"]} if view else None
            entry["last"] = last_lines(log, 2)
        out.append(entry)
    return out


def how_started(pid, snap):
    """How found work was started: by a systemd unit, in tmux, detached, or from an ssh session."""
    cg = text(read("/proc/%d/cgroup" % pid, 4096)) or ""
    unit = None
    for part in cg.strip().split("/"):
        if part.endswith(".service") or part.endswith(".scope"):
            unit = part
    if unit and not unit.startswith("session-") and not unit.startswith("user@") and unit != "init.scope":
        return "systemd " + unit[:80]
    seen = 0
    p = snap.get(pid, (0,))[0]
    while p > 1 and seen < 64:
        st = snap.get(p)
        if not st:
            break
        if st[6].startswith("tmux"):
            return "tmux"
        if st[6] == "sshd" or st[6].startswith("sshd"):
            return "ssh"
        p, seen = st[0], seen + 1
    return "detached"


def found(snap, before, by_job, own_session, uid, boot):
    """Work running here that no record covers, grouped by session (agent unknown)."""
    sessions = {}
    for pid, st in snap.items():
        if st[2] == own_session or pid in by_job.get("*pids", ()):
            continue
        try:
            owner = os.stat("/proc/%d" % pid).st_uid
        except OSError:
            continue
        argv = cmdline(pid)
        if not argv or argv == ["python3", "-I", "-"]:
            continue
        line = " ".join(argv)
        if not JOBLIKE.search(line) or (owner != uid and not LITE.search(line)):
            continue
        if owner == uid and job_env(pid):
            continue
        sessions.setdefault(st[2], []).append((pid, st, argv, owner))
    out = []
    for session, procs in sorted(sessions.items()):
        procs.sort(key=lambda p: p[1][4])
        main = next((p for p in procs if re.search(r"scripts/lite-", " ".join(p[2])) and not re.search(r"(^|/)(npm|npx|sh)$", p[2][0])), None)
        main = main or next((p for p in procs if LITE.search(" ".join(p[2]))), None) or procs[0]
        members = [p for p in snap if snap[p][2] == session]
        cpu = sum(max(0, snap[p][3] - before[p][3]) for p in members if p in before)
        log = None
        for pid in [main[0]] + [p[0] for p in procs]:
            target = None
            try:
                target = os.readlink("/proc/%d/fd/1" % pid)
            except OSError:
                pass
            if target and target.startswith("/") and os.path.isfile(target):
                log = target
                break
        cwd = None
        try:
            cwd = os.readlink("/proc/%d/cwd" % main[0])
        except OSError:
            pass
        user = str(main[3])
        try:
            import pwd

            user = pwd.getpwuid(main[3]).pw_name
        except (ImportError, KeyError):
            pass
        out.append({
            "pid": main[0],
            "user": user[:32],
            "argv": main[2][:64],
            "top": procs[0][2][:64] if procs[0][0] != main[0] else None,
            "cwd": cwd,
            "started": boot + main[1][4] / float(HZ),
            "cpuTicks": cpu,
            "rss": sum(snap[p][5] for p in members) * PAGE,
            "procs": len(members),
            "via": how_started(main[0], snap),
            "logPath": log,
            "log": log_view(log, True) if log else None,
        })
        if len(out) >= 12:
            break
    return out


def job_processes(snap, uid):
    """Our own processes by the job they were started for (SPIRIDUS_JOB), and every such pid under "*pids"."""
    by_job = {"*pids": set()}
    for pid in snap:
        try:
            if os.stat("/proc/%d" % pid).st_uid != uid:
                continue
        except OSError:
            continue
        job = job_env(pid)
        if job:
            by_job.setdefault(job, []).append(pid)
            by_job["*pids"].add(pid)
    return by_job


def probe(_req):
    t0, before = cpu_ticks(), snapshot()
    time.sleep(0.5)
    t1, snap = cpu_ticks(), snapshot()
    uid = os.getuid()
    by_job = job_processes(snap, uid)
    window = (t1[0] - t0[0]) if t0 and t1 else 0
    cpu = round(100.0 * (window - (t1[1] - t0[1])) / window, 1) if window > 0 else None
    boot = boot_time()
    jobs = recorded(snap, by_job)
    for entry in jobs:
        if entry["state"] == "running":
            pids = by_job.get(entry["job"]["id"], [])
            entry["cpuTicks"] = sum(max(0, snap[p][3] - before[p][3]) for p in pids if p in before)
            entry["rss"] = sum(snap[p][5] for p in pids) * PAGE
    load = (text(read("/proc/loadavg", 256)) or "0 0 0").split()[:3]
    uptime = (text(read("/proc/uptime", 256)) or "0").split()[0]
    say({
        "v": VERSION,
        "now": time.time(),
        "host": socket.gethostname()[:64],
        "cores": os.cpu_count() or 1,
        "uptime": float(uptime),
        "load": [float(x) for x in load],
        "cpu": cpu,
        "windowTicks": window,
        "hz": HZ,
        "mem": meminfo(),
        "disks": disks(),
        "jobs": jobs,
        "found": found(snap, before, by_job, os.getsid(0), uid, boot),
    })


# ── start ────────────────────────────────────────────────────────────────────


def inside(path, root):
    path, root = os.path.realpath(path), os.path.realpath(root)
    return path == root or path.startswith(root.rstrip("/") + "/")


def refuse(message, **extra):
    out = {"ok": False, "error": message}
    out.update(extra)
    say(out)


def checked_start(req):
    """The start request made safe, or an error: everything is checked again here, whoever built it."""
    home = os.path.realpath(os.path.expanduser("~"))
    job_id = req.get("id")
    if not isinstance(job_id, str) or not ID_RE.match(job_id):
        return None, "bad job id"
    command = req.get("command")
    if not isinstance(command, list) or not 1 <= len(command) <= 200:
        return None, "the command must be 1 to 200 arguments"
    for arg in command:
        if not isinstance(arg, str) or "\0" in arg or len(arg) > 8192:
            return None, "a command argument is not plain text up to 8 KB"
    folder = req.get("folder")
    if not isinstance(folder, str) or not folder or "\0" in folder:
        return None, "no folder"
    folder = os.path.join(home, folder[2:]) if folder.startswith("~/") else (home if folder == "~" else folder)
    if not folder.startswith("/"):
        folder = os.path.join(home, folder)
    if not inside(folder, home) or not os.path.isdir(folder):
        return None, "the folder must be an existing folder in the home folder: %s" % folder[:200]
    folder = os.path.realpath(folder)
    log = req.get("log")
    if log is not None:
        if not isinstance(log, str) or log.startswith("/") or "\0" in log or ".." in log.split("/"):
            return None, "--log must be a path inside the job's folder"
        log = os.path.join(folder, log)
        if not inside(os.path.dirname(log), folder) or not os.path.isdir(os.path.dirname(log)) or os.path.isdir(log):
            return None, "--log's folder must exist inside the job's folder"
    what = req.get("what")
    if not isinstance(what, str) or not WHAT_RE.match(what):
        return None, "--what must be one line of up to 200 characters"
    ticket = req.get("ticket")
    if ticket is not None and (not isinstance(ticket, int) or isinstance(ticket, bool) or not 0 < ticket < 10 ** 9):
        return None, "bad ticket"
    project = req.get("project")
    if project is not None and (not isinstance(project, str) or not SLUG_RE.match(project)):
        return None, "bad project"
    agent = req.get("agent")
    if not isinstance(agent, dict) or not isinstance(agent.get("name"), str) or not NAME_RE.match(agent["name"]):
        return None, "bad agent"
    clean = {"name": agent["name"]}
    for key, pattern in (("session", r"^\$[0-9]{1,9}\Z"), ("kind", r"^(claude|codex|shell)\Z"), ("model", r"^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,63}\Z")):
        value = agent.get(key)
        if isinstance(value, str) and re.match(pattern, value):
            clean[key] = value
    if isinstance(agent.get("created"), int) and not isinstance(agent.get("created"), bool):
        clean["created"] = agent["created"]
    box = req.get("box")
    job = {
        "v": VERSION,
        "id": job_id,
        "what": what,
        "ticket": ticket,
        "project": project,
        "agent": clean,
        "folder": folder,
        "command": command,
        "log": log,
        "started": time.time(),
        "box": box[:64] if isinstance(box, str) else None,
    }
    return job, None


def busy_now(uid):
    snap = snapshot()
    by_job = job_processes(snap, uid)
    running = [e["job"] for e in recorded(snap, by_job) if e["state"] == "running"]
    other = found(snap, snap, by_job, os.getsid(0), uid, boot_time())
    return [{"id": j["id"], "what": j.get("what"), "agent": (j.get("agent") or {}).get("name")} for j in running] + [
        {"pid": f["pid"], "what": " ".join(f["argv"])[:200], "agent": None} for f in other
    ]


def set_subreaper():
    try:
        return ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER
    except (OSError, AttributeError):
        return False


def keeper(job):
    """The job's keeper (its own session, no terminal, nothing of ssh's): runs the command, waits for every process
    it started to end, then writes exit.json."""
    folder, d = job["folder"], job_dir(job["id"])
    # (caught, not ignored: an ignored signal stays ignored in the command it execs, which then couldn't be stopped)
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: None)
    reaper = set_subreaper()
    env = dict(os.environ)
    env["SPIRIDUS_JOB"] = job["id"]
    end = {"code": None, "signal": None, "error": None}
    try:
        with open(job_log(job), "ab") as logf:
            child = subprocess.Popen(
                job["command"], cwd=folder, stdin=subprocess.DEVNULL, stdout=logf, stderr=subprocess.STDOUT,
                env=env, start_new_session=True, close_fds=True,
            )
    except OSError as e:
        end.update(code=127 if e.errno == errno.ENOENT else 126, error=str(e)[:300])
        end["ended"] = time.time()
        write_json(os.path.join(d, "exit.json"), end)
        return
    me = stat_of(os.getpid())
    job.update(pid=child.pid, keeper=os.getpid(), keeperStart=me[4] if me else None, subreaper=reaper)
    write_json(os.path.join(d, "job.json"), job)
    while True:
        try:
            _, status = os.waitpid(child.pid, 0)
            break
        except InterruptedError:
            continue
        except ChildProcessError:
            status = 0
            break
    child.returncode = 0  # (reaped here: Popen must not wait for it again)
    if os.WIFSIGNALED(status):
        end["signal"] = os.WTERMSIG(status)
    else:
        end["code"] = os.WEXITSTATUS(status)
    # what it started and left behind (a daemon, workers): the job runs on until they end too
    while True:
        try:
            os.wait()
        except ChildProcessError:
            if reaper:
                break
            try:
                os.killpg(child.pid, 0)
                time.sleep(2)
                continue
            except OSError:
                break
        except InterruptedError:
            continue
    end["ended"] = time.time()
    write_json(os.path.join(d, "exit.json"), end)


def start(req):
    job, error = checked_start(req)
    if error:
        return refuse(error)
    os.makedirs(JOBS, mode=0o700, exist_ok=True)
    with open(os.path.join(JOBS, ".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        busy = busy_now(os.getuid())
        if busy and not req.get("force"):
            return refuse("the server is busy (--force to start anyway)", busy=busy[:12])
        d = job_dir(job["id"])
        try:
            os.mkdir(d, 0o700)
        except OSError as e:
            return refuse("can't make the job's folder: %s" % e)
        write_json(os.path.join(d, "job.json"), job)
        sys.stdout.flush()
        first = os.fork()
        if first == 0:
            try:
                os.setsid()
                if os.fork() != 0:
                    os._exit(0)
                # (nothing of ssh's stays open, or ssh would wait for the job; nor the lock, or the next start would)
                null = os.open(os.devnull, os.O_RDWR)
                err = os.open(os.path.join(d, "keeper.err"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
                os.dup2(null, 0)
                os.dup2(null, 1)
                os.dup2(err, 2)
                os.closerange(3, 1024)
                os.chdir("/")
                keeper(job)
            except BaseException as e:  # noqa: BLE001 (the keeper never returns to the launcher's code)
                try:
                    os.write(2, ("keeper: %r\n" % (e,)).encode())
                finally:
                    os._exit(1)
            os._exit(0)
        os.waitpid(first, 0)
    deadline = time.time() + 3
    while time.time() < deadline:
        now = read_json(os.path.join(d, "job.json")) or {}
        end = read_json(os.path.join(d, "exit.json"), 4096)
        if end or isinstance(now.get("pid"), int):
            say({"ok": True, "id": job["id"], "pid": now.get("pid"), "exit": end, "log": job_log(job), "forced": bool(busy)})
            return
        time.sleep(0.05)
    say({"ok": True, "id": job["id"], "pid": None, "exit": None, "log": job_log(job), "forced": bool(busy), "note": "started, its pid not seen yet"})


# ── stop, tail ───────────────────────────────────────────────────────────────


def stop(req):
    job_id = req.get("id")
    if not isinstance(job_id, str) or not ID_RE.match(job_id):
        return refuse("bad job id")
    job = read_json(os.path.join(job_dir(job_id), "job.json"))
    if not job:
        return refuse("no such job here")
    if read_json(os.path.join(job_dir(job_id), "exit.json"), 4096):
        return refuse("that job has ended")
    snap = snapshot()
    uid = os.getuid()
    pids = set(job_processes(snap, uid).get(job_id, []))
    if keeper_alive(job, snap):
        pids.update(descendants(job["keeper"], snap))
    pids.discard(job.get("keeper"))
    pids.discard(os.getpid())
    if not pids:
        return refuse("nothing of that job is running")
    by = req.get("by") if isinstance(req.get("by"), str) and NAME_RE.match(req.get("by")) else None
    kill = bool(req.get("kill"))
    write_json(os.path.join(job_dir(job_id), "stop.json"), {"by": by, "at": time.time(), "kill": kill})
    sent = 0
    for pid in sorted(pids):
        try:
            os.kill(pid, signal.SIGKILL if kill else signal.SIGTERM)
            sent += 1
        except OSError:
            pass
    say({"ok": True, "id": job_id, "signalled": sent, "signal": "KILL" if kill else "TERM"})


def tail(req):
    job_id = req.get("id")
    if not isinstance(job_id, str) or not ID_RE.match(job_id):
        return refuse("bad job id")
    job = read_json(os.path.join(job_dir(job_id), "job.json"))
    if not job:
        return refuse("no such job here")
    n = req.get("lines")
    n = n if isinstance(n, int) and 1 <= n <= 400 else 40
    lines = last_lines(job_log(job), n)
    say({"ok": True, "id": job_id, "lines": lines if lines is not None else [], "missing": lines is None})


def main(request):
    try:
        req = json.loads(request)
    except ValueError:
        return refuse("bad request")
    action = req.get("action") if isinstance(req, dict) else None
    handler = {"probe": probe, "start": start, "stop": stop, "tail": tail}.get(action)
    if not handler:
        return refuse("unknown action")
    handler(req)

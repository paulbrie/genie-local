"""servers: the project's work servers from this box (README.md): what each runs and for whom, and jobs started,
stopped and read so that the admin's Servers tab can say who started what, for which ticket.

Runs on this box as the owner's user. It talks to a server only through `ssh … python3 -I -` with remote.py on
stdin; the request is a JSON string literal at the end of that program, built here with json.dumps, so no name,
purpose, folder or argument ever passes through a shell, here or there. The command of a job is an argument list,
run without a shell (`bash -c '…'` is the job's own choice, then).
"""

import argparse
import concurrent.futures
import datetime
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import time

TOOL = os.path.dirname(os.path.realpath(__file__))
REMOTE = os.path.join(TOOL, "remote.py")
CONFIG_DIR = os.environ.get("MACHINES_DIR") or "/opt/project/.machines"
PROJECTS_ROOT = (os.environ.get("PROJECTS_ROOT") or "/opt/project/projects").rstrip("/")

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}\Z")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}\Z")
IPV4_RE = re.compile(r"^(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}\Z")
HOSTNAME_RE = re.compile(r"^(?=.{1,253}\Z)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\Z")
IPV6_RE = re.compile(r"^[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}\Z")
USER_RE = re.compile(r"^[a-z_][a-z0-9_.-]{0,31}\Z")
KEY_RE = re.compile(r"^(?:~/|/)[A-Za-z0-9._/@+-]{1,255}\Z")
NOTE_RE = re.compile(r"^[^\x00-\x1f\x7f]{0,120}\Z")
ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}\Z")
WHAT_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,200}\Z")
AS_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,64}\Z")
FOLDER_RE = re.compile(r"^(?:~|~/[^\x00-\x1f\x7f]{1,511}|/[^\x00-\x1f\x7f]{1,511})\Z")
MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,63}\Z")
SSH = "/usr/bin/ssh"
CONNECT_TIMEOUT = 5


class Refused(Exception):
    """A request that can't be carried out (bad input, no configuration, a server's no)."""


# ── configuration ────────────────────────────────────────────────────────────


def check_config(raw, source="config"):
    """A project's servers from its parsed JSON, every field checked: a list of {name, host, user, key, port, note}."""
    if not isinstance(raw, dict) or not isinstance(raw.get("servers"), list):
        raise Refused("%s: needs a \"servers\" list" % source)
    base = raw.get("ssh") or {}
    if not isinstance(base, dict):
        raise Refused("%s: \"ssh\" must be an object" % source)
    out, names = [], set()
    for i, s in enumerate(raw["servers"][:64]):
        where = "%s: servers[%d]" % (source, i)
        if not isinstance(s, dict):
            raise Refused("%s must be an object" % where)
        name, host = s.get("name"), s.get("host")
        if not isinstance(name, str) or not NAME_RE.match(name):
            raise Refused("%s: name must be lowercase letters, digits, - or _ (up to 32)" % where)
        if name in names:
            raise Refused("%s: the name %s is used twice" % (where, name))
        names.add(name)
        numeric = isinstance(host, str) and re.match(r"^[0-9.]+\Z", host)
        if not isinstance(host, str) or not (IPV4_RE.match(host) or (HOSTNAME_RE.match(host) and not numeric) or IPV6_RE.match(host)):
            raise Refused("%s: host must be an address or a host name" % where)
        user = s.get("user", base.get("user", "genie"))
        key = s.get("key", base.get("key"))
        port = s.get("port", base.get("port", 22))
        note = s.get("note", "")
        if not isinstance(user, str) or not USER_RE.match(user):
            raise Refused("%s: bad user" % where)
        if key is not None and (not isinstance(key, str) or not KEY_RE.match(key) or ".." in key.split("/")):
            raise Refused("%s: key must be a path (~/… or /…) to the private key" % where)
        if not isinstance(port, int) or isinstance(port, bool) or not 0 < port < 65536:
            raise Refused("%s: bad port" % where)
        if not isinstance(note, str) or not NOTE_RE.match(note):
            raise Refused("%s: note must be one line of up to 120 characters" % where)
        out.append({"name": name, "host": host, "user": user, "key": key, "port": port, "note": note})
    if not out:
        raise Refused("%s: no servers" % source)
    return out


def configs():
    try:
        return sorted(f[:-5] for f in os.listdir(CONFIG_DIR) if f.endswith(".json") and SLUG_RE.match(f[:-5]))
    except OSError:
        return []


def pick_project(asked, cwd, env):
    """The project: --project, SERVERS_PROJECT, the project the current folder is in, or the only one configured."""
    have = configs()
    want = asked or env.get("SERVERS_PROJECT")
    if want:
        if not SLUG_RE.match(want):
            raise Refused("bad project name")
        if want not in have:
            raise Refused("no servers configured for %s (%s/%s.json)" % (want, CONFIG_DIR, want))
        return want
    real = os.path.realpath(cwd)
    if real.startswith(PROJECTS_ROOT + "/"):
        slug = real[len(PROJECTS_ROOT) + 1:].split("/")[0]
        if slug in have:
            return slug
    if len(have) == 1:
        return have[0]
    if not have:
        raise Refused("no servers configured: see %s/README.md" % TOOL)
    raise Refused("which project? --project %s" % " | ".join(have))


def load(project):
    path = os.path.join(CONFIG_DIR, project + ".json")
    try:
        with open(path, "r") as f:
            raw = json.load(f)
    except (OSError, ValueError) as e:
        raise Refused("can't read %s: %s" % (path, e))
    return check_config(raw, path)


def server_named(servers, name):
    for s in servers:
        if s["name"] == name:
            return s
    raise Refused("no server %s (there are %s)" % (name, ", ".join(s["name"] for s in servers)))


# ── the remote program ───────────────────────────────────────────────────────


def program(request, source=None):
    """remote.py with its request appended as a Python string literal: JSON text, json.dumps'd again (ASCII-only,
    every quote and backslash escaped, which Python reads as the same string)."""
    if source is None:
        with open(REMOTE, "r") as f:
            source = f.read()
    return "%s\n\nmain(%s)\n" % (source, json.dumps(json.dumps(request, separators=(",", ":"))))


def ssh_argv(server):
    argv = [SSH, "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=%d" % CONNECT_TIMEOUT,
            "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "-o", "LogLevel=ERROR"]
    if server.get("key"):
        argv += ["-i", os.path.expanduser(server["key"]), "-o", "IdentitiesOnly=yes"]
    argv += ["-p", str(server["port"]), "-l", server["user"], "--", server["host"], "python3 -I -"]
    return argv


def call(server, request, timeout=30):
    """One request to one server: its JSON answer, or Refused saying why there was none."""
    try:
        r = subprocess.run(ssh_argv(server), input=program(request).encode(), stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise Refused("%s: no answer in %d s" % (server["name"], timeout))
    out = r.stdout.decode("utf-8", "replace").strip().splitlines()
    if r.returncode != 0 or not out:
        err = r.stderr.decode("utf-8", "replace").strip().splitlines()
        raise Refused("%s: %s" % (server["name"], (err[-1] if err else "exit %d" % r.returncode)[:300]))
    try:
        answer = json.loads(out[-1])
    except ValueError:
        raise Refused("%s: an answer that isn't JSON" % server["name"])
    if not isinstance(answer, dict):
        raise Refused("%s: an answer that isn't an object" % server["name"])
    return answer


# ── who is asking ────────────────────────────────────────────────────────────


def proc_argv(pid):
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            return [a.decode("utf-8", "replace") for a in f.read(8192).rstrip(b"\0").split(b"\0")]
    except OSError:
        return []


def proc_ppid(pid):
    try:
        with open("/proc/%d/stat" % pid, "rb") as f:
            s = f.read(4096).decode("utf-8", "replace")
        return int(s[s.rfind(")") + 2:].split()[1])
    except (OSError, ValueError, IndexError):
        return 0


def flag(argv, *names):
    for i, a in enumerate(argv):
        for name in names:
            if a == name and i + 1 < len(argv):
                return argv[i + 1]
            if a.startswith(name + "="):
                return a[len(name) + 1:]
    return None


def kind_of(chain):
    """Claude Code or Codex from the processes above this one (argv lists, nearest first), with the model when its
    command line names one."""
    for argv in chain:
        if not argv:
            continue
        exe = os.path.basename(argv[0])
        head = " ".join(argv[:2])
        if exe == "claude":
            model = flag(argv, "--model")
            return {"kind": "claude", "model": model if model and MODEL_RE.match(model) else None}
        if exe == "codex" or re.search(r"(?:@openai/codex|/codex)(?:/|\.js|\s|$)", head):
            model = flag(argv, "-m", "--model")
            return {"kind": "codex", "model": model if model and MODEL_RE.match(model) else None}
    return {"kind": "shell", "model": None}


def ancestry(pid):
    chain = []
    while pid > 1 and len(chain) < 40:
        chain.append(proc_argv(pid))
        pid = proc_ppid(pid)
    return chain


def parse_display(out):
    """`tmux display -p '#{session_id}\t#{session_created}\t#{session_name}'` → the admin terminal, or None."""
    parts = out.rstrip("\n").split("\t")
    if len(parts) != 3 or not re.match(r"^\$[0-9]{1,9}\Z", parts[0]) or not parts[1].isdigit():
        return None
    if not parts[2].startswith("admin-") or not AS_RE.match(parts[2][6:]):
        return None
    return {"name": parts[2][6:], "session": parts[0], "created": int(parts[1])}


def terminal(env):
    """The admin terminal this runs in (its tmux session admin-<name>), asked each time: a terminal can be renamed."""
    pane = env.get("TMUX_PANE", "")
    if not re.match(r"^%[0-9]{1,9}\Z", pane):
        return None
    try:
        r = subprocess.run(["tmux", "display-message", "-p", "-t", pane, "#{session_id}\t#{session_created}\t#{session_name}"],
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return parse_display(r.stdout.decode("utf-8", "replace")) if r.returncode == 0 else None


def who(as_name, env):
    me = terminal(env)
    if as_name:
        if not AS_RE.match(as_name):
            raise Refused("--as must be one line of up to 64 characters")
        me = {"name": as_name}
    if not me:
        raise Refused("not in one of the admin's terminals: pass --as <your name> so the job says who started it")
    k = kind_of(ancestry(os.getppid()))
    if k["kind"] == "shell" and env.get("CLAUDECODE") == "1":
        k["kind"] = "claude"
    me["kind"] = k["kind"]
    if k["model"]:
        me["model"] = k["model"]
    return me


# ── commands ─────────────────────────────────────────────────────────────────


def gb(n):
    """In GB as free -g and df -h count them (2^30 bytes)."""
    g = n / float(1 << 30)
    return "%.0f" % g if g >= 10 else "%.1f" % g


def ago(seconds):
    seconds = max(0, int(seconds))
    if seconds < 90:
        return "%d s" % seconds
    if seconds < 5400:
        return "%d min" % round(seconds / 60.0)
    if seconds < 48 * 3600:
        return "%d h %02d min" % (seconds // 3600, seconds % 3600 // 60)
    return "%d days" % (seconds // 86400)


def clock(epoch):
    return datetime.datetime.fromtimestamp(epoch).strftime("%H:%M" if time.time() - epoch < 20 * 3600 else "%d %b %H:%M")


def clean(s, n=160):
    return "".join(c if c.isprintable() else " " for c in str(s))[:n]


def last_line(log):
    tail = (log or {}).get("tail") or (log or {}).get("head") or ""
    lines = [l for l in tail.replace("\r", "\n").split("\n") if l.strip()]
    return clean(lines[-1], 160) if lines else None


def job_line(entry, now):
    job = entry["job"]
    agent = (job.get("agent") or {}).get("name") or "?"
    bits = [clean(job.get("what"), 80), agent]
    if job.get("ticket"):
        bits.append("#%s" % job["ticket"])
    started = job.get("started") or now
    if entry["state"] == "running":
        bits.append("since %s (%s)" % (clock(started), ago(now - started)))
    else:
        end = entry.get("exit") or {}
        took = (end.get("ended") or now) - started
        if entry["state"] == "lost":
            bits.append("ended without a word (the server restarted?)")
        elif entry.get("stop"):
            by = clean((entry["stop"] or {}).get("by"), 40)
            bits.append("stopped%s after %s" % (" by " + by if by else "", ago(took)))
        elif end.get("signal"):
            bits.append("ended by signal %s after %s" % (end["signal"], ago(took)))
        elif end.get("code") == 0:
            bits.append("ok after %s" % ago(took))
        else:
            bits.append("failed (exit %s) after %s" % (end.get("code"), ago(took)))
    return "%s  %s" % (job["id"], " · ".join(bits))


def probe_all(servers):
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(servers))) as pool:
        futures = {s["name"]: pool.submit(call, s, {"action": "probe"}, 20) for s in servers}
        out = {}
        for name, fut in futures.items():
            try:
                out[name] = fut.result()
            except Refused as e:
                out[name] = {"error": str(e)}
        return out


def cmd_list(args, servers):
    answers = probe_all(servers if not args.server else [server_named(servers, args.server)])
    if args.json:
        print(json.dumps(answers, indent=1))
        return 0
    for name, a in answers.items():
        if "error" in a:
            print("%-4s unreachable  %s" % (name, a["error"]))
            continue
        running = [e for e in a.get("jobs", []) if e.get("state") == "running"]
        found = a.get("found", [])
        state = "working" if running or found else "free"
        mem = a.get("mem", {})
        disk = (a.get("disks") or [{}])[0]
        print("%-4s %-8s CPU %3s%%  memory %s of %s GB  disk %s of %s GB" % (
            name, state, "?" if a.get("cpu") is None else int(round(a["cpu"])),
            gb(mem.get("total", 0) - mem.get("available", 0)), gb(mem.get("total", 0)),
            gb(disk.get("total", 0) - disk.get("free", 0)), gb(disk.get("total", 0))))
        now = a.get("now", time.time())
        for e in running:
            print("     " + job_line(e, now))
            line = last_line(e.get("log"))
            if line:
                print("       " + line)
        for f in found:
            print("     found pid %s (agent unknown, %s): %s · since %s" % (
                f.get("pid"), clean(f.get("via"), 40), clean(" ".join(f.get("argv") or []), 100), clock(f.get("started", now))))
    return 0


def cmd_jobs(args, servers):
    a = call(server_named(servers, args.server), {"action": "probe"})
    now = a.get("now", time.time())
    jobs = a.get("jobs", [])
    if not jobs:
        print("no jobs recorded on %s" % args.server)
    for e in jobs:
        print(job_line(e, now))
    return 0


def cmd_run(args, servers):
    server = server_named(servers, args.server)
    command = list(args.command)
    if not command:
        raise Refused("no command: servers run <server> --ticket N --what \"…\" --folder ~/x -- <command> …")
    if not WHAT_RE.match(args.what or ""):
        raise Refused("--what must be one line of up to 200 characters, in plain words")
    if args.ticket.lower() in ("none", "-"):
        ticket = None
    elif args.ticket.lstrip("#").isdigit() and 0 < int(args.ticket.lstrip("#")) < 10 ** 9:
        ticket = int(args.ticket.lstrip("#"))
    else:
        raise Refused("--ticket must be a ticket number (or none)")
    if not FOLDER_RE.match(args.folder):
        raise Refused("--folder must be ~, ~/… or an absolute path in the server's home folder")
    if args.log is not None and (args.log.startswith("/") or ".." in args.log.split("/") or not args.log.strip()):
        raise Refused("--log must be a path inside --folder, such as runs/x.log")
    request = {
        "action": "start",
        "id": "%s-%s" % (time.strftime("%Y%m%d-%H%M%S", time.gmtime()), secrets.token_hex(2)),
        "what": args.what,
        "ticket": ticket,
        "project": args.project_slug,
        "agent": who(args.as_name, os.environ),
        "folder": args.folder,
        "command": command,
        "log": args.log,
        "force": args.force,
        "box": socket.gethostname(),
    }
    a = call(server, request, 60)
    if not a.get("ok"):
        print("%s: %s" % (server["name"], clean(a.get("error"), 300)), file=sys.stderr)
        for b in a.get("busy") or []:
            print("  busy with: %s%s" % (clean(b.get("what"), 120), " (%s)" % clean(b.get("agent"), 64) if b.get("agent") else " (agent unknown)"), file=sys.stderr)
        return 3 if a.get("busy") else 2
    end = a.get("exit")
    if end:
        print("%s: job %s ended at once: %s" % (server["name"], a["id"], clean(end.get("error") or "exit %s" % end.get("code"), 300)))
        return 1
    print("%s: started job %s%s; its log: %s" % (server["name"], a["id"], " (pid %s)" % a["pid"] if a.get("pid") else "", clean(a.get("log"), 300)))
    if a.get("forced"):
        print("(started beside other work, as --force asked)")
    print("see it: servers log %s %s · stop it: servers stop %s %s" % (server["name"], a["id"], server["name"], a["id"]))
    return 0


def cmd_stop(args, servers):
    if not ID_RE.match(args.id):
        raise Refused("a job id looks like 20261217-190102-ab12")
    me = who(args.as_name, os.environ) if args.as_name else terminal(os.environ)
    a = call(server_named(servers, args.server), {"action": "stop", "id": args.id, "kill": args.kill, "by": me["name"] if me else None})
    if not a.get("ok"):
        raise Refused("%s: %s" % (args.server, clean(a.get("error"), 300)))
    print("%s: sent %s to %d process%s of job %s%s" % (
        args.server, "SIGKILL" if args.kill else "SIGTERM", a["signalled"], "" if a["signalled"] == 1 else "es", args.id,
        "" if args.kill else " (it ends when they have; lite:train finishes the generation under way first)"))
    return 0


def cmd_log(args, servers):
    if not ID_RE.match(args.id):
        raise Refused("a job id looks like 20261217-190102-ab12")
    a = call(server_named(servers, args.server), {"action": "tail", "id": args.id, "lines": args.lines})
    if not a.get("ok"):
        raise Refused("%s: %s" % (args.server, clean(a.get("error"), 300)))
    if a.get("missing"):
        print("(no log yet)")
    for line in a.get("lines") or []:
        print(clean(line, 500))
    return 0


def parser():
    p = argparse.ArgumentParser(prog="servers", description="A project's work servers: what each runs, for whom; start, stop and read jobs.")
    p.add_argument("--project", help="the project (default: the folder you're in, or the only one configured)")
    sub = p.add_subparsers(dest="cmd")
    s = sub.add_parser("list", help="every server: free or working, CPU, memory, disk, what runs and for whom")
    s.add_argument("server", nargs="?")
    s.add_argument("--json", action="store_true", help="the servers' answers as they are")
    s = sub.add_parser("jobs", help="the jobs recorded on a server, running and recent")
    s.add_argument("server")
    s = sub.add_parser("run", help="start a job on a server (refused when it's busy, unless --force); the command after --",
                       usage="servers run SERVER --ticket N --what TEXT --folder DIR [--log FILE] [--force] [--as NAME] -- COMMAND ...")
    s.add_argument("server")
    s.add_argument("--ticket", required=True, help="the ticket it's for (a number, or none)")
    s.add_argument("--what", required=True, help="what it does, in plain words for the owner (\"Training run g-s5: the Sentinel weighted\")")
    s.add_argument("--folder", required=True, help="where it runs on the server (~/armata)")
    s.add_argument("--log", help="its log inside --folder (runs/g-s5.log); default: beside its record")
    s.add_argument("--force", action="store_true", help="start even though the server is busy")
    s.add_argument("--as", dest="as_name", help="who you are, outside the admin's terminals")
    s = sub.add_parser("stop", help="ask a job to stop (SIGTERM to each of its processes), --kill to end it")
    s.add_argument("server")
    s.add_argument("id")
    s.add_argument("--kill", action="store_true")
    s.add_argument("--as", dest="as_name", help="who you are, outside the admin's terminals")
    s = sub.add_parser("log", help="a job's last log lines")
    s.add_argument("server")
    s.add_argument("id")
    s.add_argument("-n", "--lines", type=int, default=40)
    return p


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    # (the job's command is everything after the first --, never read as options of ours)
    command = argv[argv.index("--") + 1:] if "--" in argv else []
    argv = argv[:argv.index("--")] if "--" in argv else argv
    args = parser().parse_args(argv)
    args.command = command
    if not args.cmd:
        parser().print_help()
        return 2
    try:
        args.project_slug = pick_project(args.project, os.getcwd(), os.environ)
        servers = load(args.project_slug)
        if getattr(args, "lines", 40) is not None and not 1 <= getattr(args, "lines", 40) <= 400:
            raise Refused("--lines: 1 to 400")
        return {"list": cmd_list, "jobs": cmd_jobs, "run": cmd_run, "stop": cmd_stop, "log": cmd_log}[args.cmd](args, servers)
    except Refused as e:
        print("servers: %s" % e, file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130

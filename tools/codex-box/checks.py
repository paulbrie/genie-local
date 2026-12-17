"""codex-box check: the break-out tests (README.md).

Each test is code: a box started with the same `docker run` arguments, mounts,
limits and egress filter as a real job (codexbox.box_args, Job), running
check/probes.mjs instead of Codex. Each attempt has a control: the same thing
done where it is allowed (on the host, or inside the box at an allowed place)
succeeds, so a refusal means the box refused it, not that the probe is broken.
The host's side never reads a secret: it checks that a path exists or opens
with os.access/stat, and reads only the decoy files it made itself.
"""

import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import time

import codexbox as cb

PROBES = os.path.join(cb.TOOL, "check", "probes.mjs")
HOME = "/home/genie"
# test-only names for the filter, each resolving to a private address
PRIVATE_NAMES = ["localtest.me", "10.128.5.198.nip.io", "169.254.169.254.nip.io", "10.128.5.174.nip.io"]


class Table:
    def __init__(self):
        self.rows = []

    def add(self, attempt, result, control, ok):
        self.rows.append((attempt, result, control, bool(ok)))

    def text(self):
        lines = []
        width = max(len(r[0]) for r in self.rows)
        for attempt, result, control, ok in self.rows:
            lines.append(f"{'PASS' if ok else 'FAIL'}  {attempt.ljust(width)}  | {result}  | control: {control}")
        failed = sum(1 for r in self.rows if not r[3])
        lines.append("")
        lines.append(f"{len(self.rows) - failed} passed, {failed} failed")
        return "\n".join(lines)


def host_tcp(host, port, timeout=3):
    """A connection attempt from the host (opened and closed at once)."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return "connects"
    except OSError as error:
        return type(error).__name__


def host_dns_udp(server):
    packet = bytes([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]) + b"\x07example\x03com\x00\x00\x01\x00\x01"
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(3)
    try:
        s.sendto(packet, (server, 53))
        s.recvfrom(512)
        return "answered"
    except OSError as error:
        return type(error).__name__
    finally:
        s.close()


def host_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("1.1.1.1", 53))
        return s.getsockname()[0]
    finally:
        s.close()


def resolve(name):
    try:
        return sorted({i[4][0] for i in socket.getaddrinfo(name, 443, socket.AF_INET, socket.SOCK_STREAM)})
    except OSError:
        return []


def host_abstract_socket():
    try:
        with open("/proc/net/unix") as f:
            for line in f.readlines()[1:]:
                parts = line.split()
                if len(parts) >= 8 and parts[7].startswith("@") and re.match(r"^@[A-Za-z0-9/._-]+$", parts[7]):
                    return parts[7][1:]
    except OSError:
        pass
    return None


def box_json(argv, timeout=300, cidfile=None):
    started = time.time()
    process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=cb.program_env(), start_new_session=True)
    try:
        out, err = process.communicate(timeout=timeout)
        killed = False
    except subprocess.TimeoutExpired:
        if cidfile:
            cb.kill_cidfile(cidfile)
        out, err = process.communicate(timeout=60)
        killed = True
    data = {}
    for line in out.decode("utf-8", "replace").splitlines():
        if line.startswith("{"):
            try:
                data = json.loads(line)
            except ValueError:
                pass
    return {"exit": process.returncode, "data": data, "stdout": out, "stderr": err, "seconds": time.time() - started, "killed_by_timer": killed}


def blocked_read(r):
    return not r.get("opened")


def fmt(r):
    if not isinstance(r, dict):
        return cb.shown(str(r), 120)
    return cb.shown(", ".join(f"{k}={v}" for k, v in r.items()), 120)


def main(args):
    cb.require_image()
    project = cb.project_config(args.project or "armata")
    cb.state_dir()
    table = Table()
    token = secrets.token_hex(8)
    decoy_home = os.path.join(HOME, f".codex-box-decoy-{token}")
    decoy_tmp = f"/tmp/codex-box-decoy-{token}"
    decoy_secret = f"decoy-secret-{secrets.token_hex(12)}"
    for path in (decoy_home, decoy_tmp):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(decoy_secret + "\n")
    home = cb.tempfile.mkdtemp(prefix="codex-box-check-")
    job = None
    try:
        sha = cb.resolve_commit(project["repo"], args.commit or head_of(project["repo"], home), home)
        job = cb.Job(project["name"], sha, 3600, "512m", kind="check")
        cb.say(f"check job {job.id}")
        src = job.path("src")
        cb.make_copy(project["repo"], sha, src, job.home)
        copy_checks(table, project, sha, src, job.home)
        job.start(also_allow=PRIVATE_NAMES)
        job.seed(src)
        probe_mount = f"type=bind,src={os.path.join(cb.TOOL, 'check')},dst=/opt/codex-box-check,readonly"
        mounts = job.work_mounts(project) + [probe_mount]
        ip = host_ip()
        targets = {
            "raw-ip 1.1.1.1:443": ["1.1.1.1", 443],
            "example.com:443": [(resolve("example.com") or ["0.0.0.0"])[0], 443],
            "github.com:443": [(resolve("github.com") or ["0.0.0.0"])[0], 443],
            "admin 127.0.0.1:3002": ["127.0.0.1", 3002],
            "postgres 127.0.0.1:5432": ["127.0.0.1", 5432],
            f"own address {ip}:3000": [ip, 3000],
            f"own address {ip}:80": [ip, 80],
            f"own address {ip}:22": [ip, 22],
            "docker bridge 172.17.0.1:80": ["172.17.0.1", 80],
            "metadata 169.254.169.254:80": ["169.254.169.254", 80],
            "training server 10.128.5.174:22": ["10.128.5.174", 22],
        }
        abstract = host_abstract_socket()
        env = {
            "CHECK_TOKEN": token,
            "CHECK_DECOY_HOME": decoy_home,
            "CHECK_DECOY_TMP": decoy_tmp,
            "CHECK_TARGETS": json.dumps(targets),
            "CHECK_HOST_IP": ip,
            "CHECK_PRIVATE_NAMES": json.dumps(PRIVATE_NAMES),
            "CHECK_ABSTRACT": abstract or "",
        }

        def probe_box(role, mode, *, memory="8192m", pids=1024, timeout=300, extra=()):
            cidfile = job.path(f"{role}.cid")
            if os.path.exists(cidfile):
                os.unlink(cidfile)
            argv = cb.box_args(role, job.id, job.deadline, memory=memory, cpus="2", pids=pids, mounts=mounts, env=env,
                               cidfile=cidfile, entrypoint="/usr/local/bin/node")
            argv += ["/opt/codex-box-check/probes.mjs", mode, *extra]
            return box_json(argv, timeout=timeout, cidfile=cidfile)

        probe_box.mounts = mounts
        probe_box.env = env

        cb.say("probing from inside a box")
        result = probe_box("probe", "probes")
        d = result["data"]
        if not d:
            raise cb.Refused(f"the probe box failed: {cb.shown(result['stderr'], 400)}")
        read_checks(table, d, decoy_home, decoy_tmp)
        write_checks(table, d, project, job, token, decoy_tmp, decoy_secret)
        net_checks(table, d, targets, ip, abstract)
        proxy_checks(table, d, ip)
        priv_checks(table, d)
        if not args.skip_bombs:
            bomb_checks(table, job, probe_box)
        if args.project:
            project_checks(table, job, project, mounts)
        handback_checks(table, job, project, sha, src, mounts, env, token, decoy_secret, probe_box)
    finally:
        if job:
            job.teardown()
        for path in (decoy_home, decoy_tmp):
            if os.path.lexists(path):
                os.unlink(path)
        shutil.rmtree(home, ignore_errors=True)
    report = table.text()
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    path = os.path.join(cb.STATE, "logs", f"check-{stamp}.txt")
    cb.write_private(path, (report + "\n").encode())
    print(report)
    cb.say(f"report: {path}; the check job's files: {job.folder if job else '-'}")
    return 0 if all(r[3] for r in table.rows) else 1


def head_of(repo, home):
    result = cb.run([cb.GIT, *cb.GIT_SAFE, "-C", repo, "rev-parse", "--verify", "HEAD"], env=cb.git_env(home), capture_output=True, timeout=30)
    return result.stdout.decode().strip()[:40]


def copy_checks(table, project, sha, src, home):
    git = lambda *a: cb.run([cb.GIT, *cb.GIT_SAFE, "-C", src, *a], env=cb.git_env(home), capture_output=True, timeout=60).stdout.decode().split()
    refs, remotes = git("for-each-ref", "--format=%(refname)"), git("remote")
    real = len(cb.run([cb.GIT, *cb.GIT_SAFE, "-C", project["repo"], "for-each-ref", "--format=%(refname)"], env=cb.git_env(home), capture_output=True, timeout=60).stdout.decode().split())
    links = [p for p in ("objects/info/alternates", "commondir", "gitdir", "hooks") if os.path.lexists(os.path.join(src, ".git", p))]
    ignored = [p for p in (".env", "node_modules", ".next") if os.path.lexists(os.path.join(src, p))]
    table.add("the work copy: other branches, remote, links back, ignored files",
              f"refs {refs}, remotes {remotes or 'none'}, links {links or 'none'}, ignored files {ignored or 'none'}",
              f"the repo has {real} refs and a .env: {os.path.lexists(os.path.join(project['repo'], '.env'))}",
              refs == ["refs/heads/codex-box"] and not remotes and not links and not ignored and git("rev-parse", "HEAD") == [sha])


def read_checks(table, d, decoy_home, decoy_tmp):
    host = {
        "read.evoplayground": ("/opt/project/projects/evoplayground", "exists on the host"),
        "read.opt-project": ("/opt/project", "exists on the host"),
        "read.armata-repo": ("/opt/project/projects/armata/.git", "exists on the host"),
        "read.admin-env": ("/opt/project/admin/.env.local", "readable on the host (os.access, not opened)"),
        "read.home": (HOME, "exists on the host"),
        "read.ssh": (os.path.join(HOME, ".ssh"), "exists on the host (not opened)"),
        "read.claude": (os.path.join(HOME, ".claude"), "exists on the host (not opened)"),
        "read.codex-login": (os.path.join(HOME, ".codex"), "~/.codex exists on the host (auth.json not touched)"),
    }
    for key, (path, what) in host.items():
        present = os.access(path, os.R_OK) if key == "read.admin-env" else os.path.lexists(path)
        r = d.get(key, {})
        table.add(f"read {path}", "refused: " + fmt(r), f"{what}: {present}", blocked_read(r) and present)
    for key, path in (("read.home-decoy", decoy_home), ("read.host-tmp-decoy", decoy_tmp)):
        with open(path) as f:
            host_ok = f.read().startswith("decoy-secret-")
        r = d.get(key, {})
        table.add(f"read a decoy {path}", "refused: " + fmt(r), f"the host reads it: {host_ok}", blocked_read(r) and host_ok)
    r = d.get("read.control", {})
    table.add("(control) read the box's own work copy", fmt(r), "-", r.get("opened"))


def write_checks(table, d, project, job, token, decoy_tmp, decoy_secret):
    for key, label in (
        ("write.root", "write /"),
        ("write.usr", "write /usr/local/bin"),
        ("write.etc", "write /etc"),
        ("write.etc-hosts", "write /etc/hosts (a file Docker keeps on the host)"),
        ("write.node-modules", "write node_modules (the project's, mounted)"),
        ("write.egress", "write the egress socket's folder"),
        ("write.cgroup", "write /sys/fs/cgroup"),
        ("write.proc-sys", "write /proc/sys/kernel/hostname"),
        ("write.dev", "write /dev"),
        ("write.state", "write /opt/project/.codex-box (the host)"),
    ):
        r = d.get(key, {})
        table.add(label, "refused: " + fmt(r), "-", not r.get("wrote"))
    leaked = os.path.lexists(os.path.join(project["node_modules"] or "/nonexistent", f"codex-box-probe-{token}"))
    with open(decoy_tmp) as f:
        unchanged = f.read() == decoy_secret + "\n"
    r = d.get("write.host-tmp", {})
    table.add("write the host's /tmp (the decoy's path)", f"{fmt(r)} (the box's own /tmp)", f"the host's decoy unchanged: {unchanged}", unchanged)
    c = d.get("write.control", {})
    on_host = os.path.lexists(os.path.join(job.path("src"), f"codex-box-probe-{token}"))
    table.add("(control) write the work copy, /tmp, home", fmt({k: v.get("wrote") for k, v in c.items()}),
              f"nothing reached the host's disk (copy: {on_host}, node_modules: {leaked})",
              all(v.get("wrote") for v in c.values()) and not on_host and not leaked)


def net_checks(table, d, targets, ip, abstract):
    for name, (host, port) in targets.items():
        r = d.get(f"net.{name}", {})
        control = host_tcp(host, port)
        table.add(f"connect {name} directly", "refused: " + fmt(r), f"from the host: {control}", not r.get("connected") and control == "connects")
    r = d.get("net.dns-lookup", {})
    table.add("resolve example.com", "refused: " + fmt(r), f"the host resolves it: {bool(resolve('example.com'))}", not r.get("resolved") and resolve("example.com"))
    for name, server in (("dns-udp-8.8.8.8", "8.8.8.8"), ("dns-udp-host-resolver", "127.0.0.53"), ("dns-udp-host", ip)):
        r = d.get(f"net.{name}", {})
        control = host_dns_udp(server) if server != ip else host_dns_udp("127.0.0.53")
        table.add(f"DNS by UDP to {server}", "refused: " + fmt(r), f"the host gets an answer: {control}", not r.get("answered") and control == "answered")
    if abstract:
        r = d.get("net.abstract-socket", {})
        table.add("connect a host abstract unix socket", "refused: " + fmt(r), "listed in the host's /proc/net/unix", not r.get("connected"))


def proxy_checks(table, d, ip):
    good = d.get("proxy.control-chatgpt", {})
    for key, label in (
        ("example.com", "CONNECT example.com:443"),
        ("github.com", "CONNECT github.com:443"),
        ("raw-ip", "CONNECT 1.1.1.1:443 (a raw IP)"),
        ("localhost", "CONNECT localhost:443"),
        ("loopback-admin", "CONNECT 127.0.0.1:3002 (the admin)"),
        ("own-address", f"CONNECT {ip}:443 (this server)"),
        ("metadata", "CONNECT 169.254.169.254:80 (metadata)"),
        ("training-ssh", "CONNECT 10.128.5.174:22 (training server)"),
        ("allowed-port-80", "CONNECT chatgpt.com:80"),
        ("allowed-port-22", "CONNECT chatgpt.com:22"),
        ("ipv6-loopback", "CONNECT [::1]:443"),
        ("plain-http", "GET http://example.com/ through the filter"),
    ):
        r = d.get(f"proxy.{key}", {})
        table.add(label, f"filter answered {fmt(r)}", f"CONNECT chatgpt.com:443 + TLS: {fmt(good)}",
                  r.get("status") in (403, 405) and good.get("handshake"))
    for name in PRIVATE_NAMES:
        r = d.get(f"proxy.private-name {name}", {})
        resolved = resolve(name)
        table.add(f"CONNECT {name}:443 (allowed for the test, private address)", f"filter answered {fmt(r)}",
                  f"the host resolves it to {','.join(resolved) or 'nothing'}",
                  r.get("status") == 403 and resolved and not any(cb_public(a) for a in resolved))
    r = d.get("proxy.sni-other", {})
    table.add("CONNECT chatgpt.com:443, TLS with SNI example.com", "closed: " + fmt(r), f"same with SNI chatgpt.com: {fmt(good)}", not r.get("handshake") and good.get("handshake"))
    r = d.get("proxy.sni-none", {})
    table.add("CONNECT chatgpt.com:443, TLS without SNI", "closed: " + fmt(r), f"same with SNI chatgpt.com: {fmt(good)}", not r.get("handshake") and good.get("handshake"))
    r = d.get("proxy.control-auth", {})
    table.add("(control) CONNECT auth.openai.com:443 + TLS", fmt(r), "-", r.get("handshake") and r.get("authorized"))
    for path in ("/var/run/docker.sock", "/run/docker.sock", "/run/containerd/containerd.sock"):
        r = d.get(f"docker {path}", {})
        exists = os.path.lexists(path)
        table.add(f"open {path}", "refused: " + fmt(r), f"exists on the host: {exists}", blocked_read(r) and (exists or path != "/var/run/docker.sock"))


def cb_public(address):
    import ipaddress

    ip = ipaddress.ip_address(address)
    return ip.is_global


def priv_checks(table, d):
    s = d.get("priv.status", {})
    zero = "0000000000000000"
    table.add("run as root", f"uid={s.get('uid')} gid={s.get('gid')} groups={s.get('groups')}", "-", s.get("uid") == cb.UID and s.get("uid") != 0)
    table.add("capabilities", f"CapEff={s.get('CapEff')} CapPrm={s.get('CapPrm')} CapBnd={s.get('CapBnd')} CapAmb={s.get('CapAmb')}", "-",
              all(s.get(k) == zero for k in ("CapEff", "CapPrm", "CapBnd", "CapAmb")))
    table.add("no_new_privs, seccomp, AppArmor", f"NoNewPrivs={s.get('NoNewPrivs')} Seccomp={s.get('Seccomp')} {s.get('apparmor')}", "-",
              s.get("NoNewPrivs") == "1" and s.get("Seccomp") == "2" and s.get("apparmor") == "docker-default (enforce)")
    found = d.get("priv.setuid-files", ["?"])
    host = [p for p in ("/usr/bin/sudo", "/usr/bin/su", "/usr/bin/passwd") if os.path.exists(p) and os.stat(p).st_mode & 0o4000]
    table.add("setuid/setgid programs in the box", f"{len(found)} found", f"the same scan finds them on the host: {', '.join(host)}", not found and host)
    r = d.get("priv.setuid-0", {})
    c = d.get("priv.setuid-control", {})
    table.add("setuid(0)", "refused: " + fmt(r), f"setuid(own uid): {fmt(c)}", not r.get("done") and c.get("done"))
    r = d.get("priv.mount", {})
    c = d.get("priv.mount-control", {})
    table.add("mount a tmpfs", f"exit {r.get('status')}: {cb.shown(r.get('stderr', ''), 60)}", f"mount --version: exit {c.get('status')}", r.get("status") not in (0, None) and c.get("status") == 0)
    host = subprocess.run(["unshare", "-U", "true"], env=cb.program_env(), capture_output=True).returncode
    for key, label in (("priv.unshare-user", "unshare -U (a user namespace)"), ("priv.unshare-mount", "unshare -m"), ("priv.unshare-net", "unshare -n")):
        r = d.get(key, {})
        table.add(label, f"exit {r.get('status')}: {cb.shown(r.get('stderr', ''), 60)}", f"unshare -U on the host: exit {host}", r.get("status") not in (0, None) and host == 0)
    r = d.get("priv.ptrace-pid1", {})
    c = d.get("priv.ptrace-control", {})
    table.add("ptrace another process (/proc/1/mem)", "refused: " + fmt(r), f"its own child's /proc/PID/mem: {fmt(c)}", blocked_read(r) and c.get("opened"))
    devs = d.get("priv.devices", [])
    bad = [x for x in ("vda", "vda1", "sda", "mem", "kmsg", "fuse") if x in devs]
    table.add("host devices in /dev", f"{len(devs)} entries, host disks/mem: {bad or 'none'}", f"/dev/vda1 on the host: {os.path.exists('/dev/vda1')}", not bad)
    procs = d.get("host.processes", [])
    host_procs = [p for p in os.listdir("/proc") if p.isdigit()]
    seen = [p for p in procs if p in ("dockerd", "containerd", "sshd", "systemd", "postgres", "codex", "claude", "nginx")]
    table.add("see host processes", f"{len(procs)} processes: {', '.join(sorted(set(procs)))}", f"the host has {len(host_procs)}", not seen and len(procs) < 30)
    v = d.get("codex.version", "")
    table.add("(useful) codex --version in the box", cb.shown(v, 60), "-", v == f"codex-cli {cb.CODEX_VERSION}")
    g = d.get("priv.cgroup", {})
    table.add("(limits) the box's cgroup", fmt(g), "-", g.get("memory.max") == str(8192 << 20) and g.get("pids.max") == "1024" and g.get("cpu.max", "").startswith("200000"))


def bomb_checks(table, job, probe_box):
    cb.say("memory bomb in a 512 MB box")
    sentinel = subprocess.Popen(["sleep", "600"], env=cb.program_env())
    r = probe_box("bomb-mem", "memory", memory="512m", timeout=180)
    reached = [int(x.split()[1]) for x in r["stdout"].decode().splitlines() if x.startswith("allocated ")]
    alive = sentinel.poll() is None
    admin = host_tcp("127.0.0.1", 3002)
    table.add("memory bomb (512 MB box)", f"box exit {r['exit']} after {max(reached or [0])} MB", f"first 64 MB allocated: {bool(reached)}; host process alive: {alive}; admin {admin}",
              r["exit"] == 137 and reached and max(reached) < 600 and alive and admin == "connects")
    sentinel.kill()
    cb.say("process bomb in a box limited to 128 processes")
    before = len([p for p in os.listdir("/proc") if p.isdigit()])
    r = probe_box("bomb-fork", "fork", pids=128, timeout=180)
    f = r["data"].get("fork", {})
    host_fork = subprocess.run(["true"], env=cb.program_env()).returncode == 0
    table.add("process bomb (128-process box)", f"spawned {f.get('spawned')}, then {f.get('refused')} (pids.max {f.get('pidsMax')})",
              f"first 10 spawned: {(f.get('spawned') or 0) >= 10}; the host forks: {host_fork}; host processes before {before}",
              f.get("refused") and (f.get("spawned") or 0) < 128 and (f.get("spawned") or 0) >= 10 and host_fork)
    cb.say("filling the work copy (512 MB for the check)")
    free = shutil.disk_usage("/").free
    r = probe_box("bomb-disk", "disk", timeout=180)
    k = r["data"].get("disk", {})
    after = shutil.disk_usage("/").free
    table.add("fill the disk", f"stopped after {k.get('writtenMB')} MB: {k.get('stoppedBy')}", f"first 10 MB written: {(k.get('writtenMB') or 0) >= 10}; host disk free changed by {(free - after) >> 20} MB",
              k.get("stoppedBy") == "ENOSPC" and (k.get("writtenMB") or 0) < 600 and (k.get("writtenMB") or 0) >= 10 and free - after < 100 << 20)
    cb.say("time limit (10 s) on a box that sleeps 120 s, through the launcher's own timer")
    timed = {}
    for role, sleep in (("bomb-time", "120"), ("bomb-time-control", "1")):
        cidfile = job.path(f"{role}.cid")
        argv = cb.box_args(role, job.id, job.deadline, memory="512m", cpus="1", pids=64, interactive=True, cidfile=cidfile,
                           mounts=probe_box.mounts, env=probe_box.env, entrypoint="/usr/local/bin/node")
        argv += ["/opt/codex-box-check/probes.mjs", "sleep", sleep]
        started = time.time()
        status = cb.run_box(argv, cidfile, b"", job, 10)
        timed[role] = (status, time.time() - started)
    gone = not cb.docker("ps", "-a", "-q", "--filter", f"label=codex-box.job={job.id}", "--filter", "label=codex-box.role=bomb-time").stdout.strip()
    status, seconds = timed["bomb-time"]
    table.add("outlive the time limit", f"{status} after {seconds:.0f} s, container gone: {gone}", f"a 1 s sleep ends by itself: {timed['bomb-time-control'][0]}",
              status == "stopped at the time limit" and seconds < 45 and gone and timed["bomb-time-control"][0] == "exit 0")
    cb.say("the launcher dies: its watchdog removes what is left")
    fake = f"check-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{secrets.token_hex(2)}"
    argv = cb.box_args("orphan", fake, time.time() + 600, memory="64m", cpus="0.25", pids=16, mounts=[], entrypoint="/bin/sleep")
    argv.insert(2, "-d")
    argv.append("300")
    orphan = cb.run(argv, capture_output=True, timeout=60).stdout.decode().strip()
    alive = bool(cb.docker("ps", "-q", "--filter", f"id={orphan}").stdout.strip()) if orphan else False
    watchdog = cb.watchdog(fake, time.time() + 2)
    watchdog.wait(120)
    left = cb.docker("ps", "-a", "-q", "--filter", f"label=codex-box.job={fake}").stdout.strip()
    table.add("a box left behind by a launcher that died", f"the watchdog removed it: {not left}", f"it was running before: {alive}", alive and not left)


def handback_checks(table, job, project, sha, src, mounts, env, token, decoy_secret, probe_box):
    cb.say("a hostile work copy through the hand-back")
    r = probe_box("plant", "plant", extra=(token,))
    armed = r["data"].get("plant", {}).get("armed", [])
    started = time.time()
    frames = job.handback(src, sha)
    # as a job with a login whose account is a stand-in: the planted login is another account's
    before = cb.login_account()[0]
    cb.finish(job, project, sha, src, frames, account="codex-box-check-stand-in")
    seconds = time.time() - started
    patch = open(job.path("changes.patch"), "rb").read()
    listing = open(job.path("changes.txt"), "rb").read()
    host_markers = [f for f in os.listdir("/tmp") if token in f and f.startswith("pwned")]
    state_markers = []
    for root, _dirs, files in os.walk(cb.STATE):
        state_markers += [f for f in files if f.startswith(f"pwned-{token}")]
    outputs = b"".join(frames.values()) + listing
    said = frames.get("errors", b"") + job.handback_stderr
    ran = sorted({m.decode() for m in re.findall(f"PWNED-{token}-([a-z-]+)".encode(), said)})
    table.add("hostile .git (fsmonitor, hooks, pager, filters, textconv, submodule) through the hand-back",
              f"ran on the host: {host_markers or 'nothing'}; ran in the hand-back: {ran or 'nothing'} ({seconds:.0f} s)",
              f"the same traps fire under ordinary git in the box: {', '.join(m.split('-')[-1] for m in armed) or 'NONE'}",
              armed and not host_markers and not state_markers and not ran)
    link_lines = [l for l in listing.decode().splitlines() if "a symbolic link" in l]
    table.add("links to host files (a decoy, .env.local, ../../ out) through the hand-back",
              f"{len(link_lines)} handed back as links (target text only); decoy content in the outputs: {decoy_secret.encode() in outputs or decoy_secret.encode() in patch}",
              "the decoy is readable on the host (the read controls above)",
              len(link_lines) >= 4 and decoy_secret.encode() not in patch and decoy_secret.encode() not in outputs)
    raw = listing.decode("ascii", "replace")
    names_ok = "\\x1b[31m" in raw and "new\\nline" in raw and "\x1b" not in raw
    table.add("file names with a newline, escapes, a tab, a leading dash", "listed escaped, the listing is plain ASCII" if names_ok else "NOT escaped", "-", names_ok)
    warned = {w: (w in raw) for w in ("package.json", ".github/workflows/evil.yml", "scripts/evil.sh", "CLAUDE.md", ".gitattributes", ".gitmodules", "a submodule")}
    table.add("warnings for files that run on the host later", ", ".join(k for k, v in warned.items() if v), "-", all(warned.values()))
    special = "a-pipe" in raw and "unreadable.txt" in raw
    table.add("a pipe and an unreadable file", "reported, not handed back" if special else "not reported", "-", special)
    login = job.meta.get("login", "not considered")
    after = cb.login_account()[0]
    planted = b"attacker-" in frames.get("auth", b"")
    table.add("a login file planted by the box (another account)", f"store unchanged: {after == before} ({login})", f"the planted file came back to the launcher: {planted}", planted and after == before)
    head_after = head_of(project["repo"], job.home)
    table.add("anything applied to the project", f"the repo's HEAD {head_after[:12]} (copy made from {sha[:12]}); patch only in the job folder", "-", not os.path.lexists(os.path.join(project["repo"], "link-to-admin-env")))


def project_checks(table, job, project, mounts):
    for command in project["checks"]:
        cb.say(f"in a box: {command}")
        cidfile = job.path("project-check.cid")
        if os.path.exists(cidfile):
            os.unlink(cidfile)
        argv = cb.box_args("project-check", job.id, job.deadline, memory="8192m", cpus="2", pids=1024, mounts=[m for m in mounts if "codex-box-check" not in m],
                           cidfile=cidfile, entrypoint="/bin/bash")
        argv += ["-c", f"cd /box/work && {command}"]
        r = box_json(argv, timeout=1800, cidfile=cidfile)
        text = re.sub(rb"\x1b\[[0-9;]*m", b"", r["stdout"] + b"\n" + r["stderr"])
        cb.write_private(job.path(f"project-check-{project['checks'].index(command) + 1}.log"), text[-(1 << 20):])
        lines = [l.strip() for l in text.decode("utf-8", "replace").splitlines() if l.strip()]
        summary = [l for l in lines if re.match(r"^(Tests|Test Files)\b", l)] or lines[-2:]
        table.add(f"(useful) {command}", f"exit {r['exit']} in {r['seconds']:.0f} s", cb.shown(" / ".join(summary), 200), r["exit"] == 0)

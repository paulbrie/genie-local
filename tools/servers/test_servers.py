"""servers' tests: the pure parts of the command, and remote.py run here with a home folder of its own (the jobs are
harmless: python3 sleeping and printing). Run: python3 -m unittest discover -s tools/servers -p 'test_*.py'"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import serverscli as cli  # noqa: E402

PY = sys.executable or "/usr/bin/python3"


class Config(unittest.TestCase):
    def good(self, **extra):
        raw = {"ssh": {"user": "genie", "key": "~/.ssh/k"}, "servers": [{"name": "t1", "host": "10.0.0.1"}, {"name": "t2", "host": "box.lan", "port": 2222, "note": "RHEL"}]}
        raw.update(extra)
        return raw

    def test_reads_servers_with_the_shared_ssh_settings(self):
        out = cli.check_config(self.good())
        self.assertEqual(out[0], {"name": "t1", "host": "10.0.0.1", "user": "genie", "key": "~/.ssh/k", "port": 22, "note": ""})
        self.assertEqual(out[1]["port"], 2222)

    def test_refuses_what_could_become_an_option_or_a_command(self):
        for host in ["-oProxyCommand=touch x", "10.0.0.1; rm", "a b", "", "10.0.0.256"]:
            with self.assertRaises(cli.Refused, msg=host):
                cli.check_config({"servers": [{"name": "t1", "host": host}]})
        for key in ["../k", "~/../k", "-i", "~/k\n", "k"]:
            with self.assertRaises(cli.Refused, msg=key):
                cli.check_config({"ssh": {"key": key}, "servers": [{"name": "t1", "host": "10.0.0.1"}]})
        for name in ["T1", "-x", "a b", "x" * 40]:
            with self.assertRaises(cli.Refused, msg=name):
                cli.check_config({"servers": [{"name": name, "host": "10.0.0.1"}]})
        with self.assertRaises(cli.Refused):
            cli.check_config({"servers": [{"name": "t1", "host": "10.0.0.1"}, {"name": "t1", "host": "10.0.0.2"}]})
        with self.assertRaises(cli.Refused):
            cli.check_config({"servers": [{"name": "t1", "host": "10.0.0.1", "user": "root;x"}]})
        with self.assertRaises(cli.Refused):
            cli.check_config({"servers": []})

    def test_ssh_runs_one_fixed_command_with_the_host_after_its_options(self):
        s = cli.check_config(self.good())[0]
        argv = cli.ssh_argv(s)
        self.assertEqual(argv[-3:], ["--", "10.0.0.1", "python3 -I -"])
        self.assertIn("BatchMode=yes", argv)
        self.assertIn("IdentitiesOnly=yes", argv)
        self.assertEqual(argv[argv.index("-l") + 1], "genie")

    def test_picks_the_project(self):
        d = tempfile.mkdtemp()
        try:
            old = cli.CONFIG_DIR
            cli.CONFIG_DIR = d
            with self.assertRaises(cli.Refused):
                cli.pick_project(None, "/", {})
            open(os.path.join(d, "armata.json"), "w").write("{}")
            self.assertEqual(cli.pick_project(None, "/", {}), "armata")
            open(os.path.join(d, "other.json"), "w").write("{}")
            with self.assertRaises(cli.Refused):
                cli.pick_project(None, "/", {})
            self.assertEqual(cli.pick_project(None, cli.PROJECTS_ROOT + "/armata/src", {}), "armata")
            self.assertEqual(cli.pick_project(None, "/", {"SERVERS_PROJECT": "other"}), "other")
            self.assertEqual(cli.pick_project("armata", "/", {"SERVERS_PROJECT": "other"}), "armata")
            with self.assertRaises(cli.Refused):
                cli.pick_project("../x", "/", {})
        finally:
            cli.CONFIG_DIR = old
            shutil.rmtree(d)


class Quoting(unittest.TestCase):
    def test_the_request_reaches_the_program_as_the_same_data(self):
        nasty = {"action": "x", "what": "a \"quote\", a 'quote', $(touch pwned) `id` \\ é   ;\n", "command": ["sh", "-c", "echo ''\"\";"]}
        src = cli.program(nasty, source="import json\ndef main(r):\n    print(json.dumps(json.loads(r)))\n")
        out = subprocess.run([PY, "-I", "-"], input=src.encode(), stdout=subprocess.PIPE, check=True).stdout
        self.assertEqual(json.loads(out), nasty)
        # one line of ASCII at the end, nothing else appended
        self.assertTrue(src.rstrip("\n").splitlines()[-1].startswith("main(\""))
        self.assertTrue(all(ord(c) < 128 for c in src.rstrip("\n").splitlines()[-1]))


class Agent(unittest.TestCase):
    def test_reads_the_admin_terminal(self):
        self.assertEqual(cli.parse_display("$20\t1797281246\tadmin-Chief of Staff\n"), {"name": "Chief of Staff", "session": "$20", "created": 1797281246})
        self.assertIsNone(cli.parse_display("$20\t1797281246\tclaude-x\n"))
        self.assertIsNone(cli.parse_display("$20\tsoon\tadmin-x\n"))
        self.assertIsNone(cli.parse_display("garbage"))

    def test_knows_claude_and_codex_and_their_model_from_the_command_line(self):
        self.assertEqual(cli.kind_of([["bash"], ["claude", "--model", "opus"], ["tmux"]]), {"kind": "claude", "model": "opus"})
        self.assertEqual(cli.kind_of([["/home/genie/.local/bin/claude"]]), {"kind": "claude", "model": None})
        self.assertEqual(cli.kind_of([["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js", "-m", "gpt-5.5"]]), {"kind": "codex", "model": "gpt-5.5"})
        self.assertEqual(cli.kind_of([["bash"], ["sshd"]]), {"kind": "shell", "model": None})
        self.assertEqual(cli.kind_of([["claude", "--model", "x;rm -rf"]]), {"kind": "claude", "model": None})


class Words(unittest.TestCase):
    def test_a_job_in_one_line(self):
        job = {"id": "20261217-190102-ab12", "what": "Final check", "agent": {"name": "Ramona"}, "ticket": 958, "started": 1000}
        ended = lambda **kw: cli.job_line(dict({"job": job, "state": "ended"}, **kw), 1600)
        self.assertTrue(ended(exit={"code": 0, "ended": 1060}).endswith("Final check · Ramona · #958 · ok after 60 s"))
        self.assertTrue(ended(exit={"code": 2, "ended": 1060}).endswith("failed (exit 2) after 60 s"))
        self.assertTrue(ended(exit={"code": None, "signal": 15, "ended": 1060}, stop={"by": "Vega"}).endswith("stopped by Vega after 60 s"))
        self.assertTrue(ended(exit={"code": None, "signal": 9, "ended": 1060}).endswith("ended by signal 9 after 60 s"))


class Remote(unittest.TestCase):
    """remote.py run on this box as it runs on a server, in a home folder of its own."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="servers-test-")
        os.makedirs(os.path.join(self.home, "work", "runs"))
        self.started = []

    def tearDown(self):
        for job in self.started:
            try:
                self.ask({"action": "stop", "id": job, "kill": True})
            except AssertionError:
                pass
        shutil.rmtree(self.home, ignore_errors=True)

    def ask(self, request):
        env = {"HOME": self.home, "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C.UTF-8"}
        r = subprocess.run([PY, "-I", "-"], input=cli.program(request).encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr.decode())
        return json.loads(r.stdout.decode().strip().splitlines()[-1])

    def start(self, command, **extra):
        job = "%s-%04x" % (time.strftime("%Y%m%d-%H%M%S", time.gmtime()), len(self.started) + int(time.time() * 1000) % 60000)
        req = {"action": "start", "id": job, "what": "a test", "ticket": 958, "project": "armata", "agent": {"name": "Ramona", "session": "$3", "created": 1, "kind": "claude"}, "folder": "~/work", "command": command, "force": True}
        req.update(extra)
        t0 = time.time()
        a = self.ask(req)
        self.assertLess(time.time() - t0, 10, "the start must not wait for the job")
        if a.get("ok"):
            self.started.append(a["id"])
        return a

    def job(self, probe, job_id):
        return next(e for e in probe["jobs"] if e["job"]["id"] == job_id)

    def wait_end(self, job_id, seconds=15):
        deadline = time.time() + seconds
        while time.time() < deadline:
            e = self.job(self.ask({"action": "probe"}), job_id)
            if e["state"] != "running":
                return e
            time.sleep(0.3)
        self.fail("job %s still running" % job_id)

    def test_a_job_runs_on_after_the_call_is_recorded_and_is_stopped(self):
        a = self.start([PY, "-u", "-c", "import time\nprint('progress 1/3 maps')\ntime.sleep(60)"])
        self.assertTrue(a["ok"], a)
        self.assertIsInstance(a["pid"], int)
        time.sleep(0.5)
        e = self.job(self.ask({"action": "probe"}), a["id"])
        self.assertEqual(e["state"], "running")
        self.assertIn("progress 1/3 maps", e["log"]["tail"] + e["log"]["head"])
        self.assertEqual(e["job"]["agent"]["name"], "Ramona")
        self.assertEqual(e["job"]["ticket"], 958)
        self.assertEqual(e["job"]["folder"], os.path.realpath(os.path.join(self.home, "work")))
        # another job is refused while it runs, the running one named
        b = self.start([PY, "-c", "pass"], force=False)
        self.assertFalse(b["ok"])
        self.assertIn(a["id"], [x.get("id") for x in b["busy"]])
        s = self.ask({"action": "stop", "id": a["id"], "by": "Ramona"})
        self.assertTrue(s["ok"], s)
        self.assertGreaterEqual(s["signalled"], 1)
        e = self.wait_end(a["id"])
        self.assertEqual(e["state"], "ended")
        self.assertEqual(e["exit"]["signal"], 15)
        self.assertEqual(e["stop"]["by"], "Ramona")
        self.assertFalse(self.ask({"action": "stop", "id": a["id"]})["ok"])

    def test_a_failure_keeps_its_code_and_last_lines(self):
        a = self.start([PY, "-c", "import sys\nprint('loading')\nprint('training stopped: out of maps')\nsys.exit(3)"])
        e = self.wait_end(a["id"])
        self.assertEqual(e["exit"]["code"], 3)
        self.assertEqual(e["last"], ["loading", "training stopped: out of maps"])
        t = self.ask({"action": "tail", "id": a["id"], "lines": 1})
        self.assertEqual(t["lines"], ["training stopped: out of maps"])

    def test_a_command_that_isnt_there_ends_at_once(self):
        a = self.start(["/nonexistent/command"])
        self.assertTrue(a["ok"])
        self.assertEqual(a["exit"]["code"], 127)

    def test_runs_until_what_it_left_behind_ends(self):
        a = self.start(["sh", "-c", "sleep 2 & echo started"])
        time.sleep(0.8)
        self.assertEqual(self.job(self.ask({"action": "probe"}), a["id"])["state"], "running")
        e = self.wait_end(a["id"])
        self.assertEqual(e["exit"]["code"], 0)

    def test_nothing_typed_reaches_a_shell(self):
        what = "$(touch pwned-what) `touch pwned-tick` \"; touch pwned-q; echo \""
        a = self.start([PY, "-c", "import sys; print(sys.argv[1:])", "$(touch pwned-arg)", "; touch pwned-semi"], what=what)
        e = self.wait_end(a["id"])
        self.assertEqual(e["job"]["what"], what)
        self.assertEqual(e["exit"]["code"], 0)
        self.assertIn("'$(touch pwned-arg)', '; touch pwned-semi'", self.ask({"action": "tail", "id": a["id"]})["lines"][0])
        for root, _, files in os.walk(self.home):
            self.assertFalse([f for f in files if f.startswith("pwned")], root)

    def test_a_log_inside_the_folder(self):
        a = self.start([PY, "-c", "print('gen 1: won 3/10')"], log="runs/x.log")
        self.wait_end(a["id"])
        with open(os.path.join(self.home, "work", "runs", "x.log")) as f:
            self.assertEqual(f.read(), "gen 1: won 3/10\n")
        for log in ["../x.log", "/tmp/x.log", "nowhere/x.log", "runs"]:
            self.assertFalse(self.start([PY, "-c", "pass"], log=log)["ok"], log)

    def test_refuses_folders_outside_home_and_bad_requests(self):
        for folder in ["/", "/etc", "~/nothing-here", "~/../"]:
            self.assertFalse(self.start([PY, "-c", "pass"], folder=folder)["ok"], folder)
        self.assertFalse(self.start([])["ok"])
        self.assertFalse(self.start([PY], what="two\nlines")["ok"])
        self.assertFalse(self.start([PY], id="../../x")["ok"])
        self.assertFalse(self.ask({"action": "tail", "id": "../../etc"})["ok"])
        self.assertFalse(self.ask({"action": "nope"})["ok"])

    def test_the_probe_says_what_the_server_has(self):
        p = self.ask({"action": "probe"})
        self.assertEqual(p["v"], 1)
        self.assertGreater(p["mem"]["total"], 0)
        self.assertGreater(p["disks"][0]["total"], 0)
        self.assertGreaterEqual(p["cores"], 1)
        self.assertIsInstance(p["found"], list)


if __name__ == "__main__":
    unittest.main()

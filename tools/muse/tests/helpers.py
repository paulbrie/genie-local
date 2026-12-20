"""Shared by muse's tests: a temp settings/state/projects tree, the mock pod, the CLI in a subprocess.

Nothing here touches the real ~/.config/muse or ~/.local/state/muse: every test
points MUSE_CONFIG_DIR, MUSE_STATE_DIR, MUSE_PROJECTS_ROOT and
MUSE_GENIE_LOCAL_ROOT at a temp folder (never /opt/project), and the mock pod
listens on 127.0.0.1 only (MUSE_TEST_LOOPBACK=1, the tests' marker, lets the gate
speak plain HTTP to it and lets MUSE_GENIE_LOCAL_ROOT count; nothing else does).
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.request

sys.dont_write_bytecode = True
TOOL = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
if TOOL not in sys.path:
    sys.path.insert(0, TOOL)

import musecli as mc  # noqa: E402

G = mc.G
MOCK = os.path.join(TOOL, "mockpod.py")
GATE = os.path.join(TOOL, "muse-gate.py")
MUSE = os.path.join(TOOL, "muse")
KEY = "test-key-" + "Zq7" * 6  # a key only the mock knows; grepped for in every output
GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
           "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}


def secret(*parts):
    """A token-shaped string built at run time, so no token shape is ever written in the repo."""
    return "".join(parts)


def git(top, *args):
    return subprocess.run(["git", "-C", top, *args], env={**os.environ, **GIT_ENV}, check=True, capture_output=True, text=True).stdout.strip()


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)
    return path


class Env:
    """A temp tree: settings (0700), state, projects; and the environment pointing at it."""

    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="muse-test-")
        self.cfg = os.path.join(self.root, "config")
        self.state = os.path.join(self.root, "state")
        self.projects = os.path.join(self.root, "projects")
        self.genie = os.path.join(self.root, "genie-local")  # made by genie_local() only
        os.mkdir(self.cfg, 0o700)
        os.mkdir(self.projects)
        self.saved = {}

    def env(self, **extra):
        env = {k: v for k, v in os.environ.items() if not k.startswith("MUSE_")}
        env.update({"MUSE_CONFIG_DIR": self.cfg, "MUSE_STATE_DIR": self.state, "MUSE_PROJECTS_ROOT": self.projects,
                    "MUSE_GENIE_LOCAL_ROOT": self.genie, "MUSE_TEST_LOOPBACK": "1"})
        env.update(extra)
        return env

    def apply(self):
        for k, v in self.env().items():
            if k.startswith("MUSE_"):
                self.saved.setdefault(k, os.environ.get(k))
                os.environ[k] = v

    def genie_local(self, files, links=None, gitignore="/projects/\nnode_modules/\n.env*\n.claude/worktrees/\nbuild/\n"):
        """A stand-in for /opt/project: a repository holding FILES and LINKS (name: target)
        in one commit, pushed (push()), its .gitignore as the real one's in kind, and the
        projects root inside it, as on the server. (top, sha)."""
        top = self.genie
        write(os.path.join(top, ".gitignore"), gitignore)
        for rel, text in files.items():
            write(os.path.join(top, rel), text)
        for rel, target in (links or {}).items():
            os.makedirs(os.path.dirname(os.path.join(top, rel)), exist_ok=True)
            os.symlink(target, os.path.join(top, rel))
        git(top, "init", "-q", "-b", "main")
        git(top, "add", "-A")
        git(top, "commit", "-qm", "genie-local")
        self.push()
        self.projects = os.path.join(top, "projects")
        os.makedirs(self.projects, exist_ok=True)
        self.apply()
        return top, git(top, "rev-parse", "HEAD")

    def push(self, ref="HEAD", branch="main", remote="origin"):
        """The stand-in's REF as pushed to REMOTE's BRANCH and fetched back: the ref a fetch
        leaves (refs/remotes/REMOTE/BRANCH), all muse ever reads of a remote."""
        git(self.genie, "update-ref", f"refs/remotes/{remote}/{branch}", git(self.genie, "rev-parse", ref))

    def restore(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def write_config(self, port=None, base_url=None, model="muse-mock", **sections):
        lines = ["[endpoint]", f'base_url = "{base_url if base_url is not None else f"http://127.0.0.1:{port}/v1"}"', f'model = "{model}"']
        wire = sections.pop("wire_api", None)
        if wire:
            lines.append(f'wire_api = "{wire}"')
        sections.setdefault("timeouts", {}).setdefault("retry_waits", [0.05, 0.05])
        for name, values in sections.items():
            lines.append(f"[{name}]")
            for k, v in values.items():
                lines.append(f"{k} = {json.dumps(v)}")
        path = os.path.join(self.cfg, "config.toml")
        with open(path, "w") as f:
            f.write("\n".join(lines) + "\n")
        os.chmod(path, 0o600)
        return path

    def write_key(self, key=KEY, mode=0o600):
        path = os.path.join(self.cfg, "key")
        with open(path, "w") as f:
            f.write(key + "\n")
        os.chmod(path, mode)
        return path

    def project(self, name, files=None):
        top = os.path.join(self.projects, name)
        os.makedirs(top, exist_ok=True)
        for rel, text in (files or {}).items():
            path = os.path.join(top, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as f:
                f.write(text)
        return top

    def everything_written(self):
        """The bytes of every file under the temp tree's state folder (logs, ledgers, reports)."""
        out = b""
        for root, _, files in os.walk(self.state):
            for name in files:
                with open(os.path.join(root, name), "rb") as f:
                    out += f.read()
        return out

    def remove(self):
        shutil.rmtree(self.root, ignore_errors=True)


class Mock:
    """The mock pod in a subprocess on a free port; stopped by the test's cleanup."""

    def __init__(self, test, *flags, key=KEY):
        argv = [sys.executable, "-I", "-B", MOCK]
        if "--open" not in flags:
            argv += ["--key", key]
        argv += list(flags)
        self.process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        test.addCleanup(self.stop)
        line = self.process.stdout.readline()
        if not line.startswith("port "):
            raise RuntimeError("the mock pod didn't start: " + self.process.stderr.read()[:500])
        self.port = int(line.split()[1])

    def requests(self):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/_mock/requests", timeout=10) as r:
            return json.loads(r.read())

    def posts(self):
        return [r for r in self.requests() if r["method"] == "POST"]

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        for stream in (self.process.stdout, self.process.stderr):
            if stream:
                stream.close()


class MuseTest(unittest.TestCase):
    """A test with its own temp tree applied to os.environ (and restored)."""

    def setUp(self):
        self.e = Env()
        self.e.apply()
        self.addCleanup(self.e.remove)
        self.addCleanup(self.e.restore)

    def mock(self, *flags, **kw):
        return Mock(self, *flags, **kw)

    def ready(self, *flags, key=KEY, **sections):
        """A mock with FLAGS, the settings pointing at it, the key in place."""
        mock = self.mock(*flags)
        self.e.write_config(mock.port, **sections)
        self.e.write_key(key)
        return mock

    def muse(self, *args, stdin=None, timeout=300, **env):
        """The CLI as typed: (exit code, stdout, stderr)."""
        result = subprocess.run([sys.executable, "-I", "-B", MUSE, *args], input=stdin, capture_output=True, text=True, timeout=timeout, env=self.e.env(**env))
        return result.returncode, result.stdout, result.stderr

    def assertNoKey(self, *texts):
        for text in texts:
            data = text.encode() if isinstance(text, str) else text
            self.assertNotIn(KEY.encode(), data, "the key appeared in an output")
            for i in range(0, len(KEY) - 8):
                self.assertNotIn(KEY[i : i + 12].encode(), data, "part of the key appeared in an output")

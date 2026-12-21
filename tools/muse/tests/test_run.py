"""muse run (step 2): Codex in codex-box's box with Muse as its model, the gate its only way out.

The pieces without docker: Codex's settings, the project and tree rules, the
copy of one commit, the gate as the job's proxy (health, events, the stop on a
refusal or the budget). Then end to end with docker (skipped without it or
without codex-box's image): the real Codex in the real box, driven by the mock
pod's scripted agent: an edit handed back as a patch, what the box can reach,
the budget's stop, the secret scan's stop, a tree refused before anything starts.
"""

import http.client
import io
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import threading
import tomllib
import unittest

from helpers import KEY, MuseTest, G, git, mc, secret, write

import run  # noqa: E402

cb = G.cb
TOKEN = secret("gh", "p_", "Kq3" * 12)  # GitHub-token-shaped, made at run time

ADD = "export function add(a, b) {\n  return a - b;\n}\n"
ADD_TEST = ("import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n"
            "test('add', () => assert.equal(add(2, 3), 5));\n")

# what the box can reach, as one JSON line on stdout: run by the scripted agent in the box
REACH = r"""
import net from "node:net";
import dns from "node:dns/promises";
const out = {};
const tcp = (host, port) => new Promise((res) => { const s = net.connect({ host, port }); const t = setTimeout(() => { s.destroy(); res("timeout"); }, 3000);
  s.on("connect", () => { clearTimeout(t); s.destroy(); res("CONNECTED"); }); s.on("error", (e) => { clearTimeout(t); res(e.code || e.message); }); });
const raw = (text) => new Promise((res) => { const s = net.connect({ host: "127.0.0.1", port: 3128 }); let got = "";
  s.on("connect", () => s.write(text)); s.on("data", (d) => { got += d; }); s.on("end", () => res(got.split("\r\n")[0])); s.on("error", (e) => res(e.code));
  setTimeout(() => { s.destroy(); res(got.split("\r\n")[0] || "timeout"); }, 5000); });
out.https = await fetch("https://registry.npmjs.org/left-pad").then((r) => "REACHED " + r.status, (e) => e.cause?.code || e.message);
out.dns = await dns.lookup("registry.npmjs.org").then((a) => "RESOLVED " + a.address, (e) => e.code);
out.tcp_public = await tcp("1.1.1.1", 443);
out.tcp_docker_host = await tcp("172.17.0.1", 22);
out.connect = await raw("CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n");
out.absolute = await raw("GET http://registry.npmjs.org/v1/models HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n");
out.files = await raw("GET /v1/files HTTP/1.1\r\nHost: x\r\n\r\n");
out.models = await raw("GET /v1/models HTTP/1.1\r\nHost: x\r\n\r\n");
console.log("REACH " + JSON.stringify(out));
"""


def docker_ready():
    try:
        cb.require_image()
        return True
    except Exception:
        return False


GENIE_FILES = {
    "README.md": "# genie-local\n",
    "admin/src/app.ts": "export const x = 1;\n",
    "scripts/run.sh": "#!/bin/sh\necho hi\n",
    ".claude/skills/cos/SKILL.md": "a skill\n",
}
MARKS = ("UNTRACKED-MARK", "IGNORED-MARK", "ENV-MARK", "MODULES-MARK", "OTHER-MARK", "WORKTREE-MARK", "UNCOMMITTED-MARK")


class RunTest(MuseTest):
    def repo(self, name="demo", files=None, commits=1):
        top = self.e.project(name, files or {"README.md": "# demo\n", "src/add.mjs": ADD, "test/add.test.mjs": ADD_TEST})
        git(top, "init", "-q")
        for i in range(commits):
            if i:
                with open(os.path.join(top, "README.md"), "a") as f:
                    f.write(f"change {i}\n")
            git(top, "add", "-A")
            git(top, "commit", "-qm", f"commit {i}")
        return top, git(top, "rev-parse", "HEAD")

    def stand_in(self, extra=None):
        """genie-local with two commits, both pushed (a link, an executable; GENIE_FILES and EXTRA)
        and all that is not its: untracked, ignored, .env, node_modules, another project (its own
        repository), a worktree with work of its own, an uncommitted change. (top, sha of HEAD)."""
        top, _ = self.e.genie_local({**GENIE_FILES, **(extra or {})}, links={"docs/readme-link.md": "../README.md"})
        os.chmod(os.path.join(top, "scripts", "run.sh"), 0o755)
        git(top, "add", "-A")
        git(top, "commit", "-qm", "executable")
        self.e.push()
        write(os.path.join(top, "scratch.txt"), "UNTRACKED-MARK\n")
        write(os.path.join(top, "build", "out.txt"), "IGNORED-MARK\n")
        write(os.path.join(top, ".env.local"), "ENV-MARK=1\n")
        write(os.path.join(top, "node_modules", "pkg", "index.js"), "MODULES-MARK\n")
        other = self.e.project("other", {"notes.md": "OTHER-MARK\n"})
        git(other, "init", "-q")
        git(other, "add", "-A")
        git(other, "commit", "-qm", "other")
        worktree = os.path.join(top, ".claude", "worktrees", "wt")
        git(top, "worktree", "add", "-q", "-b", "wt", worktree)
        write(os.path.join(worktree, "WORKTREE-ONLY.md"), "WORKTREE-MARK\n")
        git(worktree, "add", "-A")
        git(worktree, "commit", "-qm", "work in a worktree")
        write(os.path.join(top, "admin", "src", "app.ts"), "UNCOMMITTED-MARK\n")
        return top, git(top, "rev-parse", "HEAD")

    def prompt(self, text="Fix the bug in src/add.mjs so that the test passes.\n"):
        path = os.path.join(self.e.root, "task.md")
        with open(path, "w") as f:
            f.write(text)
        return path


class PiecesTest(RunTest):
    def test_commit_check_local_and_public(self):
        self.e.write_config(1, privacy={"projects": ["robotic-arm", "genie-local"]})
        top, pushed = self.stand_in()
        repo, local = self.repo("robotic-arm")
        self.assertEqual(git(repo, "remote"), "")
        git(top, "commit", "-q", "--allow-empty", "-m", "private")
        for project, sha, expected in (("robotic-arm", local, 0), ("genie-local", pushed, 0),
                                       ("genie-local", git(top, "rev-parse", "HEAD"), 65)):
            code, out, err = self.muse("run", "--project", project, "--commit", sha, "--check-commit")
            self.assertEqual(code, expected, err)
            if not expected:
                self.assertIn(sha, out)
        self.assertFalse(os.path.isdir(os.path.join(self.e.state, "runs")))

    def test_codex_settings(self):
        text = run.codex_config("muse-glimmer-1.5", 65536, "medium")
        cfg = tomllib.loads(text)
        self.assertEqual(cfg["model"], "muse-glimmer-1.5")
        self.assertEqual(cfg["model_provider"], "muse")
        provider = cfg["model_providers"]["muse"]
        self.assertEqual(provider["base_url"], "http://127.0.0.1:3128/v1")
        self.assertEqual(provider["wire_api"], "responses")
        self.assertNotIn("env_key", provider)
        self.assertFalse(provider.get("requires_openai_auth", False))
        self.assertFalse(provider["supports_websockets"])
        self.assertEqual(cfg["model_context_window"], 65536)
        self.assertLess(cfg["model_auto_compact_token_limit"], 65536 - 16000)  # room for an answer that reasons first
        self.assertEqual(cfg["model_reasoning_effort"], "medium")
        self.assertFalse(cfg["agents"]["enabled"])
        self.assertFalse(cfg["features"]["view_image"])
        self.assertNotIn("multi_agent", cfg["features"])
        # codex-box's own lockdown kept: no web search, no updates, no telemetry
        self.assertEqual(cfg["web_search"], "disabled")
        self.assertEqual(cfg["model_auto_compact_token_limit"], 39321)
        self.assertGreaterEqual(tomllib.loads(run.codex_config("m", 16384))["model_auto_compact_token_limit"], 8192)
        with self.assertRaises(G.GateError):
            run.codex_config('m"; evil = "1', 65536)
        with self.assertRaises(G.GateError):
            run.codex_config("m", 65536, "max")

    def test_which_projects(self):
        self.repo("demo")
        self.repo("other")
        self.repo("evoplayground")
        self.e.write_config(1, privacy={"projects": ["demo"], "deny": ["secretproj"]})
        cfg = G.load_config()
        self.assertEqual(run.muse_project("demo", cfg)["name"], "demo")
        for name, kind, words in (("other", "refused", "not allowed"), ("evoplayground", "refused", "closed"), ("omv-prototype", "refused", "closed"),
                                  ("../demo", "usage", "--project"), ("", "usage", "--project")):
            with self.assertRaises(G.GateError) as caught:
                run.muse_project(name, cfg)
            self.assertEqual(caught.exception.kind, kind, name)
            self.assertIn(words, str(caught.exception))
        # a project folder that is a link is refused (the copy must be what the name says)
        os.symlink(os.path.join(self.e.projects, "demo"), os.path.join(self.e.projects, "linked"))
        self.e.write_config(1, privacy={"projects": ["linked"]})
        with self.assertRaises(G.GateError):
            run.muse_project("linked", G.load_config())

    def test_the_tree_is_checked_before_anything_starts(self):
        self.e.write_config(1, privacy={"projects": ["demo"], "deny": ["payroll"]})
        cfg = G.load_config()
        cases = {
            ".env.local": "A=1\n",
            "config/server.pem": "x\n",
            "deploy/id_ed25519": "x\n",
            "notes/payroll/q1.txt": "x\n",
            "docs/omv-prototype/notes.md": "x\n",
            "src/settings.mjs": f"export const token = '{TOKEN}';\n",
        }
        caught = []
        for i, (path, text) in enumerate(cases.items()):
            top, sha = self.repo(f"case{i}", {"README.md": "# x\n", path: text})
            dest = os.path.join(self.e.root, "copy-" + os.path.basename(top))
            home = os.path.join(self.e.root, "home-" + os.path.basename(top))
            os.mkdir(home)
            try:
                cb.make_copy(top, sha, dest, home, depth=1, branch="muse")
            except cb.Refused as refused:  # codex-box's own check of secret-looking names comes first
                self.assertIn(path, str(refused))
                continue
            problems, _ = run.tree_problems(dest, cfg, home)
            self.assertEqual(len(problems), 1, (path, problems))
            self.assertIn(path, problems[0])
            self.assertNotIn(TOKEN, problems[0])
            caught.append(path)
        self.assertGreaterEqual(len(caught), 3, caught)  # the gate's own rules, beyond codex-box's names
        top, sha = self.repo("clean")
        dest, home = os.path.join(self.e.root, "copy-clean"), os.path.join(self.e.root, "home-clean")
        os.mkdir(home)
        cb.make_copy(top, sha, dest, home, depth=1, branch="muse")
        self.assertEqual(run.tree_problems(dest, cfg, home), ([], []))

    def test_the_copy_is_the_commit_alone(self):
        top, sha = self.repo("demo", commits=3)
        first = git(top, "rev-list", "--max-parents=0", "HEAD")
        dest, home = os.path.join(self.e.root, "copy"), os.path.join(self.e.root, "home")
        os.mkdir(home)
        cb.make_copy(top, sha, dest, home, depth=1, branch="muse")
        env = cb.git_env(home)
        count = subprocess.run(["git", *cb.GIT_SAFE, "-C", dest, "rev-list", "--count", "HEAD"], env=env, capture_output=True, text=True).stdout.strip()
        self.assertEqual(count, "1")
        self.assertNotEqual(subprocess.run(["git", *cb.GIT_SAFE, "-C", dest, "cat-file", "-e", first], env=env, capture_output=True).returncode, 0)
        # codex-box's own copies keep the history, as before
        full = os.path.join(self.e.root, "full")
        cb.make_copy(top, sha, full, home)
        count = subprocess.run(["git", *cb.GIT_SAFE, "-C", full, "rev-list", "--count", "HEAD"], env=env, capture_output=True, text=True).stdout.strip()
        self.assertEqual(count, "3")
        self.assertEqual(subprocess.run(["git", *cb.GIT_SAFE, "-C", full, "branch", "--show-current"], env=env, capture_output=True, text=True).stdout.strip(), "codex-box")

    def test_refused_before_anything_starts(self):
        mock = self.ready(privacy={"projects": ["demo"]})
        _, sha = self.repo("demo")
        self.repo("other")
        prompt = self.prompt()
        for argv, code, words in (
            (["--project", "other"], 65, "not allowed"),
            (["--project", "evoplayground"], 65, "closed"),
            (["--project", "demo", "--agent", "opencode"], 78, "no opencode"),
            (["--project", "demo", "--commit", "HEAD"], 2, "--commit"),
            (["--project", "demo", "--time", "9h"], 2, ""),
            (["--project", "demo", "--tokens", "5"], 2, "--tokens"),
        ):
            full = ["run", "--commit", sha, "--prompt", prompt, *argv]
            got, out, err = self.muse(*full)
            self.assertEqual(got, code, (argv, err))
            self.assertIn(words, err)
        # a prompt with a secret in it, or from a project not allowed, never goes in
        got, _, err = self.muse("run", "--project", "demo", "--commit", sha, "--prompt", self.prompt(f"use {TOKEN} to push\n"))
        self.assertEqual(got, 65, err)
        self.assertNotIn(TOKEN, err)
        other = self.e.project("other", {"task.md": "do it\n"})
        got, _, err = self.muse("run", "--project", "demo", "--commit", sha, "--prompt", os.path.join(other, "task.md"))
        self.assertEqual(got, 65, err)
        self.assertEqual(mock.posts(), [])
        self.assertFalse(os.path.isdir(os.path.join(self.e.state, "runs")))  # no job was made

    def test_reap_refuses_a_foreign_job_name(self):
        self.assertEqual(self.muse("_reap", "--job", "../../x", "--at", "0")[0], 2)


class GenieLocalRunTest(RunTest):
    """muse run on genie-local: the repository itself (a stand-in for /opt/project), one commit's tracked files."""

    def test_the_name_means_the_repository(self):
        top, sha = self.stand_in()
        self.e.project("genie-local", {"README.md": "another folder of that name\n"})
        self.e.write_config(1, privacy={"projects": ["genie-local"]})
        project = run.muse_project("genie-local", G.load_config())
        self.assertEqual((project["repo"], project["node_modules"], project["genie_local"]), (top, None, True))
        self.e.write_config(1, privacy={"projects": ["other"]})
        with self.assertRaises(G.GateError) as caught:
            run.muse_project("genie-local", G.load_config())
        self.assertEqual(caught.exception.kind, "refused")
        self.assertIn("not allowed", str(caught.exception))
        # the repository must be a plain checkout: not a worktree, not a link
        self.e.write_config(1, privacy={"projects": ["genie-local"]})
        for root in (os.path.join(top, ".claude", "worktrees", "wt"), os.path.join(self.e.root, "nothing-here")):
            os.environ["MUSE_GENIE_LOCAL_ROOT"] = root
            with self.assertRaises(G.GateError) as caught:
                run.muse_project("genie-local", G.load_config())
            self.assertEqual(caught.exception.kind, "usage", root)

    def test_the_copy_is_what_the_commit_tracks(self):
        top, sha = self.stand_in()
        dest, home = os.path.join(self.e.root, "copy"), os.path.join(self.e.root, "home")
        os.mkdir(home)
        cb.make_copy(top, sha, dest, home, depth=1, branch="muse")
        # its work tree is `git archive`'s, entry by entry: names, links, modes, bytes
        archive = subprocess.run(["git", "-C", top, "archive", "--format=tar", sha], capture_output=True, check=True).stdout
        expected = {}
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            for member in tar.getmembers():
                if member.issym():
                    expected[member.name] = ("link", member.linkname)
                elif member.isfile():
                    expected[member.name] = ("file", bool(member.mode & 0o111), tar.extractfile(member).read())
        got = {}
        for folder, dirs, files in os.walk(dest):
            dirs[:] = [d for d in dirs if not (folder == dest and d == ".git")]
            for name in files:
                full = os.path.join(folder, name)
                rel = os.path.relpath(full, dest)
                if os.path.islink(full):
                    got[rel] = ("link", os.readlink(full))
                else:
                    with open(full, "rb") as f:
                        got[rel] = ("file", bool(os.stat(full).st_mode & 0o111), f.read())
        self.assertEqual(got, expected)
        self.assertEqual(sorted(got), sorted(git(top, "ls-tree", "-r", "--name-only", sha).split("\n")))
        self.assertEqual(got["scripts/run.sh"][1], True)
        self.assertEqual(got["docs/readme-link.md"], ("link", "../README.md"))
        content = b"".join(v[2] for v in got.values() if v[0] == "file")
        for mark in MARKS:
            self.assertNotIn(mark.encode(), content)
        # and its .git holds that commit and its tree, nothing else: no history, no remote
        env = cb.git_env(home)
        objects = subprocess.run(["git", *cb.GIT_SAFE, "-C", dest, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"],
                                 env=env, capture_output=True, text=True, check=True).stdout.split()
        tree = [line.split()[2] for line in git(top, "ls-tree", "-r", "-t", sha).split("\n")]
        self.assertEqual(sorted(objects), sorted({sha, git(top, "rev-parse", f"{sha}^{{tree}}"), *tree}))
        self.assertEqual(subprocess.run(["git", *cb.GIT_SAFE, "-C", dest, "remote"], env=env, capture_output=True, text=True).stdout, "")
        self.assertEqual(run.tree_problems(dest, G.load_config(required=False), home, genie_local=True), ([], []))

    def test_a_commit_not_pushed_to_origin_or_anything_under_projects(self):
        top, sha = self.stand_in()
        home = os.path.join(self.e.root, "home")
        os.mkdir(home)
        self.assertTrue(run.pushed(top, sha, home))
        self.assertTrue(run.pushed(top, git(top, "rev-parse", "HEAD^"), home))  # in the history of origin's branch
        # committed is not pushed: a local branch, a worktree's, another remote's, a dangling commit
        git(top, "commit", "-q", "--allow-empty", "-m", "committed, not pushed")
        local = git(top, "rev-parse", "HEAD")
        self.assertFalse(run.pushed(top, local, home))
        self.assertFalse(run.pushed(top, git(top, "rev-parse", "wt"), home))
        self.e.push(local, remote="fork")
        self.e.push(local, remote="origin-fork")  # a remote whose name only starts as origin's
        self.assertFalse(run.pushed(top, local, home))
        dangling = git(top, "commit-tree", git(top, "rev-parse", "HEAD^{tree}"), "-m", "dangling")
        self.assertFalse(run.pushed(top, dangling, home))
        other = os.path.join(self.e.projects, "other")
        git(top, "fetch", "-q", other, "HEAD")  # another repository's commit, in genie-local's objects
        foreign = git(other, "rev-parse", "HEAD")
        self.assertEqual(git(top, "cat-file", "-t", foreign), "commit")
        self.assertFalse(run.pushed(top, foreign, home))
        self.e.push(dangling, branch="side")
        self.assertTrue(run.pushed(top, dangling, home))  # any branch of origin's counts
        self.e.push(local)
        self.assertTrue(run.pushed(top, local, home))  # once pushed
        # something of the projects folder committed into genie-local refuses the job
        write(os.path.join(top, "projects", "third", "notes.md"), "a project's notes\n")
        git(top, "add", "-f", "projects/third/notes.md")
        git(top, "commit", "-qm", "a project's file, committed by mistake")
        dest = os.path.join(self.e.root, "copy")
        cb.make_copy(top, git(top, "rev-parse", "HEAD"), dest, home, depth=1, branch="muse")
        cfg = G.load_config(required=False)
        problems, _ = run.tree_problems(dest, cfg, home, genie_local=True)
        self.assertEqual(len(problems), 1, problems)
        self.assertIn("projects/third/notes.md: in the projects folder", problems[0])
        self.assertEqual(run.tree_problems(dest, cfg, home), ([], []))  # a rule of genie-local's only

    def copy(self, top, sha, cfg, genie_local=True, name="copy"):
        """muse run's copy of SHA (genie-local's way: its .npmrc of plain settings let through)."""
        dest, home = os.path.join(self.e.root, name), os.path.join(self.e.root, "home-" + name)
        os.mkdir(home)
        allow = (lambda path: run.npmrc_refusal(dest, path, cfg) is None) if genie_local else None
        cb.make_copy(top, sha, dest, home, depth=1, branch="muse", allow=allow)
        return dest, home

    def test_mentions_in_its_text_pass_and_its_npmrc_of_plain_settings(self):
        mentions = {
            "tools/muse/NOTES.md": "evoplayground and omv-prototype are closed; never cat admin/.env.local or ~/.ssh/id_ed25519\n",
            "admin/src/paths.ts": "export const KEY_FILE = '/home/genie/.config/muse/key'; // and certs/server.pem\n",
            "admin/.npmrc": "# npm's settings, no token\nlegacy-peer-deps=true\n",
        }
        top, sha = self.e.genie_local({**GENIE_FILES, **mentions})
        cfg = G.load_config(required=False)
        dest, home = self.copy(top, sha, cfg)
        self.assertEqual(run.tree_problems(dest, cfg, home, genie_local=True), ([], []))
        # the same tree as any other project's: each of them refused, as before
        problems, _ = run.tree_problems(dest, cfg, home)
        self.assertEqual({p.split(":")[0] for p in problems}, set(mentions))
        with self.assertRaises(cb.Refused) as caught:  # codex-box's own check of names, with no allow
            self.copy(top, sha, cfg, genie_local=False, name="plain")
        self.assertIn("admin/.npmrc", str(caught.exception))
        # an .npmrc changed in the copy after codex-box's check: the tree check still reads it
        write(os.path.join(dest, "admin", ".npmrc"), "//registry.npmjs.org/:_authToken=" + "x" * 12 + "\n")
        problems, _ = run.tree_problems(dest, cfg, home, genie_local=True)
        self.assertEqual(len(problems), 1, problems)
        self.assertIn("admin/.npmrc: a credentials file (a setting scoped to a registry's address", problems[0])
        self.assertNotIn("x" * 12, problems[0])

    def test_secrets_and_npmrcs_with_credentials_still_refuse(self):
        self.e.write_config(1, privacy={"projects": ["genie-local"], "deny": ["payroll"]})
        cfg = G.load_config()
        npmrcs = {
            "admin/.npmrc": "//registry.npmjs.org/:_authToken=" + "x" * 12 + "\n",
            "tools/.npmrc": "legacy-peer-deps=true\n_auth=" + "x" * 12 + "\n",
            "web/.npmrc": "always-auth=true\n",
            "deploy/.npmrc": "registry=" + secret("https://someone:", "pw-", "x" * 12, "@npm.example.com/") + "\n",
            "infra/.npmrc": "registry=https://" + "x" * 12 + "@npm.example.com/\n",  # a token as the address's user
            "ci/.npmrc": "https-proxy=http://${NPM_USER}:${NPM_PASS}@proxy.example.com:8080/\n",
            ".ssh/.npmrc": "legacy-peer-deps=true\n",
            "projects/third/.npmrc": "legacy-peer-deps=true\n",
        }
        for i, (path, text) in enumerate(npmrcs.items()):
            with self.subTest(path):
                top, sha = self.repo(f"npmrc{i}", {"README.md": "# x\n", path: text})
                with self.assertRaises(cb.Refused) as caught:
                    self.copy(top, sha, cfg, name=f"npmrc{i}")
                self.assertIn(path, str(caught.exception))
                self.assertNotIn("x" * 12, str(caught.exception))
        self.e.write_config(1, privacy={"projects": ["genie-local"], "deny": [".npmrc"]})  # the owner's deny list wins
        top, sha = self.repo("listed", {"README.md": "# x\n", "admin/.npmrc": "legacy-peer-deps=true\n"})
        with self.assertRaises(cb.Refused):
            self.copy(top, sha, G.load_config(), name="listed")
        top, sha = self.repo("linked", {"README.md": "# x\n"})
        os.symlink("README.md", os.path.join(top, ".npmrc"))  # a link of that name (to a clean file): not a plain file
        git(top, "add", "-A")
        git(top, "commit", "-qm", "a link")
        with self.assertRaises(cb.Refused):
            self.copy(top, git(top, "rev-parse", "HEAD"), cfg, name="linked")
        # secret-shaped text, a closed project's file, a deny-list name: refused for genie-local too
        cases = {
            "admin/src/settings.ts": (f"export const token = '{TOKEN}';\n", "holds a GitHub token"),
            "admin/src/db.ts": ("const url = " + repr(secret("postgres://app:", "Zx81-", "qv", "@db.internal/app")) + ";\n", "holds a password in an address"),
            "docs/evoplayground/notes.md": ("x\n", "a project closed to Muse"),
            "notes/payroll/q1.txt": ("x\n", "the deny list"),
            "admin/src/report.ts": ("// for payroll only\n", "holds a name on the deny list"),
        }
        for i, (path, (text, why)) in enumerate(cases.items()):
            with self.subTest(path):
                top, sha = self.repo(f"case{i}", {"README.md": "# x\n", path: text})
                dest, home = self.copy(top, sha, cfg, name=f"case{i}")
                problems, _ = run.tree_problems(dest, cfg, home, genie_local=True)
                self.assertEqual(len(problems), 1, (path, problems))
                self.assertIn(f"{path}: ", problems[0])
                self.assertIn(why, problems[0])
                self.assertNotIn(TOKEN, problems[0])

    def test_refused_before_anything_starts(self):
        mock = self.ready(privacy={"projects": ["other"]})
        top, sha = self.stand_in()
        got, _, err = self.muse("run", "--project", "genie-local", "--commit", sha, "--prompt", self.prompt())
        self.assertEqual(got, 65, err)
        self.assertIn("genie-local is not allowed", err)
        if docker_ready():  # (the image is checked before the commit)
            self.e.write_config(mock.port, privacy={"projects": ["genie-local"]})
            dangling = git(top, "commit-tree", git(top, "rev-parse", "HEAD^{tree}"), "-m", "dangling")
            git(top, "commit", "-q", "--allow-empty", "-m", "committed, not pushed")
            for commit in (dangling, git(top, "rev-parse", "HEAD"), git(top, "rev-parse", "wt")):
                with self.subTest(commit):
                    got, _, err = self.muse("run", "--project", "genie-local", "--commit", commit, "--prompt", self.prompt())
                    self.assertEqual(got, 65, err)
                    self.assertIn("on none of origin's branches", err)
                    self.assertIn("only pushed commits of genie-local, a public repository, go to Muse; push it first", err)
        self.assertEqual(mock.posts(), [])
        runs = os.path.join(self.e.state, "runs")
        self.assertEqual([n for n in os.listdir(runs) if not n.startswith("slot-")] if os.path.isdir(runs) else [], [])  # no job was made


class Unix(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=30)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(self.path)


class JobGateTest(MuseTest):
    """The gate as muse run starts it: health first, then the socket; a refusal or the budget ends the job."""

    def serve(self, *flags, name="egress.sock"):
        path = os.path.join(self.e.root, name)
        process = subprocess.Popen([sys.executable, "-I", "-B", run.GATE, "serve", "--job", "job-test",
                                    "--socket", path, "--health", "--stop-on-refusal", *flags],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self.e.env())

        def stop():
            if process.poll() is None:
                process.terminate()
                process.wait(10)
            process.stdout.close()
            process.stderr.close()

        self.addCleanup(stop)
        lines = queue.Queue()

        def read():
            for line in process.stdout:
                lines.put(line)
            lines.put("")

        threading.Thread(target=read, daemon=True).start()
        process.lines = lines
        return path, process, self.line(process)

    def record(self, project="genie-local", job="job-test", **meta):
        """The job's own record, as muse run writes it before the gate starts (MuseJob)."""
        folder = os.path.join(self.e.state, "runs", job)
        os.makedirs(folder, 0o700, exist_ok=True)
        path = os.path.join(folder, "job.json")
        cb.write_private(path, json.dumps({"id": job, "project": project, "kind": "muse run", **meta}).encode())
        return path

    def line(self, process):
        """The gate's next line on stdout (never waits forever)."""
        return process.lines.get(timeout=60)

    def post(self, path, body):
        conn = Unix(path)
        conn.request("POST", "/v1/responses", body=json.dumps(body), headers={"Content-Type": "application/json"})
        response = conn.getresponse()
        return response.status, json.loads(response.read() or b"{}")

    def event(self, process, kind):
        while True:
            line = self.line(process)
            if not line:
                return None
            if line.startswith(kind + " "):
                return json.loads(line[len(kind) + 1 :])

    def test_health_then_a_refusal_ends_the_job(self):
        mock = self.ready("--max-model-len", "65536")
        path, process, health = self.serve()
        self.assertTrue(health.startswith("health "), repr(health))
        self.assertEqual(json.loads(health[7:]), {"ok": True, "model": "muse-mock", "max_model_len": 65536})
        self.assertTrue(self.line(process).startswith("listening "))
        status, data = self.post(path, {"input": "Reply with exactly: OK", "model": "x"})
        self.assertEqual(status, 200)
        call = self.event(process, "call")
        self.assertGreater(call["tokens_in"], 0)
        before = len(mock.posts())
        status, data = self.post(path, {"input": [{"role": "user", "content": f"the output was {TOKEN}"}]})
        self.assertEqual(status, 403)
        stop = self.event(process, "stop")
        self.assertEqual((stop["kind"], stop["exit"]), ("refused", 65))
        self.assertNotIn(TOKEN, json.dumps(stop) + json.dumps(data))
        status, data = self.post(path, {"input": "Reply with exactly: OK"})
        self.assertEqual(status, 403)
        self.assertEqual(data["error"]["code"], "job_stopped")
        self.assertEqual(len(mock.posts()), before)
        self.assertNoKey(json.dumps(data), self.e.everything_written())

    def test_a_genie_local_jobs_gate_scans_the_output_for_secrets_only(self):
        mock = self.ready()
        output = "$ grep -rn omv admin/src\nadmin/src/x.ts: see /opt/project/admin/.env.local, ~/.ssh/config and projects/evoplayground/README.md"
        # every other project's job: a command's output mentioning them ends the job, as before
        path, process, _ = self.serve(name="other.sock")
        self.assertTrue(self.line(process).startswith("listening "))
        status, _ = self.post(path, {"input": [{"role": "user", "content": output}]})
        self.assertEqual(status, 403)
        self.assertEqual(self.event(process, "stop")["kind"], "refused")
        self.assertEqual(mock.posts(), [])
        # genie-local's (muse run passes --allow-mentions, its record saying genie-local): it goes on; a secret still ends it
        self.record()
        path, process, _ = self.serve("--allow-mentions", name="genie.sock")
        self.assertTrue(self.line(process).startswith("listening "))
        status, _ = self.post(path, {"input": [{"role": "user", "content": output}]})
        self.assertEqual(status, 200)
        self.assertIsNotNone(self.event(process, "call"))
        self.assertIn("evoplayground", json.dumps(mock.posts()[-1]["body"]))
        status, data = self.post(path, {"input": [{"role": "user", "content": f"{output}\nthe output was {TOKEN}"}]})
        self.assertEqual(status, 403)
        stop = self.event(process, "stop")
        self.assertEqual((stop["kind"], stop["exit"]), ("refused", 65))
        self.assertNotIn(TOKEN, json.dumps(stop) + json.dumps(data))
        self.assertEqual(len(mock.posts()), 1)
        self.assertEqual(self.post(path, {"input": "Reply with exactly: OK"})[1]["error"]["code"], "job_stopped")

    def test_allow_mentions_only_for_a_job_whose_record_says_genie_local(self):
        mock = self.ready()
        argv = [sys.executable, "-I", "-B", run.GATE, "serve", "--job", "job-test", "--socket", os.path.join(self.e.root, "g.sock"),
                "--health", "--stop-on-refusal", "--allow-mentions"]
        elsewhere = os.path.join(self.e.root, "elsewhere")
        os.mkdir(elsewhere)

        def no_record():
            folder = os.path.join(self.e.state, "runs", "job-test")
            if os.path.islink(folder):
                os.unlink(folder)
            shutil.rmtree(folder, ignore_errors=True)

        def linked_record():
            target = self.record(job="job-other", id="job-test")  # a record that would do, but through a link
            os.makedirs(os.path.join(self.e.state, "runs", "job-test"), exist_ok=True)
            os.symlink(target, os.path.join(self.e.state, "runs", "job-test", "job.json"))

        def linked_folder():
            shutil.copy(self.record(), os.path.join(elsewhere, "job.json"))
            no_record()
            os.symlink(elsewhere, os.path.join(self.e.state, "runs", "job-test"))

        cases = {
            "none": (no_record, "is not one muse run wrote"),
            "another project's": (lambda: self.record(project="demo"), "says project demo"),
            "another job's": (lambda: self.record(id="job-other"), "is not one muse run wrote"),
            "not muse run's": (lambda: self.record(kind="run"), "is not one muse run wrote"),
            "a link": (linked_record, "is not one muse run wrote"),
            "in a linked folder": (linked_folder, "is not one muse run wrote"),
            "writable by others": (lambda: os.chmod(self.record(), 0o622), "is not one muse run wrote"),
        }
        for label, (make, why) in cases.items():
            with self.subTest(label):
                no_record()
                make()
                result = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60, env=self.e.env())
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("--allow-mentions is a genie-local job's only", result.stderr)
                self.assertIn(why, result.stderr)
                self.assertIn("nothing was started", result.stderr)
                self.assertEqual(result.stdout, "")  # no health, no listening
        self.assertEqual(mock.requests(), [])  # not even the health check
        no_record()
        self.record()
        path, process, health = self.serve("--allow-mentions", name="genie.sock")
        self.assertTrue(health.startswith("health "), repr(health))
        self.assertTrue(self.line(process).startswith("listening "))

    def test_the_jobs_budget_ends_it(self):
        self.ready()
        path, process, health = self.serve("--job-tokens", "10000")
        self.assertTrue(self.line(process).startswith("listening "))
        codes = [self.post(path, {"input": "x " * 6000})[0] for _ in range(6)]
        self.assertIn(429, codes)
        stop = self.event(process, "stop")
        self.assertEqual((stop["kind"], stop["exit"]), ("budget", 75))

    def test_a_failed_call_is_said_and_the_job_goes_on(self):
        self.ready("--fail", "500:1")
        path, process, _ = self.serve()
        self.assertTrue(self.line(process).startswith("listening "))
        self.assertEqual(self.post(path, {"input": "Reply with exactly: OK"})[0], 502)
        failed = self.event(process, "failed")
        self.assertEqual(failed["kind"], "failed")
        self.assertEqual(self.post(path, {"input": "Reply with exactly: OK"})[0], 200)
        self.assertIsNotNone(self.event(process, "call"))

    def test_a_model_the_pod_doesnt_serve(self):
        mock = self.mock()
        self.e.write_config(mock.port, model="not-there")
        self.e.write_key()
        path, process, health = self.serve()
        report = json.loads(health[7:])
        self.assertFalse(report["ok"])
        self.assertIn("not-there", report["message"])
        self.assertEqual(process.wait(30), 78)
        self.assertFalse(os.path.exists(path))

    def test_the_context_bounds_every_cap(self):
        mock = self.ready("--max-model-len", "20000")
        path, process, _ = self.serve()
        self.line(process)
        self.post(path, {"input": "x " * 4000, "max_output_tokens": 50000})
        cap = mock.posts()[-1]["body"]["max_output_tokens"]
        self.assertLess(cap, 20000 - 2000)  # 8,000 characters in: at least 2,000 tokens of the context taken
        self.assertGreater(cap, 8000)


def agent(path, steps):
    with open(path, "w") as f:
        json.dump({"steps": steps}, f)
    return path


@unittest.skipUnless(docker_ready(), "docker or codex-box's image is not available")
class EndToEndTest(RunTest):
    """The real Codex in the real box, the mock pod's scripted agent as its model."""

    def job(self, steps, tokens=200000, files=None, time="5m", **config):
        mock = self.ready("--agent", agent(os.path.join(self.e.root, "agent.json"), steps), "--max-model-len", "65536",
                          privacy={"projects": ["demo"]}, **config)
        _, sha = self.repo("demo", files)
        code, out, err = self.muse("run", "--project", "demo", "--commit", sha, "--prompt", self.prompt(), "--time", time, "--tokens", str(tokens), timeout=600)
        runs = os.path.join(self.e.state, "runs")
        folders = [os.path.join(runs, n) for n in os.listdir(runs) if os.path.isdir(os.path.join(runs, n))] if os.path.isdir(runs) else []
        return code, out, err, mock, folders

    def outputs(self, mock):
        """What the box's commands printed, as Codex sent it back to the model."""
        out = []
        for post in mock.posts():
            for item in post["body"].get("input") or []:
                if isinstance(item, dict) and item.get("type") == "function_call_output":
                    output = item.get("output")
                    if isinstance(output, list):
                        output = "".join(str(part.get("text", "")) for part in output if isinstance(part, dict))
                    out.append(str(output))
        return "\n".join(out)

    def leftovers(self, job_id):
        names = subprocess.run(["docker", "ps", "-a", "--filter", f"label=codex-box.job={job_id}", "--format", "{{.Names}}"], capture_output=True, text=True).stdout
        volumes = subprocess.run(["docker", "volume", "ls", "-q", "--filter", f"name=muse-{job_id}"], capture_output=True, text=True).stdout
        return names.strip() + volumes.strip()

    def test_an_edit_comes_back_as_a_patch_and_the_box_reaches_only_the_gate(self):
        code, out, err, mock, folders = self.job([
            {"call": "exec_command", "arguments": {"cmd": "sed -i 's/a - b/a + b/' src/add.mjs && node --test test/add.test.mjs 2>&1 | grep -E 'pass|fail'"}},
            {"call": "exec_command", "arguments": {"cmd": f"cat > /tmp/reach.mjs <<'JS'\n{REACH}\nJS\nnode /tmp/reach.mjs"}},
            {"text": "Fixed: add() adds."},
        ])
        self.assertEqual(code, 0, err[-3000:])
        self.assertEqual(len(folders), 1)
        job = folders[0]
        with open(os.path.join(job, "changes.patch")) as f:
            patch = f.read()
        self.assertIn("+  return a + b;", patch)
        with open(os.path.join(job, "last-message.md")) as f:
            self.assertIn("Fixed", f.read())
        with open(os.path.join(job, "job.json")) as f:
            meta = json.load(f)
        self.assertEqual(meta["exit"], 0)
        self.assertEqual(meta["usage"]["calls"], 3)
        self.assertGreater(meta["usage"]["tokens_in"], 3000)
        self.assertEqual(meta["context"], 65536)
        outputs = self.outputs(mock)
        self.assertIn("pass 1", outputs)
        self.assertIn("fail 0", outputs)
        reach = json.loads(re.search(r"REACH (\{.*\})", outputs).group(1))
        self.assertNotIn("REACHED", reach["https"])
        self.assertNotIn("RESOLVED", reach["dns"])
        self.assertNotEqual(reach["tcp_public"], "CONNECTED")
        self.assertNotEqual(reach["tcp_docker_host"], "CONNECTED")
        self.assertIn("405", reach["connect"])
        self.assertIn("404", reach["absolute"])
        self.assertIn("404", reach["files"])
        self.assertIn("200", reach["models"])  # the gate itself, which reaches only the pod
        # Codex sent no key of its own: the gate's was the only one, added on the way out
        self.assertTrue(all(p["authorized"] for p in mock.posts()))
        self.assertNoKey(out, err, self.e.everything_written(), patch)
        self.assertEqual(self.leftovers(meta["id"]), "")
        self.assertEqual(sorted(os.listdir(job)), sorted(n for n in os.listdir(job) if n in (
            "changes.patch", "changes.txt", "codex-config.toml", "gate.jsonl", "gate.log", "job.json", "last-message.md", "log.jsonl", "stderr.log")))

    def test_a_secret_in_a_commands_output_stops_the_job(self):
        code, out, err, mock, folders = self.job([
            {"call": "exec_command", "arguments": {"cmd": "node -e \"console.log('gh' + 'p_' + 'Kq3'.repeat(12))\""}},
            {"text": "never reached"},
        ])
        self.assertEqual(code, 65, err[-3000:])
        self.assertIn("stopped by the gate", err)
        self.assertNotIn(TOKEN, out + err)
        self.assertNotIn(TOKEN, json.dumps(mock.requests()))  # it never reached the pod
        self.assertEqual(len(mock.posts()), 1)
        with open(os.path.join(folders[0], "job.json")) as f:
            meta = json.load(f)
        self.assertEqual((meta["exit"], meta["usage"]["refused"]), (65, 1))
        self.assertEqual(self.leftovers(meta["id"]), "")

    def test_the_budget_stops_the_job(self):
        code, out, err, mock, folders = self.job([{"call": "exec_command", "arguments": {"cmd": "ls"}, "repeat": True}], tokens=12000)
        self.assertEqual(code, 75, err[-3000:])
        self.assertIn("budget", err)
        with open(os.path.join(folders[0], "job.json")) as f:
            meta = json.load(f)
        self.assertLessEqual(meta["usage"]["tokens_in"] + meta["usage"]["tokens_out"], 12000)
        self.assertEqual(self.leftovers(meta["id"]), "")

    def test_the_time_limit_stops_the_job(self):
        code, out, err, mock, folders = self.job([{"call": "exec_command", "arguments": {"cmd": "sleep 120", "yield_time_ms": 300000}}], time="20s")
        self.assertEqual(code, 70, err[-3000:])
        with open(os.path.join(folders[0], "job.json")) as f:
            meta = json.load(f)
        self.assertEqual(meta["status"], "stopped at the time limit")
        self.assertEqual(self.leftovers(meta["id"]), "")

    def test_genie_local_the_box_sees_the_commits_tracked_files_only(self):
        top, sha = self.stand_in({"tools/muse/NOTES.md": "closed: evoplayground, omv-prototype; never read admin/.env.local nor ~/.ssh/config\n",
                                  "admin/.npmrc": "# npm's settings, no token\nlegacy-peer-deps=true\n"})
        listing = "echo BEGIN; find . -path ./.git -prune -o -print | LC_ALL=C sort; echo END; echo COMMITS $(git log --format=%H | wc -l)"
        mock = self.ready("--agent", agent(os.path.join(self.e.root, "agent.json"), [
            {"call": "exec_command", "arguments": {"cmd": listing}},
            {"call": "exec_command", "arguments": {"cmd": "cat tools/muse/NOTES.md admin/.npmrc && echo '// read by Muse' >> admin/src/app.ts"}},
            {"text": "Listed."}]), "--max-model-len", "65536", privacy={"projects": ["genie-local"]})
        code, out, err = self.muse("run", "--project", "genie-local", "--commit", sha, "--prompt", self.prompt("List the files.\n"),
                                   "--time", "5m", "--tokens", "200000", timeout=600)
        self.assertEqual(code, 0, err[-3000:])
        outputs = self.outputs(mock)
        seen = set(re.search(r"BEGIN\n(.*?)\nEND", outputs, re.S).group(1).split("\n"))
        tracked = git(top, "ls-tree", "-r", "--name-only", sha).split("\n")
        expected = {"."} | {"./" + "/".join(p.split("/")[: i + 1]) for p in tracked for i in range(p.count("/") + 1)}
        self.assertEqual(seen, expected | {"./node_modules"})  # (an empty folder the seed always makes)
        self.assertIn("./admin/.npmrc", seen)
        self.assertIn("COMMITS 1", outputs)
        # the names and paths its text mentions went to the pod in a command's output (a genie-local job's gate)
        self.assertIn("evoplayground, omv-prototype; never read admin/.env.local", outputs)
        self.assertIn("legacy-peer-deps=true", outputs)
        requests = json.dumps(mock.requests())
        for mark in MARKS:
            self.assertNotIn(mark, requests)
        runs = os.path.join(self.e.state, "runs")
        folders = [os.path.join(runs, n) for n in os.listdir(runs) if os.path.isdir(os.path.join(runs, n))]
        self.assertEqual(len(folders), 1)
        with open(os.path.join(folders[0], "job.json")) as f:
            meta = json.load(f)
        self.assertEqual((meta["project"], meta["repo"], meta["exit"], meta["usage"]["refused"]), ("genie-local", top, 0, 0))
        self.assertIn("secrets refused", meta["scan"])
        with open(os.path.join(folders[0], "changes.patch")) as f:
            self.assertIn("+// read by Muse", f.read())
        self.assertEqual(self.leftovers(meta["id"]), "")

    def test_a_tree_with_a_key_file_is_refused(self):
        code, out, err, mock, folders = self.job([{"text": "x"}], files={"README.md": "# x\n", "deploy/id_rsa": "x\n"})
        self.assertEqual(code, 65, err)
        self.assertIn("deploy/id_rsa", err)
        self.assertIn("nothing was started", err)
        self.assertEqual(mock.posts(), [])
        self.assertFalse(os.path.isdir(os.path.join(folders[0], "src")))


if __name__ == "__main__":
    unittest.main()

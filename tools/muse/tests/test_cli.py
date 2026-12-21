"""muse config and muse ask, as typed: outputs, exit codes, what may be sent."""

import json
import os
import socket
import unittest

from helpers import KEY, MuseTest, git, secret, write

import pngdraw  # noqa: E402 (helpers puts tools/muse on the path)

TOKEN = secret("gh", "p_", "Kq3" * 12)  # GitHub-token-shaped, made at run time
MENTIONS = "evoplayground and omv-prototype are closed; never cat admin/.env.local, ~/.ssh/id_ed25519 or ~/.config/muse/key\n"


def png(width=64, height=48):
    c = pngdraw.Canvas(width, height)
    c.rect(4, 4, 20, 20, "red")
    return c.png()


class ConfigCommandTest(MuseTest):
    def test_init_show_key(self):
        os.rmdir(self.e.cfg)
        code, out, err = self.muse("config", "init")
        self.assertEqual(code, 0, err)
        path = os.path.join(self.e.cfg, "config.toml")
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(self.e.cfg).st_mode & 0o777, 0o700)
        self.assertFalse(os.path.exists(os.path.join(self.e.cfg, "key")))
        self.assertEqual(self.muse("config", "init")[0], 2)  # never over an existing file
        code, out, _ = self.muse("config", "show")
        self.assertEqual(code, 0)
        self.assertIn("key: not set", out)
        self.assertIn("base_url: not set", out)
        self.assertIn("projects allowed: none yet", out)
        self.assertIn("evoplayground, omv-prototype", out)
        code, out, err = self.muse("config", "key", stdin=KEY + "\n")
        self.assertEqual(code, 0, err)
        self.assertEqual(os.stat(os.path.join(self.e.cfg, "key")).st_mode & 0o777, 0o600)
        self.assertIn("key: set (mode 600)", err)
        code, out, err = self.muse("config", "show")
        self.assertIn("key: set (mode 600)", out)
        code, js, err2 = self.muse("config", "show", "--json")
        report = json.loads(js)
        self.assertTrue(report["key"]["usable"])
        self.assertNoKey(out, err, js, err2)

    def test_show_names_a_key_file_open_to_others(self):
        self.e.write_config(1)
        self.e.write_key(mode=0o644)
        code, out, err = self.muse("config", "show")
        self.assertIn("REFUSED", out)
        self.assertIn("644", out)
        self.assertNoKey(out, err)

    def test_project_wildcard(self):
        def allowed():
            code, out, err = self.muse("config", "projects", "--json")
            self.assertEqual(code, 0, err)
            return json.loads(out)["projects"]

        self.e.write_config(1, privacy={"projects": ["*"], "deny": ["private-*"]})
        for name in ("robotic-arm", "evoplayground", "omv-prototype", "private-test", "genie-local"):
            self.e.project(name, {"README.md": "example"})
        os.symlink(self.e.root, os.path.join(self.e.projects, "linked"))
        self.assertEqual(allowed(), ["robotic-arm"])
        self.e.project("future", {"README.md": "example"})
        self.assertEqual(allowed(), ["future", "robotic-arm"])
        self.e.write_config(1, privacy={"projects": ["*", "genie-local", "robotic-arm"], "deny": ["private-*"]})
        self.assertEqual(allowed(), ["genie-local", "robotic-arm", "future"])

    def test_projects_says_only_the_allowed_and_ready(self):
        # (what the admin reads before it asks Muse of a thread: never the pod's address, the model or the key)
        code, out, _ = self.muse("config", "projects", "--json")
        self.assertEqual(code, 78)
        self.assertEqual(json.loads(out), {"projects": [], "ready": False})
        self.e.write_config(base_url="https://pod-abc123-8000.proxy.example.net/v1", model="muse-secret-model", privacy={"projects": ["robotic-arm", "genie-local"]})
        code, out, err = self.muse("config", "projects", "--json")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out), {"projects": ["robotic-arm", "genie-local"], "ready": False})  # no key yet
        self.e.write_key()
        code, out, err = self.muse("config", "projects", "--json")
        self.assertEqual(json.loads(out), {"projects": ["robotic-arm", "genie-local"], "ready": True})
        code, text, err2 = self.muse("config", "projects")
        self.assertIn("projects allowed: robotic-arm, genie-local", text)
        for said in (out, err, text, err2):
            self.assertNotIn("pod-abc123", said)
            self.assertNotIn("muse-secret-model", said)
            self.assertNotIn("key", said)
        self.assertNoKey(out, err, text, err2)

    def test_no_settings(self):
        code, out, err = self.muse("config", "show")
        self.assertEqual(code, 78)
        self.assertIn("muse config init", out)
        code, out, err = self.muse("ask", "hello")
        self.assertEqual(code, 78)


class AskTest(MuseTest):
    def test_an_answer_on_stdout_usage_on_stderr(self):
        mock = self.ready()
        code, out, err = self.muse("ask", "Reply with exactly: HELLO-ASK")
        self.assertEqual(code, 0, err)
        self.assertEqual(out, "HELLO-ASK\n")
        self.assertRegex(err, r"muse: \d+ in, \d+ out \(counted\), first token [0-9.]+ s, [0-9.]+ s, job ask-")
        self.assertNoKey(out, err, self.e.everything_written())
        self.assertTrue(mock.posts()[-1]["authorized"])

    def test_system_prompt_stdin_and_responses(self):
        mock = self.ready()
        system = os.path.join(self.e.root, "system.md")
        with open(system, "w") as f:
            f.write("You answer briefly.")
        code, out, err = self.muse("ask", "--system", system, "--wire", "responses", "--max-tokens", "77", "-", stdin="Reply with exactly: VIA-STDIN")
        self.assertEqual((code, out), (0, "VIA-STDIN\n"), err)
        body = mock.posts()[-1]["body"]
        self.assertEqual(body["instructions"], "You answer briefly.")
        self.assertEqual(body["max_output_tokens"], 77)
        self.assertEqual(mock.posts()[-1]["path"], "/v1/responses")

    def test_exit_codes(self):
        mock = self.ready()
        code, _, err = self.muse("ask", "use " + secret("gh", "p_", "Zz9Yy8Xx7" * 4))
        self.assertEqual(code, 65)
        self.assertIn("a GitHub token", err)
        self.assertEqual(mock.posts(), [])
        self.assertEqual(self.muse("ask", "")[0], 2)
        self.assertEqual(self.muse("ask", "x", "--max-tokens", "0")[0], 2)

    def test_exit_code_pod_down(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        self.e.write_config(port)
        self.e.write_key()
        code, out, err = self.muse("ask", "hello")
        self.assertEqual(code, 69, err)
        self.assertIn("doesn't answer", err)

    def test_exit_code_timeout(self):
        self.ready("--first-byte", "3", timeouts={"first_byte": 1, "retry_waits": [0.05]})
        self.assertEqual(self.muse("ask", "hello")[0], 70)

    def test_exit_code_budget(self):
        self.ready(budget={"day_tokens": 100})
        code, _, err = self.muse("ask", "hello " * 200)
        self.assertEqual(code, 75)
        self.assertIn("budget", err)

    def test_exit_code_wrong_key(self):
        self.ready("--echo-auth", key="test-key-the-wrong-one-123")
        code, out, err = self.muse("ask", "hello")
        self.assertEqual(code, 77)
        self.assertNotIn("the-wrong-one", out + err)

    def test_exit_code_key_open_to_others(self):
        self.ready()
        self.e.write_key(mode=0o604)
        code, out, err = self.muse("ask", "hello")
        self.assertEqual(code, 78)
        self.assertNoKey(out, err)

    def test_exit_code_dropped_answer(self):
        self.ready("--drop-after", "2")
        self.assertEqual(self.muse("ask", "Count from 1 to 30")[0], 69)

    def test_json_schema(self):
        mock = self.ready()
        schema = os.path.join(self.e.root, "schema.json")
        with open(schema, "w") as f:
            json.dump({"type": "object", "properties": {"word": {"type": "string"}}, "required": ["word"]}, f)
        code, out, err = self.muse("ask", "--json-schema", schema, 'Return "word" set to "kiwi".')
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out), {"word": "kiwi"})
        self.assertEqual(mock.posts()[-1]["body"]["response_format"]["type"], "json_schema")

    def test_json_schema_not_followed(self):
        script = os.path.join(self.e.root, "script.json")
        import mockpod

        with open(script, "w") as f:
            json.dump({mockpod.answer_key("Give me JSON."): "Sure! Here it is: nope"}, f)
        mock = self.mock("--script", script)
        self.e.write_config(mock.port)
        self.e.write_key()
        schema = os.path.join(self.e.root, "schema.json")
        with open(schema, "w") as f:
            json.dump({"type": "object"}, f)
        code, out, err = self.muse("ask", "--json-schema", schema, "Give me JSON.")
        self.assertEqual(code, 1)
        self.assertEqual(out, "Sure! Here it is: nope\n")
        self.assertIn("not the JSON asked for", err)


class FilesTest(MuseTest):
    def setUp(self):
        super().setUp()
        self.top = self.e.project("demo", {"src/app.ts": "export const answer = 42; // FILE-CONTENT-MARK\n", ".env": "X=1\n", "certs/server.pem": "pem\n", "id_rsa": "k\n"})
        self.e.project("other", {"notes.md": "other project\n"})
        self.mock_ = self.ready(privacy={"projects": ["demo"]})

    def test_a_file_of_an_allowed_project_is_sent(self):
        code, out, err = self.muse("ask", "--file", os.path.join(self.top, "src/app.ts"), "Reply with exactly: GOT-FILE")
        self.assertEqual(code, 0, err)
        content = self.mock_.posts()[-1]["body"]["messages"][-1]["content"]
        self.assertIn("FILE-CONTENT-MARK", content)
        self.assertIn('<file project="demo" path="src/app.ts">', content)

    def test_refused_files(self):
        cases = {
            os.path.join(self.top, ".env"): "an .env file",
            os.path.join(self.top, "certs/server.pem"): ".pem",
            os.path.join(self.top, "id_rsa"): "id_*",
            os.path.join(self.e.projects, "other", "notes.md"): "not in a project allowed",
            os.path.join(self.e.root, "config", "config.toml"): "not in a project allowed",
        }
        for path, why in cases.items():
            with self.subTest(path):
                code, out, err = self.muse("ask", "--file", path, "hello")
                self.assertEqual(code, 65, err)
                self.assertIn(why, err)
        self.assertEqual(self.mock_.posts(), [])

    def test_links(self):
        outside = os.path.join(self.e.root, "outside.txt")
        with open(outside, "w") as f:
            f.write("OUTSIDE-SECRET-MARK\n")
        os.symlink(outside, os.path.join(self.top, "src", "escape.ts"))
        os.symlink(os.path.join(self.e.projects, "other"), os.path.join(self.top, "other-link"))
        os.symlink(os.path.join(self.top, "src", "app.ts"), os.path.join(self.top, "inside-link.ts"))
        code, out, err = self.muse("ask", "--file", os.path.join(self.top, "src", "escape.ts"), "hello")
        self.assertEqual(code, 65)
        self.assertIn("a link that leads out of demo", err)
        code, out, err = self.muse("ask", "--file", os.path.join(self.top, "other-link", "notes.md"), "hello")
        self.assertEqual(code, 65)
        code, out, err = self.muse("ask", "--file", os.path.join(self.top, "inside-link.ts"), "Reply with exactly: OK")
        self.assertEqual(code, 0, err)
        self.assertNotIn("OUTSIDE-SECRET-MARK", json.dumps(self.mock_.requests()))

    def test_a_file_name_with_shell_characters(self):
        path = os.path.join(self.top, "src", "$(touch pwned); x.ts")
        with open(path, "w") as f:
            f.write("ok\n")
        code, out, err = self.muse("ask", "--file", path, "Reply with exactly: OK")
        self.assertEqual(code, 0, err)
        self.assertFalse(os.path.exists(os.path.join(self.top, "src", "pwned")))
        self.assertFalse(os.path.exists("pwned"))

    def test_pictures(self):
        good = os.path.join(self.e.root, "shot.png")
        with open(good, "wb") as f:
            f.write(png())
        code, out, err = self.muse("ask", "--image", good, "What is it?")
        self.assertEqual(code, 0, err)
        parts = self.mock_.posts()[-1]["body"]["messages"][-1]["content"]
        self.assertEqual(parts[1]["type"], "image_url")
        self.assertTrue(parts[1]["image_url"]["url"].startswith("data:image/png;base64,"))
        big = os.path.join(self.e.root, "big.png")
        with open(big, "wb") as f:
            f.write(png(2000, 100))
        code, _, err = self.muse("ask", "--image", big, "x")
        self.assertEqual(code, 65)
        self.assertIn("downscale", err)
        fake = os.path.join(self.e.root, "fake.png")
        with open(fake, "w") as f:
            f.write("not a picture")
        self.assertEqual(self.muse("ask", "--image", fake, "x")[0], 65)
        other = os.path.join(self.e.projects, "other", "shot.png")
        with open(other, "wb") as f:
            f.write(png())
        code, _, err = self.muse("ask", "--image", other, "x")
        self.assertEqual(code, 65)
        self.assertIn("not allowed", err)
        self.assertEqual(self.muse("ask", *sum((["--image", good] for _ in range(5)), []), "x")[0], 65)


class GenieLocalFilesTest(MuseTest):
    """genie-local: the repository itself (a stand-in for /opt/project), its tracked files only."""

    def setUp(self):
        super().setUp()
        outside = write(os.path.join(self.e.root, "outside.txt"), "OUTSIDE-MARK\n")
        self.top, _ = self.e.genie_local({
            "admin/src/app.ts": "export const answer = 42; // GENIE-FILE-MARK\n",
            "ab.txt": "tracked\n",
            "docs/evoplayground/notes.md": "x\n",
            "payroll/q1.md": "x\n",
            "tools/notes.md": MENTIONS,
            "tools/report.md": "only for payroll\n",
            "admin/src/token.ts": f"export const token = '{TOKEN}';\n",
            "admin/.npmrc": "# npm's settings, no token\nlegacy-peer-deps=true\n",
            "tools/.npmrc": "//registry.npmjs.org/:_authToken=" + "x" * 12 + "\n",
            "web/.npmrc": "always-auth=true\n",
        }, links={"tools/link-in.ts": "../admin/src/app.ts", "tools/link-out.txt": outside, "tools/link-projects.md": "../projects/other/notes.md",
                  "tools/npmrc-link": "../admin/.npmrc", "docs/.npmrc": "../ab.txt"})
        top = self.top
        write(os.path.join(top, ".env.local"), "A=1\n")
        git(top, "add", "-f", ".env.local")
        git(top, "commit", "-qm", "a tracked .env")
        write(os.path.join(top, "scratch.txt"), "UNTRACKED-MARK\n")
        write(os.path.join(top, "a*.txt"), "UNTRACKED-MARK\n")  # as a pattern, it would match ab.txt
        write(os.path.join(top, "build", "out.txt"), "IGNORED-MARK\n")
        self.e.project("other", {"notes.md": "OTHER-MARK\n"})
        self.e.project("genie-local", {"notes.md": "LOOKALIKE-MARK\n"})  # projects/genie-local: another folder
        git(top, "worktree", "add", "-q", "-b", "wt", os.path.join(top, ".claude", "worktrees", "wt"))
        lib = os.path.join(top, "vendor", "lib")
        write(os.path.join(lib, "lib.js"), "NESTED-MARK\n")
        git(lib, "init", "-q")
        git(lib, "add", "-A")
        git(lib, "commit", "-qm", "nested")
        self.mock_ = self.ready(privacy={"projects": ["genie-local"], "deny": ["payroll"]})

    def path(self, *parts):
        return os.path.join(self.top, *parts)

    def test_a_tracked_file_is_sent(self):
        for path in (self.path("admin", "src", "app.ts"), self.path("tools", "link-in.ts")):
            with self.subTest(path):
                code, out, err = self.muse("ask", "--file", path, "Reply with exactly: GOT-FILE")
                self.assertEqual(code, 0, err)
                content = self.mock_.posts()[-1]["body"]["messages"][-1]["content"]
                self.assertIn("GENIE-FILE-MARK", content)
                self.assertIn('<file project="genie-local" path="admin/src/app.ts">', content)

    def test_refused_files(self):
        cases = {
            self.path("scratch.txt"): "not a file genie-local tracks",
            self.path("a*.txt"): "not a file genie-local tracks",
            self.path("build", "out.txt"): "not a file genie-local tracks",
            self.path("admin"): "not a file genie-local tracks",
            self.path("projects", "other", "notes.md"): "the projects folder",
            self.path("projects", "genie-local", "notes.md"): "the projects folder",
            self.path("tools", "link-projects.md"): "the projects folder",
            self.path("tools", "link-out.txt"): "a link that leads out of genie-local",
            self.path(".git", "HEAD"): "git's own folder",
            self.path(".git", "config"): "git's own folder",
            self.path(".claude", "worktrees", "wt", "admin", "src", "app.ts"): "another repository or a worktree",
            self.path("vendor", "lib", "lib.js"): "another repository or a worktree",
            self.path(".env.local"): "an .env file",
            self.path("docs", "evoplayground", "notes.md"): "a project closed to Muse",
            self.path("payroll", "q1.md"): "the deny list",
        }
        for path, why in cases.items():
            with self.subTest(path):
                code, out, err = self.muse("ask", "--file", path, "hello")
                self.assertEqual(code, 65, err)
                self.assertIn(why, err)
        self.assertEqual(self.mock_.posts(), [])

    def test_tracked_is_not_public_only_what_origin_has_goes(self):
        """The bytes sent must be the file at that path at the tip of a branch of origin's."""
        top = self.top
        app = self.path("admin", "src", "app.ts")
        pushed_text = "export const answer = 42; // GENIE-FILE-MARK\n"
        unpushed = []

        def edited():
            write(app, pushed_text + "// UNPUBLISHED-MARK an uncommitted edit\n")
            unpushed.append(app)

        def committed():
            write(self.path("tools", "new.md"), "UNPUBLISHED-MARK committed, not pushed\n")
            git(top, "add", "tools/new.md")
            git(top, "commit", "-qm", "not pushed")
            unpushed.append(self.path("tools", "new.md"))

        def intent():
            write(self.path("tools", "intent.md"), "UNPUBLISHED-MARK only added\n")
            git(top, "add", "-N", "tools/intent.md")  # in the index (git ls-files lists it), in no commit
            self.assertIn("tools/intent.md", git(top, "ls-files", "--stage", "--", "tools/intent.md"))
            unpushed.append(self.path("tools", "intent.md"))

        def hard_link():
            other = write(os.path.join(self.e.root, "private.txt"), "UNPUBLISHED-MARK another file\n")
            os.unlink(self.path("ab.txt"))
            os.link(other, self.path("ab.txt"))  # another file's inode under a tracked name
            unpushed.append(self.path("ab.txt"))

        def other_remotes():
            write(self.path("tools", "forked.md"), "UNPUBLISHED-MARK on another remote\n")
            git(top, "add", "tools/forked.md")
            git(top, "commit", "-qm", "pushed elsewhere")
            self.e.push(remote="fork")
            self.e.push(remote="origin-fork")  # a remote whose name only starts as origin's
            unpushed.append(self.path("tools", "forked.md"))

        for make in (edited, committed, intent, hard_link, other_remotes):
            with self.subTest(make.__name__):
                make()
                code, out, err = self.muse("ask", "--file", unpushed[-1], "hello")
                self.assertEqual(code, 65, err)
                self.assertIn("is not as a branch of genie-local's origin has it", err)
                self.assertIn("push it first", err)
                self.assertNotIn("UNPUBLISHED-MARK", err)
        self.assertEqual(self.mock_.posts(), [])
        # the same bytes as origin has them go: the edit undone, a commit pushed, any branch of origin's
        write(app, pushed_text)
        code, out, err = self.muse("ask", "--file", app, "Reply with exactly: OK")
        self.assertEqual(code, 0, err)
        self.e.push(branch="side")  # the commits so far, on another branch of origin's
        write(app, "export const answer = 43;\n")
        git(top, "commit", "-qam", "changed again, not pushed")
        for path in (self.path("tools", "new.md"), self.path("tools", "forked.md")):
            with self.subTest(path):
                code, out, err = self.muse("ask", "--file", path, "Reply with exactly: OK")
                self.assertEqual(code, 0, err)
        code, out, err = self.muse("ask", "--file", app, "hello")
        self.assertEqual(code, 65, err)  # HEAD's version, in no branch of origin's
        sent = json.dumps(self.mock_.posts())
        self.assertNotIn("only added", sent)
        self.assertNotIn("another file", sent)
        self.assertNotIn("an uncommitted edit", sent)
        self.assertNotIn("answer = 43", sent)

    def content(self):
        return self.mock_.posts()[-1]["body"]["messages"][-1]["content"]

    def test_the_names_and_paths_its_files_mention_go_secrets_dont(self):
        code, out, err = self.muse("ask", "--file", self.path("tools", "notes.md"), "--file", self.path("admin", "src", "app.ts"), "Reply with exactly: OK")
        self.assertEqual(code, 0, err)
        self.assertIn(MENTIONS, self.content())
        sent = len(self.mock_.posts())
        # the same text in another project's file: refused as always, alone or beside genie-local's
        self.e.write_config(self.mock_.port, privacy={"projects": ["genie-local", "other"], "deny": ["payroll"]})
        other = write(os.path.join(self.e.projects, "other", "notes.md"), MENTIONS)
        clean = write(os.path.join(self.e.projects, "other", "clean.md"), "nothing\n")
        for files in ([other], [self.path("tools", "notes.md"), clean]):
            with self.subTest(files):
                code, out, err = self.muse("ask", *sum((["--file", f] for f in files), []), "hello")
                self.assertEqual(code, 65, err)
                self.assertIn("the name of a project closed to Muse", err)
        # a secret in genie-local's file, a deny-list name in it, the caller's own words: refused
        cases = [
            (["--file", self.path("admin", "src", "token.ts"), "hello"], "a GitHub token"),
            (["--file", self.path("tools", "report.md"), "hello"], "a name on the deny list"),
            (["--file", self.path("tools", "notes.md"), "and the evoplayground notes?"], "the name of a project closed to Muse (at the prompt)"),
            (["--file", self.path("tools", "notes.md"), "--system", write(os.path.join(self.e.root, "system.md"), "cat ~/.ssh/config\n"), "hello"],
             "a path to an .ssh folder (at the system prompt)"),
        ]
        for argv, why in cases:
            with self.subTest(why):
                code, out, err = self.muse("ask", *argv)
                self.assertEqual(code, 65, err)
                self.assertIn(why, err)
                self.assertNotIn(TOKEN, err)
        self.assertEqual(len(self.mock_.posts()), sent)

    def test_its_own_npmrc_of_plain_settings(self):
        for path in (self.path("admin", ".npmrc"), self.path("tools", "npmrc-link")):
            with self.subTest(path):
                code, out, err = self.muse("ask", "--file", path, "Reply with exactly: OK")
                self.assertEqual(code, 0, err)
                self.assertIn('<file project="genie-local" path="admin/.npmrc">\n# npm\'s settings', self.content())
        sent = len(self.mock_.posts())
        write(self.path("docs", "web", ".npmrc"), "legacy-peer-deps=true\n")  # not tracked
        write(os.path.join(self.e.projects, "other", ".npmrc"), "legacy-peer-deps=true\n")
        cases = {
            self.path("tools", ".npmrc"): "registry's address",
            self.path("web", ".npmrc"): "a setting about auth",
            self.path("docs", ".npmrc"): "a credentials file",
            self.path("docs", "web", ".npmrc"): "not a file genie-local tracks",
            os.path.join(self.e.projects, "other", ".npmrc"): "a credentials file",
        }
        self.e.write_config(self.mock_.port, privacy={"projects": ["genie-local", "other"], "deny": ["payroll"]})
        for path, why in cases.items():
            with self.subTest(path):
                code, out, err = self.muse("ask", "--file", path, "hello")
                self.assertEqual(code, 65, err)
                self.assertIn(why, err)
                self.assertNotIn("x" * 12, err)
        for privacy in ({"projects": ["genie-local"], "deny": [".npmrc"]}, {"projects": ["other"]}):
            with self.subTest(privacy):
                self.e.write_config(self.mock_.port, privacy=privacy)
                code, out, err = self.muse("ask", "--file", self.path("admin", ".npmrc"), "hello")
                self.assertEqual(code, 65, err)
                self.assertIn("is a credentials file, never sent to Muse", err)  # by its name, before the gate
        self.assertEqual(len(self.mock_.posts()), sent)

    def test_only_when_listed_and_each_project_by_its_own_name(self):
        self.e.write_config(self.mock_.port, privacy={"projects": ["other"]})
        code, out, err = self.muse("ask", "--file", self.path("admin", "src", "app.ts"), "hello")
        self.assertEqual(code, 65, err)
        self.assertIn("not in a project allowed for Muse", err)
        self.assertIn("genie-local, the repository at", err)
        self.assertEqual(self.mock_.posts(), [])
        self.e.write_config(self.mock_.port, privacy={"projects": ["genie-local", "other"]})
        code, out, err = self.muse("ask", "--file", self.path("projects", "other", "notes.md"), "Reply with exactly: OK")
        self.assertEqual(code, 0, err)
        self.assertIn('<file project="other" path="notes.md">', self.mock_.posts()[-1]["body"]["messages"][-1]["content"])

    def test_the_lookalike_folder_is_never_opened(self):
        shot = os.path.join(self.e.projects, "genie-local", "shot.png")
        with open(shot, "wb") as f:
            f.write(png())
        for argv in (["--image", shot, "x"], ["--prompt-file", os.path.join(self.e.projects, "genie-local", "notes.md")]):
            with self.subTest(argv[0]):
                code, out, err = self.muse("ask", *argv)
                self.assertEqual(code, 65, err)
                self.assertIn("which muse never opens", err)
        self.assertEqual(self.mock_.posts(), [])

    def test_config_show_says_where_it_points(self):
        code, out, err = self.muse("config", "show")
        self.assertEqual(code, 0, err)
        self.assertIn(f"genie-local: the repository at {self.top}, allowed", out)
        self.assertIn(f"{os.path.join(self.e.projects, 'genie-local')} is another folder: muse never opens it", out)
        report = json.loads(self.muse("config", "show", "--json")[1])
        self.assertEqual(report["projects"], [{"name": "genie-local", "path": self.top, "found": True}])
        self.assertEqual((report["genie_local"]["path"], report["genie_local"]["allowed"]), (self.top, True))
        self.assertEqual(report["genie_local"]["never_opened"], os.path.join(self.e.projects, "genie-local"))
        self.e.write_config(self.mock_.port)
        self.assertIn("genie-local: the repository at", self.muse("config", "show")[1])
        self.assertIn("not allowed (not in [privacy] projects)", self.muse("config", "show")[1])


if __name__ == "__main__":
    unittest.main()

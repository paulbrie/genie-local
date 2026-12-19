"""muse config and muse ask, as typed: outputs, exit codes, what may be sent."""

import json
import os
import socket
import unittest

from helpers import KEY, MuseTest, secret

import pngdraw  # noqa: E402 (helpers puts tools/muse on the path)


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


if __name__ == "__main__":
    unittest.main()

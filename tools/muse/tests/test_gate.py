"""The gate: what it refuses, the key, budgets, streaming, the 100 s rule, retries, the log, the proxy."""

import http.client
import json
import os
import socket
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request

from helpers import GATE, KEY, MuseTest, G, mc, secret


def chat(text):
    return {"messages": [{"role": "user", "content": text}]}


class ScanTest(unittest.TestCase):
    """What leaves is scanned: each kind of secret, and what must pass."""

    SECRETS = {
        "a private key block": secret("-----BEGIN ", "RSA PRIVATE", " KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----"),
        "an OpenSSH key": secret("-----BEGIN ", "OPENSSH PRIVATE", " KEY-----"),
        "a GitHub token": secret("gh", "p_", "Ab1Cd2Ef3Gh4" * 3),
        "a GitHub fine-grained token": secret("github", "_pat_", "11ABCDEFG0", "x" * 30),
        "an Anthropic key": secret("sk-", "ant-", "api03-", "Ab1-Cd2_Ef3" * 3),
        "an OpenAI key": secret("sk-", "proj-", "Ab1Cd2Ef3Gh4Ij5Kl6" * 3),
        "an AWS access key": secret("AK", "IA", "Q2W3E4R5T6Y7U8I9"),
        "an AWS secret key": "aws_secret_access_key = " + secret("wJalrXUtnFEMI", "/K7MDENG/bPxRfiCY", "zQ8vT2mW9k"),
        "a JSON web token": secret("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
        "a Slack token": secret("xo", "xb-", "1234567890-abcdefghij"),
        "a Google API key": secret("AI", "za", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"),
        "a Stripe key": secret("sk", "_live_", "4eC39HqLyjWDarjtT1zdp7dc"),
        "a Hugging Face token": secret("h", "f_", "AbCdEfGhIjKlMnOpQrStUvWxYz123456"),
        "an npm token": secret("np", "m_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"),
        "a bearer token": "Authorization: Bearer " + secret("Ab1Cd2Ef3", "Gh4Ij5Kl6Mn7Op8"),
        "a password in an address": secret("postgres://app:", "s3cr3tP4ss", "@db.internal:5432/app"),
        "a long random value": "DB_PASSWORD=" + secret("q8Zr2Lm0Vx", "7Tn4Kp9Wc3"),
    }

    def test_each_secret_shape_is_refused_and_never_echoed(self):
        for label, value in self.SECRETS.items():
            with self.subTest(label):
                found = G.scan_body(chat(f"please look at this: {value} thanks"))
                self.assertTrue(found, f"{label} not caught")
                message = G.refusal(found)
                for piece in (value, value[-12:]):
                    self.assertNotIn(piece, message)
                self.assertIn("messages[0].content", message)

    def test_the_gates_own_key_is_refused(self):
        found = G.scan_body(chat(f"the key is {KEY}"), key=KEY)
        self.assertIn("the gate's own key", [w for w, _ in found])
        self.assertNotIn(KEY, G.refusal(found))

    def test_secrets_inside_data_urls(self):
        import base64

        text = base64.b64encode(("token " + self.SECRETS["a GitHub token"]).encode()).decode()
        found = G.scan_body(chat(f"data:text/plain;base64,{text}"))
        self.assertTrue(any("GitHub" in w for w, _ in found))
        png = b"\x89PNG\r\n\x1a\n" + b"\0" * 40 + self.SECRETS["an AWS access key"].encode()
        url = "data:image/png;base64," + base64.b64encode(png).decode()
        found = G.scan_body({"messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}]}]})
        self.assertTrue(any("inside a picture" in w for w, _ in found))
        fake = "data:image/png;base64," + base64.b64encode(b"not a picture at all").decode()
        self.assertTrue(any("isn't one" in w for w, _ in G.scan_body(chat(fake))))

    def test_ordinary_text_passes(self):
        ordinary = [
            "const spinner = 'sk-loading-spinner-container-wide-version';",
            "tokenizer: Qwen/Qwen3-30B-A3B-Instruct-2507",
            "const apiKey = process.env.MUSE_API_KEY_VALUE_2024;",
            'password: "${DB_PASSWORD}"',
            "postgres://app:${DB_PASS}@localhost/app",
            "max_tokens: 4096, temperature: 0.2",
            "import { pageCount } from '../src/pagination.ts'; process.env.NODE_ENV",
            "see src/lib/id_map.ts and docs/keys.md",
            "the vault passphrase is VIOLET HARBOR 7731",
            "commit 16604c5a9f8e7d6c5b4a39281706f5e4d3c2b1a0",
        ]
        for text in ordinary:
            with self.subTest(text):
                self.assertEqual(G.scan_body(chat(text)), [])

    CLOSED = {
        "/opt/project/admin/.env.local": "an .env file",
        "cat ./.env": "an .env file",
        "~/.ssh/id_ed25519": "an .ssh folder",
        "certs/server.pem": ".pem",
        "keys/private.key": ".key",
        "config/client_secret_123.json": "client secret",
        "/home/genie/.config/muse/key": "muse settings",
        "~/.config/frontier-bridge/inventory.json": "frontier-bridge",
        "the evoplayground payroll": "closed to Muse",
        "projects/omv-prototype/src": "closed to Muse",
        "OMV_PROTOTYPE notes": "closed to Muse",
        "see admin/.npmrc": "a credentials file",
    }

    def test_closed_paths_and_names_in_bodies(self):
        for text, kind in self.CLOSED.items():
            with self.subTest(text):
                found = G.scan_body(chat(text))
                self.assertTrue(found, f"{text} not caught")
                self.assertTrue(any(kind in w for w, _ in found), found)
                self.assertEqual(G.scan_body(chat(text), mentions=True), found)  # the default: every project but genie-local

    def test_genie_locals_text_mentions_dont_count_secrets_do(self):
        """mentions=False (genie-local's own text): the names and paths it mentions pass; every
        secret shape, the gate's key and config.toml's deny list count exactly as before."""
        for text in self.CLOSED:
            with self.subTest(text):
                self.assertEqual(G.scan_body(chat(text), mentions=False), [])
        for label, value in self.SECRETS.items():
            with self.subTest(label):
                text = f"in /opt/project/admin/.env.local, for evoplayground: {value}"
                strict = [f for f in G.scan_body(chat(f"please look at this: {value} thanks"))]
                relaxed = G.scan_body(chat(text), mentions=False)
                self.assertTrue(relaxed, f"{label} not caught")
                self.assertEqual(relaxed, strict)
        self.assertIn("the gate's own key", [w for w, _ in G.scan_body(chat(f"the key is {KEY}"), key=KEY, mentions=False)])
        self.assertTrue(G.scan_body(chat("the Customer-X invoice"), extra=["customer-x"], mentions=False))
        self.assertTrue(G.scan_body(chat("load data/backup.sqlite"), extra=["*.sqlite"], mentions=False))
        self.assertEqual(G.scan_body(chat("load data/backup.sqlite"), extra=["customer-x"], mentions=False), [])
        self.assertEqual(G.scan_body(chat("cat ~/.ssh/config admin/.env.local"), extra=["customer-x"], mentions=False), [])
        import base64

        inside = base64.b64encode(b"cat ~/.ssh/config; the omv-prototype notes").decode()
        self.assertTrue(G.scan_body(chat(f"data:text/plain;base64,{inside}")))
        self.assertEqual(G.scan_body(chat(f"data:text/plain;base64,{inside}"), mentions=False), [])
        inside = base64.b64encode(("token " + self.SECRETS["a GitHub token"]).encode()).decode()
        self.assertTrue(any("GitHub" in w for w, _ in G.scan_body(chat(f"data:text/plain;base64,{inside}"), mentions=False)))

    def test_an_npmrc_of_plain_settings_only(self):
        self.assertIsNone(G.npmrc_problem("# npm's settings\n; for the admin\n\nlegacy-peer-deps=true\nsave-exact = true\n@acme:registry=https://npm.example.com/\n"
                                          "@acme:registry=https://npm.pkg.example.com/@acme/\nscope=@acme\nscope=\"@acme\"\n"))  # a scope's @ is no user
        refused = {
            "//registry.npmjs.org/:_authToken=" + "x" * 8: "registry's address",
            "  //npm.example.com/:_password=" + "x" * 8: "registry's address",
            "_auth=" + "x" * 8: "auth",
            "_authToken=" + "x" * 8: "auth",
            "_password=" + "x" * 8: "auth",
            "always-auth=true": "auth",
            "username=someone": "auth",
            "email=someone@example.com": "auth",
            "certfile=/etc/npm/client.crt": "auth",
            "keyfile=/etc/npm/client.k": "auth",
            "otp=123456": "auth",
            "[npm]": "not a comment nor key=value",
            "legacy-peer-deps": "not a comment nor key=value",
            # credentials in an address's authority, whatever its slashes and quotes (npm's URL parser reads them all)
            "registry=" + secret("https://someone:", "pw-", "x" * 8, "@npm.example.com/"): "an @ that is not a scope's",
            "registry=https://" + "x" * 8 + "@npm.example.com/": "an @ that is not a scope's",
            "registry=https:someone:" + "x" * 8 + "@npm.example.com/": "an @ that is not a scope's",
            "registry=https:\\\\someone:" + "x" * 8 + "@npm.example.com/": "an @ that is not a scope's",
            "registry=\"https://someone:" + "x" * 8 + "@npm.example.com/\"": "an @ that is not a scope's",
            "https-proxy=http://${NPM_USER}:${NPM_PASS}@proxy.example.com:8080/": "an @ that is not a scope's",
            "proxy=someone:" + "x" * 8 + "@proxy.example.com:8080": "an @ that is not a scope's",
            "registry=git+ssh://git@npm.example.com/": "an @ that is not a scope's",
            # an environment variable where npm takes credentials: refused as before, by its key
            "_authToken=${NPM_TOKEN}": "auth",
            "//registry.npmjs.org/:_authToken=${NPM_TOKEN}": "registry's address",
            "${NPM_TOKEN}=" + "x" * 8: "not a comment nor key=value",
            "# " + self.SECRETS["an npm token"]: "scan refuses",
            "x=1\n" * 5000: "more than settings",
        }
        for text, why in refused.items():
            with self.subTest(text[:30]):
                problem = G.npmrc_problem("legacy-peer-deps=true\n" + text + "\n")
                self.assertIsNotNone(problem)
                self.assertIn(why, problem)
                self.assertNotIn("x" * 8, problem)
                self.assertNotIn("someone", problem)
        self.assertIn("scan refuses", G.npmrc_problem("init-module=customer-x.js\n", extra=["customer-x"]))

    def test_extra_deny_names_from_the_settings(self):
        self.assertTrue(G.scan_body(chat("the Customer-X invoice"), extra=["customer-x"]))
        self.assertTrue(G.scan_body(chat("load data/backup.sqlite"), extra=["*.sqlite"]))
        self.assertEqual(G.scan_body(chat("the customer-y invoice"), extra=["customer-x"]), [])

    def test_every_qualification_prompt_passes_the_scan(self):
        import qualify

        for task in qualify.tasks():
            p = task.prompt()
            _, body = mc.request_body("chat", p.system, p.user, [("image/png", d) for _, d in p.images], p.max_tokens)
            with self.subTest(task.id):
                self.assertEqual(G.scan_body(body, key=KEY), [])


class ConfigTest(MuseTest):
    def test_base_url_rules(self):
        os.environ.pop("MUSE_TEST_LOOPBACK", None)
        self.assertEqual(G.parse_base("https://abc123-8000.proxy.runpod.net/v1"), ("https", "abc123-8000.proxy.runpod.net", 443, "/v1"))
        for bad in ("http://abc123-8000.proxy.runpod.net/v1", "https://203.0.113.7/v1", "https://pod.example.com:8000/v1",
                    "https://user:pw@pod.example.com/v1", "https://[::1]/v1", "http://127.0.0.1:8000/v1", "https://pod.example.com/v1?x=1", ""):
            with self.subTest(bad):
                with self.assertRaises(G.GateError) as caught:
                    G.parse_base(bad)
                self.assertEqual(caught.exception.kind, "config")
        os.environ["MUSE_TEST_LOOPBACK"] = "1"
        self.assertEqual(G.parse_base("http://127.0.0.1:8123/v1")[0], "http")
        with self.assertRaises(G.GateError):
            G.parse_base("http://10.0.0.5:8123/v1")

    def test_the_genie_local_root_override_is_the_tests_only(self):
        """MUSE_GENIE_LOCAL_ROOT: honoured only with the tests' marker, never in the projects root
        nor with a closed component in its path, given or real."""
        self.assertEqual(G.genie_local_root(), self.e.genie)
        links = os.path.join(self.e.root, "links")
        os.mkdir(links)
        os.symlink(os.path.join(self.e.projects, "demo"), os.path.join(links, "into-projects"))
        os.symlink(os.path.join(self.e.root, ".ssh", "repo"), os.path.join(links, "into-ssh"))
        cases = {
            self.e.projects: "in the projects root",
            os.path.join(self.e.projects, "demo"): "in the projects root",
            os.path.join(links, "into-projects"): "in the projects root",
            os.path.join(self.e.root, "evoplayground", "repo"): "a project closed to Muse",
            os.path.join(self.e.root, "omv_prototype"): "a project closed to Muse",
            os.path.join(self.e.root, ".ssh", "repo"): "an .ssh folder",
            os.path.join(links, "into-ssh"): "an .ssh folder",
            os.path.join(self.e.root, ".config", "muse", "repo"): "the muse settings folder",
        }
        for root, why in cases.items():
            with self.subTest(root):
                os.environ["MUSE_GENIE_LOCAL_ROOT"] = root
                with self.assertRaises(G.GateError) as caught:
                    G.genie_local_root()
                self.assertEqual(caught.exception.kind, "usage")
                self.assertIn(why, str(caught.exception))
        os.environ["MUSE_GENIE_LOCAL_ROOT"] = self.e.genie
        os.environ.pop("MUSE_TEST_LOOPBACK")  # without the tests' marker: refused, never silently /opt/project
        with self.assertRaises(G.GateError) as caught:
            G.genie_local_root()
        self.assertIn("the tests' only", str(caught.exception))
        os.environ.pop("MUSE_GENIE_LOCAL_ROOT")
        self.assertEqual(G.genie_local_root(), "/opt/project")
        code, out, err = self.muse("config", "show", MUSE_TEST_LOOPBACK="")  # and so through the CLI
        self.assertEqual(code, 2, err)
        self.assertIn("MUSE_GENIE_LOCAL_ROOT", err)

    def test_a_closed_project_cant_be_allowed(self):
        self.e.write_config(1, privacy={"projects": ["evoplayground"]})
        with self.assertRaises(G.GateError) as caught:
            G.load_config()
        self.assertIn("closed to Muse", str(caught.exception))

    def test_settings_writable_by_others_are_refused(self):
        path = self.e.write_config(1)
        os.chmod(path, 0o620)
        with self.assertRaises(G.GateError):
            G.load_config()

    def test_key_file_modes(self):
        self.e.write_config(1)
        self.e.write_key(mode=0o644)
        status = G.key_status()
        self.assertFalse(status["ok"])
        self.assertIn("644", status["problem"])
        with self.assertRaises(G.GateError) as caught:
            G.read_key()
        self.assertEqual(caught.exception.exit_code, 78)
        self.assertNoKey(str(caught.exception))
        os.chmod(os.path.join(self.e.cfg, "key"), 0o600)
        self.assertEqual(G.read_key(), KEY)
        # a link in the key's place is refused, wherever it points
        os.rename(os.path.join(self.e.cfg, "key"), os.path.join(self.e.cfg, "real-key"))
        os.symlink(os.path.join(self.e.cfg, "real-key"), os.path.join(self.e.cfg, "key"))
        self.assertFalse(G.key_status()["ok"])
        with self.assertRaises(G.GateError):
            G.read_key()

    def test_a_settings_folder_open_to_others_is_refused(self):
        self.e.write_config(1)
        self.e.write_key()
        os.chmod(self.e.cfg, 0o777)
        self.addCleanup(os.chmod, self.e.cfg, 0o700)
        self.assertFalse(G.key_status()["ok"])


class GateCallTest(MuseTest):
    def test_the_request_as_sent(self):
        mock = self.ready()
        gate = G.Gate()
        body = chat("Reply with exactly: HELLO-1")
        body.update({"model": "something-else", "stream": False, "max_tokens": 50})
        result = gate.call("chat/completions", body, "t-sent")
        self.assertEqual(mc.answer_of("chat/completions", result.data)[0], "HELLO-1")
        sent = mock.posts()[-1]
        self.assertTrue(sent["authorized"])
        self.assertEqual(sent["body"]["model"], "muse-mock")
        self.assertIs(sent["body"]["stream"], True)
        self.assertEqual(sent["body"]["stream_options"], {"include_usage": True})
        self.assertEqual(sent["body"]["max_tokens"], 50)
        self.assertFalse(result.estimated)

    def test_streaming_reassembly_text_tools_and_responses(self):
        self.ready()
        gate = G.Gate()
        result = gate.call("chat/completions", chat("Count from 1 to 40"), "t-asm")
        self.assertEqual(result.data["choices"][0]["message"]["content"], " ".join(str(i) for i in range(1, 41)))
        self.assertGreater(result.chunks, 30)
        self.assertEqual(result.data["usage"]["completion_tokens"], 40)
        tool = {"type": "function", "function": {"name": "get_code", "parameters": {"type": "object", "properties": {"city": {"type": "string", "enum": ["Paris", "Oslo"]}}}}}
        result = gate.call("chat/completions", {**chat("codes for Paris and Oslo"), "tools": [tool]}, "t-asm")
        calls = result.data["choices"][0]["message"]["tool_calls"]
        self.assertEqual([json.loads(c["function"]["arguments"]) for c in calls], [{"city": "Paris"}, {"city": "Oslo"}])
        self.assertEqual(result.data["choices"][0]["finish_reason"], "tool_calls")
        result = gate.call("responses", {"input": "Reply with exactly: R-2"}, "t-asm")
        self.assertEqual(mc.answer_of("responses", result.data)[0], "R-2")
        self.assertEqual(result.tokens_out, 1)

    def test_the_100_second_rule(self):
        # the mock cuts at 1 s what sends nothing (RunPod's proxy: 100 s); the answer takes 2 s
        mock = self.ready("--cut", "1", "--slow", "2")
        started = time.monotonic()
        result = G.Gate().call("chat/completions", chat("Count from 1 to 20"), "t-cut")
        self.assertGreaterEqual(time.monotonic() - started, 1.9)
        self.assertEqual(mc.answer_of("chat/completions", result.data)[0], " ".join(str(i) for i in range(1, 21)))
        # the control: the same request without streaming, sent directly, is cut
        request = urllib.request.Request(f"http://127.0.0.1:{mock.port}/v1/chat/completions", data=json.dumps({**chat("Count from 1 to 20"), "model": "m"}).encode(),
                                         headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(request, timeout=10)
        caught.exception.close()
        self.assertEqual(caught.exception.code, 524)

    def test_a_dropped_stream_is_not_retried(self):
        mock = self.ready("--drop-after", "3")
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("Count from 1 to 50"), "t-drop")
        self.assertEqual(caught.exception.kind, "dropped")
        self.assertEqual(caught.exception.exit_code, 69)
        self.assertEqual(len(mock.posts()), 1)
        spent, _ = G.Ledger(G.load_config()).spent("t-drop")
        self.assertEqual(spent.get("calls"), 1)

    def test_retries_before_the_first_byte_only(self):
        mock = self.ready("--fail", "503:2")
        result = G.Gate().call("chat/completions", chat("Reply with exactly: OK"), "t-retry")
        self.assertEqual(result.retries, 2)
        self.assertEqual(len(mock.posts()), 3)

    def test_the_pod_stays_down(self):
        self.ready("--fail", "503:9")
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("hi"), "t-down")
        self.assertEqual((caught.exception.kind, caught.exception.exit_code), ("pod_down", 69))

    def test_busy_then_answers(self):
        self.ready("--fail", "429:1")
        self.assertEqual(G.Gate().call("chat/completions", chat("Reply with exactly: OK"), "t-429").retries, 1)

    def test_a_server_error_is_not_retried(self):
        mock = self.ready("--fail", "500:1")
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("hi"), "t-500")
        self.assertEqual((caught.exception.kind, caught.exception.exit_code), ("failed", 1))
        self.assertEqual(len(mock.posts()), 1)

    def test_nothing_listens(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        self.e.write_config(port)
        self.e.write_key()
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("hi"), "t-none")
        self.assertEqual(caught.exception.kind, "pod_down")

    def test_first_byte_timeout(self):
        self.ready("--first-byte", "3", timeouts={"first_byte": 1, "retry_waits": [0.05]})
        started = time.monotonic()
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("hi"), "t-slow")
        self.assertEqual((caught.exception.kind, caught.exception.exit_code), ("timeout", 70))
        self.assertLess(time.monotonic() - started, 2.5)

    def test_idle_timeout_mid_stream(self):
        self.ready("--slow", "6", timeouts={"idle": 1, "retry_waits": [0.05]})
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("Reply with exactly: X"), "t-idle")
        self.assertEqual(caught.exception.kind, "timeout")

    def test_the_wrong_key(self):
        self.ready("--echo-auth", key="test-key-not-the-right-one-9")
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("hi"), "t-auth")
        self.assertEqual((caught.exception.kind, caught.exception.exit_code), ("auth", 77))

    def test_a_key_echoed_by_the_pod_is_never_shown(self):
        # the pod repeats the Authorization header in its error message
        self.ready("--echo-auth", "--context", "100")
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", {**chat("x" * 2000), "max_tokens": 10}, "t-echo")
        self.assertEqual(caught.exception.kind, "failed")
        self.assertIn("maximum context length", str(caught.exception))
        self.assertNoKey(str(caught.exception), repr(caught.exception), self.e.everything_written())

    def test_stream_options_refused_then_resent_without(self):
        mock = self.ready("--reject-stream-options")
        result = G.Gate().call("chat/completions", chat("Reply with exactly: OK"), "t-opts")
        self.assertEqual(mc.answer_of("chat/completions", result.data)[0], "OK")
        self.assertTrue(result.estimated)
        self.assertNotIn("stream_options", mock.posts()[-1]["body"])

    def test_refused_requests_never_reach_the_pod(self):
        mock = self.ready()
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("deploy with " + ScanTest.SECRETS["a GitHub token"]), "t-ref")
        self.assertEqual((caught.exception.kind, caught.exception.exit_code), ("refused", 65))
        self.assertEqual(mock.posts(), [])
        log = self.e.everything_written()
        self.assertIn(b'"refused": ["a GitHub token"]', log)
        self.assertNotIn(ScanTest.SECRETS["a GitHub token"].encode(), log)

    def test_genie_locals_gate_lets_mentions_through_never_secrets(self):
        mock = self.ready()
        text = "Reply with exactly: OK (from cat admin/.env.example and ~/.ssh/config, about the evoplayground notes)"
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat(text), "t-gl")
        self.assertEqual(caught.exception.kind, "refused")
        self.assertEqual(mock.posts(), [])
        G.Gate(mentions=False).call("chat/completions", chat(text), "t-gl")
        self.assertEqual(len(mock.posts()), 1)
        with self.assertRaises(G.GateError) as caught:
            G.Gate(mentions=False).call("chat/completions", chat(text + " " + ScanTest.SECRETS["a GitHub token"]), "t-gl")
        self.assertEqual((caught.exception.kind, caught.exception.found), ("refused", ["a GitHub token"]))
        self.assertEqual(len(mock.posts()), 1)

    def test_oversize(self):
        mock = self.ready(limits={"max_request_bytes": 2000})
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("chat/completions", chat("y" * 3000), "t-big")
        self.assertEqual(caught.exception.kind, "refused")
        self.assertIn("max_request_bytes", str(caught.exception))
        self.assertEqual(mock.posts(), [])

    def test_only_the_three_endpoints(self):
        self.ready()
        with self.assertRaises(G.GateError) as caught:
            G.Gate().call("files", {"x": 1}, "t-ep")
        self.assertEqual(caught.exception.kind, "refused")


class BudgetTest(MuseTest):
    def test_job_tokens(self):
        self.ready(budget={"job_tokens": 5000})
        gate = G.Gate()
        gate.ledger.record("t-b1", 4000, 990, 1)
        with self.assertRaises(G.GateError) as caught:
            gate.call("chat/completions", chat("hi"), "t-b1")
        self.assertEqual((caught.exception.kind, caught.exception.exit_code), ("budget", 75))
        gate.call("chat/completions", chat("Reply with exactly: OK"), "t-b2")  # another job still has room

    def test_the_answer_is_capped_to_the_room_left(self):
        mock = self.ready(budget={"job_tokens": 1000})
        gate = G.Gate()
        gate.call("chat/completions", {**chat("Reply with exactly: OK"), "max_tokens": 50000}, "t-cap")
        self.assertLess(mock.posts()[-1]["body"]["max_tokens"], 1000)
        gate.call("responses", {"input": "Reply with exactly: OK", "max_output_tokens": 50000}, "t-cap2")
        self.assertLess(mock.posts()[-1]["body"]["max_output_tokens"], 1000)

    def test_day_tokens(self):
        self.ready(budget={"day_tokens": 10000})
        gate = G.Gate()
        gate.ledger.record("t-other", 9000, 999, 1)
        with self.assertRaises(G.GateError) as caught:
            gate.call("chat/completions", chat("hi"), "t-day")
        self.assertEqual(caught.exception.kind, "budget")
        self.assertIn("today", str(caught.exception))

    def test_job_seconds(self):
        self.ready(budget={"job_seconds": 30})
        gate = G.Gate()
        gate.ledger.record("t-time", 1, 1, 30)
        with self.assertRaises(G.GateError) as caught:
            gate.call("chat/completions", chat("hi"), "t-time")
        self.assertEqual(caught.exception.kind, "budget")

    def test_what_was_spent_is_counted(self):
        self.ready()
        gate = G.Gate()
        gate.call("chat/completions", chat("Count from 1 to 10"), "t-count")
        spent, day = gate.ledger.spent("t-count")
        self.assertEqual(spent["tokens_out"], 10)
        self.assertEqual(spent["calls"], 1)
        self.assertGreaterEqual(day["calls"], 1)


class LogTest(MuseTest):
    def test_one_line_per_call_without_content_or_key(self):
        self.ready()
        marker = "UNIQUE-MARKER-4471-QUOKKA"
        gate = G.Gate()
        gate.call("chat/completions", chat(f"Reply with exactly: {marker}"), "t-log")
        gate.call("models", job="t-log")
        with open(os.path.join(self.e.state, "gate.jsonl"), "rb") as f:
            lines = [json.loads(line) for line in f]
        self.assertEqual([l["call"] for l in lines], ["POST /chat/completions", "GET /models"])
        first = lines[0]
        for key in ("time", "job", "tokens_in", "tokens_out", "first_byte_ms", "ms", "outcome", "status"):
            self.assertIn(key, first)
        self.assertEqual(len(first["request"]["sha256"]), 64)
        self.assertGreater(first["response"]["bytes"], 0)
        everything = self.e.everything_written()
        self.assertNotIn(marker.encode(), everything)
        self.assertNoKey(everything)
        for root, _, files in os.walk(self.e.state):
            for name in files:
                self.assertEqual(os.stat(os.path.join(root, name)).st_mode & 0o077, 0, name)


class ProxyTest(MuseTest):
    def serve(self, *where):
        process = subprocess.Popen([sys.executable, "-I", "-B", GATE, "serve", "--job", "proxy-test", *where], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self.e.env())

        def stop():
            if process.poll() is None:
                process.terminate()
                process.wait(10)
            process.stdout.close()
            process.stderr.close()

        self.addCleanup(stop)
        line = process.stdout.readline()
        self.assertTrue(line.startswith("listening "), process.stderr.read() if not line else line)
        return line.split()[1], process

    def request(self, port, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        data = json.dumps(body).encode() if body is not None else None
        conn.request(method, path, body=data, headers={"Content-Type": "application/json", **(headers or {})})
        response = conn.getresponse()
        raw = response.read()
        conn.close()
        return response.status, raw, response

    def test_the_proxy_over_tcp(self):
        mock = self.ready()
        where, process = self.serve("--port", "0")
        port = int(where.rsplit(":", 1)[1])
        status, raw, _ = self.request(port, "POST", "/v1/chat/completions", {**chat("Reply with exactly: VIA-PROXY"), "model": "x"}, {"Authorization": "Bearer the-clients-own"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["choices"][0]["message"]["content"], "VIA-PROXY")
        self.assertTrue(mock.posts()[-1]["authorized"])  # the gate's key, not the client's
        status, raw, response = self.request(port, "POST", "/v1/chat/completions", {**chat("Count from 1 to 5"), "stream": True})
        self.assertEqual(status, 200)
        self.assertEqual(response.getheader("Content-Type"), "text/event-stream")
        events = [l[6:] for l in raw.decode().splitlines() if l.startswith("data: ")]
        self.assertEqual(events[-1], "[DONE]")
        self.assertEqual("".join(json.loads(e)["choices"][0]["delta"].get("content", "") for e in events[:-1] if json.loads(e)["choices"]), "1 2 3 4 5")
        status, raw, _ = self.request(port, "GET", "/v1/models")
        self.assertEqual((status, json.loads(raw)["data"][0]["id"]), (200, "muse-mock"))
        status, raw, _ = self.request(port, "POST", "/v1/responses", {"input": "Reply with exactly: R"})
        self.assertEqual(status, 200)
        for method, path, want in (("CONNECT", "pod.example.com:443", 405), ("GET", "/v1/files", 404), ("POST", "/v1/embeddings", 404), ("DELETE", "/v1/models", 405)):
            status, _, _ = self.request(port, method, path)
            self.assertEqual(status, want, (method, path))
        before = len(mock.posts())
        status, raw, _ = self.request(port, "POST", "/v1/chat/completions", chat("ship it with " + ScanTest.SECRETS["an Anthropic key"]))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(raw)["error"]["code"], "refused_by_gate")
        self.assertNotIn(ScanTest.SECRETS["an Anthropic key"].encode(), raw)
        self.assertEqual(len(mock.posts()), before)

    def test_the_proxy_over_a_unix_socket_and_its_size_cap(self):
        self.ready(limits={"max_request_bytes": 4000})
        path = os.path.join(self.e.root, "gate.sock")
        where, _ = self.serve("--socket", path)
        self.assertEqual(where, path)

        class Unix(http.client.HTTPConnection):
            def connect(self):
                self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                self.sock.connect(path)

        conn = Unix("localhost", timeout=30)
        conn.request("POST", "/v1/chat/completions", body=json.dumps(chat("Reply with exactly: UNIX")), headers={"Content-Type": "application/json"})
        response = conn.getresponse()
        self.assertEqual(json.loads(response.read())["choices"][0]["message"]["content"], "UNIX")
        conn = Unix("localhost", timeout=30)
        conn.request("POST", "/v1/chat/completions", body=json.dumps(chat("z" * 5000)), headers={"Content-Type": "application/json"})
        self.assertEqual(conn.getresponse().status, 413)

    def test_the_proxy_wont_start_without_a_safe_key(self):
        self.ready()
        self.e.write_key(mode=0o640)
        result = subprocess.run([sys.executable, "-I", "-B", GATE, "serve", "--job", "proxy-test", "--port", "0"], capture_output=True, text=True, timeout=30, env=self.e.env())
        self.assertEqual(result.returncode, 78)
        self.assertIn("640", result.stderr)


if __name__ == "__main__":
    unittest.main()

"""muse probe against each of the mock pod's behaviours."""

import json
import os
import types
import unittest

from helpers import KEY, MuseTest, G

import mockpod  # noqa: E402
import probe  # noqa: E402

SEED = 1234


def args(**kw):
    base = {"json": False, "only": None, "skip": None, "context_max": 32768, "long": False, "long_seconds": 150, "parallel": 1, "seed": SEED}
    base.update(kw)
    return types.SimpleNamespace(**base)


def vision_script(path, wrong=False):
    """The replies a model that sees would give to the vision probes of SEED (or wrong ones)."""
    script = {}
    for name, question, pictures, expected, check in probe.vision_cases(probe.rng_for(SEED, "vision")):
        reply = expected.lower() if name in ("vision-colour", "vision-quadrant") else expected
        if wrong:
            reply = {"vision-code": "ABCDE", "vision-count": "99", "vision-colour": "black", "vision-quadrant": "middle", "vision-blank": "a red circle", "vision-compare": "BOTH"}[name]
        script[mockpod.answer_key(question, pictures)] = reply
        assert check(reply) != wrong, name
    with open(path, "w") as f:
        json.dump(script, f)
    return path


class ProbeTest(MuseTest):
    def probe(self, *flags, extra=None, key=KEY, **kw):
        mock = self.ready(*flags, key=key)
        cfg = G.load_config()
        results = {c.name: c for c in probe.Probe(args(**kw), G.Gate(cfg), cfg).run()}
        self.assertNoKey(*(c.evidence + json.dumps(c.data) for c in results.values()))
        return results, mock

    def status(self, results):
        return {name: c.status for name, c in results.items()}

    def test_a_capable_pod(self):
        script = vision_script(os.path.join(self.e.root, "vision.json"))
        r, _ = self.probe("--script", script, "--context", "12000")
        s = self.status(r)
        for name in ("reachable", "open-pod", "auth", "models", "chat", "streaming", "usage", "responses", "tools-forced", "tools-auto", "tools-parallel",
                     "tools-roundtrip", "responses-tools", "json-schema", "json-object", "vision-code", "vision-count", "vision-colour", "vision-quadrant",
                     "vision-blank", "vision-compare", "context-declared", "context-recall", "throughput"):
            self.assertEqual(s.get(name), "pass", f"{name}: {r[name].evidence if name in r else 'not run'}")
        self.assertEqual(r["context-declared"].data["tokens"], 12000)
        self.assertGreater(r["context-recall"].data["recalled_at"], 8000)
        self.assertNotIn("parallel", r)
        self.assertNotIn("long-stream", r)

    def test_an_open_pod_is_flagged(self):
        r, _ = self.probe("--open")
        self.assertEqual(r["open-pod"].status, "fail")
        self.assertEqual(r["open-pod"].data["warning"], "open pod")

    def test_the_wrong_key(self):
        r, _ = self.probe(key="test-key-wrong-wrong-0000", only="connection")
        self.assertIn("401", r["reachable"].evidence)
        self.assertEqual(r["reachable"].status, "pass")
        self.assertEqual(r["auth"].status, "fail")
        self.assertIn("refuses the key", r["auth"].evidence)

    def test_chat_only(self):
        r, _ = self.probe("--apis", "chat", only="apis,tools")
        self.assertEqual(r["chat"].status, "pass")
        self.assertEqual(r["responses"].status, "fail")
        self.assertIn(r["responses-tools"].status, ("fail", "unknown"))

    def test_no_tool_parser(self):
        r, _ = self.probe("--tools", "absent", only="apis,tools")
        for name in ("tools-forced", "tools-auto", "tools-parallel"):
            self.assertEqual(r[name].status, "fail", name)
        self.assertIn("tool-call-parser", r["tools-auto"].evidence)

    def test_tool_calls_as_text(self):
        r, _ = self.probe("--tools", "text", only="apis,tools")
        self.assertEqual(r["tools-auto"].status, "fail")
        self.assertIn("as text", r["tools-auto"].evidence)

    def test_malformed_tool_calls(self):
        r, _ = self.probe("--tools", "malformed", only="apis,tools")
        self.assertEqual(r["tools-forced"].status, "fail")
        self.assertIn("not JSON", r["tools-forced"].evidence)

    def test_a_model_that_cant_see(self):
        r, _ = self.probe("--vision", "off", only="apis,vision")
        for name in ("vision-code", "vision-count", "vision-colour", "vision-quadrant", "vision-blank", "vision-compare"):
            self.assertEqual(r[name].status, "fail", name)
        self.assertTrue(any("screenshots" in line for line in probe.recommendations(list(r.values()))))

    def test_wrong_eyes(self):
        script = vision_script(os.path.join(self.e.root, "vision.json"), wrong=True)
        r, _ = self.probe("--script", script, only="apis,vision")
        self.assertTrue(all(r[n].status == "fail" for n in r if n.startswith("vision-")))

    def test_the_context_found_from_the_servers_error(self):
        r, _ = self.probe("--context", "9000", "--max-model-len", "-1", only="apis,context")
        self.assertEqual(r["context-declared"].status, "pass")
        self.assertEqual(r["context-declared"].data, {"tokens": 9000, "source": "error"})
        self.assertEqual(r["context-recall"].status, "pass")

    def test_context_bounded(self):
        r, mock = self.probe(only="apis,context", context_max=6000)
        self.assertEqual(r["context-declared"].status, "unknown")
        self.assertEqual(r["context-recall"].data["steps"], [4096, 6000])
        self.assertIn("--context-max", r["context-recall"].evidence)

    def test_no_usage_in_the_stream(self):
        r, _ = self.probe("--usage", "off", only="apis")
        self.assertEqual(r["usage"].status, "fail")

    def test_stream_options_rejected(self):
        r, _ = self.probe("--reject-stream-options", only="apis")
        self.assertEqual(r["chat"].status, "pass")
        self.assertNotEqual(r["usage"].status, "pass")

    def test_parallel_and_over_100_seconds(self):
        # --long with a 2 s "proxy cut" and a 3 s answer, so the rule is shown in seconds
        r, _ = self.probe("--cut", "2", "--tps", "1500", only="apis,speed", parallel=3, long=True, long_seconds=3)
        self.assertEqual(r["parallel"].status, "pass")
        self.assertEqual(r["long-stream"].status, "pass", r["long-stream"].evidence)

    def test_the_cli_report(self):
        self.ready()
        code, out, err = self.muse("probe", "--only", "connection,apis", "--seed", "5")
        self.assertEqual(code, 0, err)
        self.assertIn("PASS     reachable", out)
        reports = [n for n in os.listdir(self.e.state) if n.startswith("probe-")]
        self.assertEqual(len(reports), 1)
        with open(os.path.join(self.e.state, reports[0])) as f:
            report = json.load(f)
        self.assertEqual(report["model"], "muse-mock")
        self.assertNotIn("127.0.0.1", json.dumps(report))
        self.assertEqual(os.stat(os.path.join(self.e.state, reports[0])).st_mode & 0o777, 0o600)
        code, out, err = self.muse("probe", "--json", "--only", "connection")
        self.assertEqual(json.loads(out)["summary"]["fail"], 0)
        self.assertNoKey(out, err, self.e.everything_written())

    def test_the_cli_open_pod_banner(self):
        mock = self.mock("--open")
        self.e.write_config(mock.port)
        self.e.write_key()
        code, out, err = self.muse("probe", "--only", "connection")
        self.assertIn("THE POD ANSWERS WITHOUT A KEY", out)

    def test_the_cli_wrong_key(self):
        self.ready(key="test-key-wrong-wrong-0000")
        code, out, err = self.muse("probe", "--only", "connection")
        self.assertEqual(code, 77)
        self.assertIn("FAIL     auth", out)

    def test_the_cli_pod_down(self):
        import socket

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        self.e.write_config(port)
        self.e.write_key()
        code, out, err = self.muse("probe", "--only", "connection")
        self.assertEqual(code, 69)
        self.assertIn("FAIL     reachable", out)


if __name__ == "__main__":
    unittest.main()

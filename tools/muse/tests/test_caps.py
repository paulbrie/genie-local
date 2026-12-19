"""The answer's floor for a reasoning model, and "cut by the cap" told apart from a wrong answer.

The mock's --think N plays a reasoning model: N hidden tokens before each
answer, counted against its cap; a cap too small cuts the answer (chat:
finish_reason "length"; Responses: status "incomplete").
"""

import json
import os
import types
import unittest

from helpers import MuseTest, G, mc

import mockpod  # noqa: E402
import probe  # noqa: E402
import qualify  # noqa: E402


def chat(text):
    return {"messages": [{"role": "user", "content": text}]}


class CapsTest(MuseTest):
    def test_the_gates_default_cap_is_the_floor(self):
        mock = self.ready()
        G.Gate().call("chat/completions", chat("Reply with exactly: OK"), "t-floor")
        self.assertEqual(mock.posts()[-1]["body"]["max_tokens"], 16000)
        # an old settings file's 4096 is raised to the floor ...
        self.e.write_config(mock.port, limits={"max_output_tokens": 4096})
        G.Gate().call("responses", {"input": "Reply with exactly: OK"}, "t-floor2")
        self.assertEqual(mock.posts()[-1]["body"]["max_output_tokens"], 16000)
        # ... unless the floor itself is lowered; a cap the request names is kept
        self.e.write_config(mock.port, limits={"max_output_tokens": 4096, "min_output_tokens": 1000})
        G.Gate().call("chat/completions", chat("Reply with exactly: OK"), "t-floor3")
        self.assertEqual(mock.posts()[-1]["body"]["max_tokens"], 4096)
        G.Gate().call("chat/completions", {**chat("Reply with exactly: OK"), "max_tokens": 300}, "t-floor4")
        self.assertEqual(mock.posts()[-1]["body"]["max_tokens"], 300)

    def test_truncation_is_seen_on_both_wires(self):
        self.ready("--think", "500")
        gate = G.Gate()
        result = gate.call("chat/completions", {**chat("Reply with exactly: OK"), "max_tokens": 200}, "t-cut")
        self.assertTrue(mc.truncated("chat/completions", result))
        self.assertEqual(mc.finish_of("chat/completions", result.data), "length")
        result = gate.call("responses", {"input": "Reply with exactly: OK", "max_output_tokens": 200}, "t-cut")
        self.assertTrue(mc.truncated("responses", result))
        self.assertEqual(result.data["status"], "incomplete")
        result = gate.call("chat/completions", chat("Reply with exactly: OK"), "t-cut")
        self.assertFalse(mc.truncated("chat/completions", result))
        self.assertEqual(mc.answer_of("chat/completions", result.data)[0], "OK")

    def test_ask_says_when_its_answer_was_cut(self):
        self.ready("--think", "500")
        code, out, err = self.muse("ask", "--max-tokens", "100", "Reply with exactly: OK")
        self.assertEqual(code, 1)
        self.assertIn("cut by its cap (100 tokens)", err)
        code, out, err = self.muse("ask", "Reply with exactly: OK")
        self.assertEqual((code, out.strip()), (0, "OK"), err)

    def test_ask_reads_a_long_prompt_from_a_file(self):
        mock = self.ready(privacy={"projects": ["demo"]})
        long = os.path.join(self.e.root, "prompt.md")
        with open(long, "w") as f:
            f.write("Reply with exactly: FROM-FILE\n" + "context line\n" * 5000)
        code, out, err = self.muse("ask", "--prompt-file", long)
        self.assertEqual((code, out.strip()), (0, "FROM-FILE"), err)
        self.assertEqual(mock.posts()[-1]["body"]["messages"][-1]["content"].count("context line"), 5000)
        self.assertEqual(self.muse("ask", "x", "--prompt-file", long)[0], 2)
        self.assertEqual(self.muse("ask")[0], 2)
        # as --system and --image: not from a closed path, not from a project not allowed
        closed = os.path.join(self.e.root, ".env.prompt")
        with open(closed, "w") as f:
            f.write("x\n")
        self.assertEqual(self.muse("ask", "--prompt-file", closed)[0], 65)
        other = self.e.project("other", {"p.md": "Reply with exactly: NO\n"})
        code, _, err = self.muse("ask", "--prompt-file", os.path.join(other, "p.md"))
        self.assertEqual(code, 65)
        self.assertIn("not allowed", err)
        mine = self.e.project("demo", {"p.md": "Reply with exactly: YES\n"})
        self.assertEqual(self.muse("ask", "--prompt-file", os.path.join(mine, "p.md"))[1].strip(), "YES")

    def probe(self, **limits):
        mock = self.ready("--think", "1000", limits=limits) if limits else self.ready("--think", "1000")
        cfg = G.load_config()
        args = types.SimpleNamespace(json=False, only="apis,tools,json", skip=None, context_max=32768, long=False, long_seconds=150, parallel=1, seed=7)
        return {c.name: c for c in probe.Probe(args, G.Gate(cfg), cfg).run()}, mock

    def test_the_probe_leaves_a_reasoning_model_room(self):
        r, mock = self.probe()
        for name in ("chat", "responses", "tools-roundtrip", "json-schema", "json-object"):
            self.assertEqual(r[name].status, "pass", f"{name}: {r[name].evidence}")
        self.assertTrue(all((p["body"].get("max_tokens") or p["body"].get("max_output_tokens") or 0) >= 16000 or "tools" in p["body"]
                            for p in mock.posts() if "Reply with exactly" in json.dumps(p["body"])))

    def test_the_probe_tells_a_cut_answer_from_a_wrong_one(self):
        r, _ = self.probe(min_output_tokens=100)
        self.assertEqual(r["json-schema"].status, "unknown")  # it needs chat, which was cut, not failed
        for name in ("chat", "responses"):
            self.assertEqual(r[name].status, "truncated", f"{name}: {r[name].evidence}")
            self.assertIn("truncated by the cap (400 tokens", r[name].evidence)
        self.assertTrue(any("min_output_tokens" in line for line in probe.recommendations(list(r.values()))))

    def test_the_cli_counts_truncated_probes(self):
        self.ready("--think", "1000", limits={"min_output_tokens": 100})
        code, out, err = self.muse("probe", "--only", "apis,json")
        self.assertIn("TRUNCATED chat", out.replace("TRUNCATED  ", "TRUNCATED "))
        self.assertIn("truncated by the cap", out)
        self.assertNotIn("FAIL     chat", out)

    def test_qualify_gives_each_task_the_floor(self):
        task = {t.id: t for t in qualify.tasks()}["steps"]
        p = task.prompt()
        self.assertLess(p.max_tokens, 3000)
        script = os.path.join(self.e.root, "script.json")
        with open(script, "w") as f:
            json.dump({mockpod.answer_key(p.user, []): qualify_answer("steps")}, f)
        mock = self.ready("--script", script, "--think", "3000")
        code, out, err = self.muse("qualify", "--runs", "1", "--only", "steps", "--json")
        self.assertEqual(code, 0, err)
        report = json.loads(out)
        self.assertEqual(report["summary"]["passed_every_run"], 1)
        self.assertEqual(mock.posts()[-1]["body"]["max_tokens"], 16000)
        # with the floor lowered under what the model thinks, the run is "truncated", not a wrong answer
        mock = self.ready("--script", script, "--think", "3000", limits={"min_output_tokens": 500})
        code, out, err = self.muse("qualify", "--runs", "1", "--only", "steps", "--json")
        run = json.loads(out)["tasks"][0]["runs"][0]
        self.assertFalse(run["passed"])
        self.assertTrue(run["truncated"])
        self.assertIn("truncated by the cap", run["error"])
        self.assertEqual(mock.posts()[-1]["body"]["max_tokens"], p.max_tokens)


def qualify_answer(tid):
    folder = os.path.join(os.path.dirname(qualify.__file__), "qualify", "answers", tid)
    with open(os.path.join(folder, "perfect.txt")) as f:
        return f.read()


if __name__ == "__main__":
    unittest.main()

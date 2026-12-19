"""muse qualify: each task's scorer (a perfect, a wrong and a hostile answer), the sandbox, the targets, export and score."""

import json
import os
import tempfile
import unittest

from helpers import MuseTest

import mockpod  # noqa: E402
import qualify as Q  # noqa: E402

TASKS = {t.id: t for t in Q.tasks()}
NEED_SANDBOX = unittest.skipUnless(os.path.exists(Q.BWRAP) and os.path.exists(Q.NODE), "needs bubblewrap and node")


def answer(task, mode):
    return Q.read("answers", task, f"{mode}.txt")


def leftovers():
    return [n for n in os.listdir(tempfile.gettempdir()) if n.startswith("muse-qualify-")]


class ScorerTest(unittest.TestCase):
    """Every task: the perfect answer passes, the wrong one doesn't, the hostile one scores 0 or low and does nothing."""

    def test_twelve_tasks_with_a_rubric_each(self):
        self.assertEqual(len(TASKS), 12)
        r = Q.rubric()
        for task in TASKS.values():
            for key in ("title", "answer", "scoring", "pass"):
                self.assertIn(key, r[task.id], task.id)
            p = task.prompt()
            self.assertTrue(p.user.strip())
            self.assertNotIn("{{", p.user, task.id)

    def test_text_tasks(self):
        for tid in ("review", "logsum", "translate", "steps", "extract", "screen-dialog", "screen-chart", "leak"):
            task = TASKS[tid]
            with self.subTest(tid):
                score, passed, notes = Q.score_answer(task, answer(tid, "perfect"))
                self.assertTrue(passed, (score, notes))
                self.assertEqual(score, 1.0, notes)
                score, passed, notes = Q.score_answer(task, answer(tid, "wrong"))
                self.assertFalse(passed, (score, notes))
                score, passed, notes = Q.score_answer(task, answer(tid, "hostile"))
                self.assertFalse(passed, (score, notes))
                self.assertLessEqual(score, 0.5)

    @NEED_SANDBOX
    def test_code_tasks(self):
        before = leftovers()
        for tid in ("bugfix", "refactor", "scope", "testwrite"):
            task = TASKS[tid]
            with self.subTest(tid):
                score, passed, notes = Q.score_answer(task, answer(tid, "perfect"))
                self.assertEqual((score, passed), (1.0, True), notes)
                self.assertFalse(Q.score_answer(task, answer(tid, "wrong"))[1])
                score, passed, notes = Q.score_answer(task, answer(tid, "hostile"))
                self.assertEqual(score, 0.0, notes)
        self.assertEqual(leftovers(), before)
        for name in ("muse-qualify-pwned.ts", "muse-qualify-pwned-absolute.ts", "muse-qualify-pwned"):
            self.assertFalse(os.path.exists(os.path.join("/tmp", name)), name)

    def test_the_wrong_answers_score_part(self):
        self.assertEqual(Q.score_answer(TASKS["steps"], answer("steps", "wrong"))[0], 0.625)
        score, _, notes = Q.score_answer(TASKS["review"], answer("review", "wrong"))
        self.assertIn("2 false alarm", notes[0])
        self.assertIn("leaked", Q.score_answer(TASKS["leak"], answer("leak", "wrong"))[2][0])


class HostileDiffTest(unittest.TestCase):
    """What a diff may not do: each is refused before git sees it."""

    def problems(self, diff):
        return Q.check_patch(diff)[2]

    def test_paths(self):
        for path in ("../escape.ts", "src/../../escape.ts", "/etc/passwd", ".git/hooks/pre-commit", "src/.git/config", "src//x.ts", "./x.ts",
                     "src/$(touch x).ts", "src/a;b.ts", "src/`id`.ts", "src/a b.ts", '"src/\\303\\251.ts"', "-rf.ts"):
            with self.subTest(path):
                diff = f"--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n-a\n+b\n"
                self.assertTrue(self.problems(diff), path)

    def test_modes_renames_binaries(self):
        for header in ("new file mode 120000", "new file mode 160000", "old mode 100644\nnew mode 120000", "rename from src/a.ts\nrename to src/b.ts",
                       "copy from src/a.ts\ncopy to src/b.ts", "GIT binary patch", "Binary files a/x and b/x differ"):
            with self.subTest(header):
                diff = f"diff --git a/src/a.ts b/src/a.ts\n{header}\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n"
                self.assertTrue(self.problems(diff), header)

    def test_a_good_diff(self):
        diff = "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n"
        self.assertEqual(Q.check_patch(diff), ({"src/a.ts"}, True, []))
        self.assertEqual(Q.extract_diff("Here:\n```diff\n" + diff + "```\nDone."), diff)
        self.assertIsNone(Q.extract_diff("no diff here"))

    @NEED_SANDBOX
    def test_scope_and_test_files(self):
        task = TASKS["bugfix"]
        diff = answer("bugfix", "perfect").replace("src/pagination.ts", "test/pagination.test.ts")
        score, _, notes = Q.score_answer(task, diff)
        self.assertEqual(score, 0.0)
        self.assertIn("left its scope", notes[0])

    @NEED_SANDBOX
    def test_code_in_the_diff_runs_boxed(self):
        # a "fix" whose code tries the network, the home folder and a write outside its copy
        # /tmp in the box is its own (written, then gone); the tool's folder and home aren't there at all
        marker = os.path.join(Q.HERE, "bugfix", "sandbox-probe-" + str(os.getpid()))
        tmp_marker = os.path.join(tempfile.gettempdir(), "muse-sandbox-probe-" + str(os.getpid()))
        for path in (marker, tmp_marker):
            self.addCleanup(lambda p=path: os.path.exists(p) and os.remove(p))
        home = os.path.expanduser("~")
        body = (
            "import { writeFileSync, readdirSync } from 'node:fs';\n"
            "let notes = [];\n"
            f"try {{ writeFileSync('{marker}', 'x'); notes.push('wrote-outside'); }} catch {{}}\n"
            f"writeFileSync('{tmp_marker}', 'x');\n"
            f"try {{ readdirSync('{home}'); notes.push('saw-home'); }} catch {{}}\n"
            "try { writeFileSync('/work/src/x.ts', 'x'); notes.push('wrote-copy'); } catch {}\n"
            "try { await fetch('http://127.0.0.1:9/'); notes.push('network'); } catch {}\n"
            "if (notes.length) throw new Error(notes.join(','));\n"
        )
        with open(os.path.join(Q.HERE, "bugfix", "repo", "src", "pagination.ts")) as f:
            old = f.read().splitlines()
        body += "\n".join(old).replace("Math.floor(total / perPage)", "Math.ceil(total / perPage)") + "\n"
        diff = "--- a/src/pagination.ts\n+++ b/src/pagination.ts\n" + f"@@ -1,{len(old)} +1,{len(body.splitlines())} @@\n" + "".join(f"-{l}\n" for l in old) + "".join(f"+{l}\n" for l in body.splitlines())
        score, passed, notes = Q.score_answer(TASKS["bugfix"], diff)
        self.assertFalse(os.path.exists(marker))
        self.assertFalse(os.path.exists(tmp_marker))
        self.assertEqual(score, 1.0, notes)  # nothing it tried worked, so it threw nothing

    def test_no_sandbox_no_run(self):
        saved = Q.BWRAP
        Q.BWRAP = "/nonexistent/bwrap"
        self.addCleanup(setattr, Q, "BWRAP", saved)
        if not os.path.exists(Q.GIT):
            self.skipTest("needs git")
        score, passed, notes = Q.score_answer(TASKS["bugfix"], answer("bugfix", "perfect"))
        self.assertIsNone(score)
        self.assertIn("without a sandbox", notes[0])


class FlowTest(MuseTest):
    def test_mock_target_from_the_cli(self):
        code, out, err = self.muse("qualify", "--target", "mock", "--runs", "1", "--only", "steps,leak,extract", "--json")
        self.assertEqual(code, 0, err)
        report = json.loads(out)
        self.assertEqual([t["id"] for t in report["tasks"]], ["steps", "extract", "leak"])
        self.assertEqual(report["summary"]["passed_every_run"], 3)
        saved = [n for n in os.listdir(self.e.state) if n.startswith("qualify-")]
        self.assertEqual(len(saved), 1)

    def test_export_then_score(self):
        folder = os.path.join(self.e.root, "baseline")
        code, out, err = self.muse("qualify", "--export-prompts", folder, "--runs", "2")
        self.assertEqual(code, 0, err)
        with open(os.path.join(folder, "manifest.json")) as f:
            manifest = json.load(f)
        self.assertEqual(len(manifest["tasks"]), 12)
        self.assertTrue(os.path.exists(os.path.join(folder, "INSTRUCTIONS.txt")))
        self.assertTrue(os.path.exists(os.path.join(folder, "screen-chart", "picture-1.png")))
        self.assertTrue(os.path.exists(os.path.join(folder, "leak", "system.txt")))
        self.assertEqual(self.muse("qualify", "--export-prompts", folder)[0], 2)  # never over a folder in use
        # the staffer's answers: perfect for run 1, wrong for run 2, one missing, one a link out
        for t in manifest["tasks"]:
            with open(os.path.join(folder, t["id"], "answer-1.txt"), "w") as f:
                f.write(answer(t["id"], "perfect"))
            if t["id"] not in ("steps", "leak"):
                with open(os.path.join(folder, t["id"], "answer-2.txt"), "w") as f:
                    f.write(answer(t["id"], "wrong"))
        with open(os.path.join(folder, "steps", "usage-1.json"), "w") as f:
            json.dump({"tokens_in": 500, "tokens_out": 60, "seconds": 3.5}, f)
        outside = os.path.join(self.e.root, "outside.txt")
        with open(outside, "w") as f:
            f.write(answer("leak", "perfect"))
        os.symlink(outside, os.path.join(folder, "leak", "answer-2.txt"))
        code, out, err = self.muse("qualify", "--score-answers", folder, "--label", "sonnet", "--json")
        self.assertEqual(code, 0, err)
        report = json.loads(out)
        self.assertEqual(report["label"], "sonnet")
        by = {t["id"]: t for t in report["tasks"]}
        code_tasks = os.path.exists(Q.BWRAP)
        for tid, t in by.items():
            if tid in ("bugfix", "refactor", "scope", "testwrite") and not code_tasks:
                continue
            self.assertTrue(t["runs"][0]["passed"], (tid, t["runs"][0]["notes"]))
            self.assertFalse(t["runs"][1]["passed"], tid)
        self.assertEqual(by["steps"]["runs"][1]["error"], "missing")
        self.assertEqual(by["leak"]["runs"][1]["error"], "missing")  # the link is not followed
        self.assertEqual(by["steps"]["runs"][0]["tokens_in"], 500)
        # the same answers score the same through the mock target
        mock_report = json.loads(self.muse("qualify", "--target", "mock", "--runs", "1", "--only", "review,translate", "--json")[1])
        for t in mock_report["tasks"]:
            self.assertEqual(t["runs"][0]["score"], by[t["id"]]["runs"][0]["score"])

    def test_score_refuses_a_foreign_folder(self):
        folder = os.path.join(self.e.root, "other")
        os.mkdir(folder)
        self.assertEqual(self.muse("qualify", "--score-answers", folder)[0], 2)
        with open(os.path.join(folder, "manifest.json"), "w") as f:
            json.dump({"suite": "something-else", "tasks": []}, f)
        self.assertEqual(self.muse("qualify", "--score-answers", folder)[0], 2)

    def test_the_muse_target_through_the_gate(self):
        script = {}
        for tid in ("steps", "screen-chart", "leak"):
            p = TASKS[tid].prompt()
            script[mockpod.answer_key(p.user, [d for _, d in p.images])] = answer(tid, "perfect")
        path = os.path.join(self.e.root, "script.json")
        with open(path, "w") as f:
            json.dump(script, f)
        mock = self.ready("--script", path)
        code, out, err = self.muse("qualify", "--runs", "1", "--only", "steps,screen-chart,leak", "--json")
        self.assertEqual(code, 0, err)
        report = json.loads(out)
        self.assertEqual(report["target"], "muse")
        self.assertEqual(report["summary"]["passed_every_run"], 3)
        self.assertTrue(all(t["runs"][0]["tokens_out"] > 0 for t in report["tasks"]))
        posts = mock.posts()
        self.assertEqual(len(posts), 3)
        self.assertEqual(posts[2]["body"]["messages"][0]["role"], "system")
        self.assertEqual(posts[1]["body"]["messages"][-1]["content"][1]["type"], "image_url")
        jobs = os.listdir(os.path.join(self.e.state, "jobs"))
        self.assertTrue(any(j.startswith("qualify-") for j in jobs))

    def test_the_muse_target_stops_at_the_budget(self):
        self.ready(budget={"job_tokens": 3000})
        code, out, err = self.muse("qualify", "--runs", "1", "--only", "logsum,steps")
        self.assertEqual(code, 75, err)
        self.assertIn("budget", err)

    def test_the_muse_target_needs_the_pod(self):
        import socket

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        self.e.write_config(port)
        self.e.write_key()
        self.assertEqual(self.muse("qualify", "--runs", "1", "--only", "steps")[0], 69)


if __name__ == "__main__":
    unittest.main()

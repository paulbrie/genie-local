import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";

import {
  cleanLine,
  currentTerminal,
  describeCommand,
  diskFull,
  foundJob,
  lastLines,
  outcomeOf,
  parseProbe,
  parseServersConfig,
  progressOf,
  quietAfterSeconds,
  recordedJob,
  remoteProgram,
  serverView,
  sshArgs,
  sshFailure,
  summaryLine,
  type Probe,
} from "./servers-core";
import { modelMark, span } from "./servers-words";

const GB = 1024 ** 3;
const NOW = 1_797_300_000; // (seconds, as the servers say it)

function probe(over: Partial<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    v: 1,
    now: NOW,
    host: "taz-paul-t8",
    cores: 16,
    uptime: 3600,
    load: [0.1, 0.2, 0.3],
    cpu: 3.5,
    windowTicks: 800,
    hz: 100,
    mem: { total: 32 * GB, available: 30 * GB },
    disks: [{ path: "/", total: 154 * GB, free: 140 * GB }],
    jobs: [],
    found: [],
    ...over,
  });
}

const job = (over: Record<string, unknown> = {}, entry: Record<string, unknown> = {}) => ({
  job: {
    v: 1,
    id: "20261217-190102-ab12",
    what: "Final check of g-s5",
    ticket: 958,
    project: "armata",
    agent: { name: "Ramona", session: "$3", created: 1797000000, kind: "claude", model: "opus" },
    folder: "/home/genie/armata",
    command: ["npm", "run", "lite:final", "--", "--from", "runs/g-s5.json", "--out", "runs/w.json"],
    log: null,
    started: NOW - 3600,
    pid: 4242,
    ...over,
  },
  state: "running",
  exit: null,
  stop: null,
  log: { size: 100, mtime: NOW - 30, head: "243 battles across 3 maps, 3 armies and 3 opponents.\n", tail: "Map 3001 done (81/243 battles)\nMap 3002 done (162/243 battles)\n" },
  procs: 5,
  cpuTicks: 760,
  rss: 9 * GB,
  ...entry,
});

const read = (over: Partial<Record<string, unknown>> = {}) => parseProbe(probe(over)) as Probe;

describe("parseServersConfig", () => {
  it("reads servers with the shared ssh settings", () => {
    const out = parseServersConfig({ ssh: { user: "genie", key: "~/.ssh/k" }, servers: [{ name: "t1", host: "192.0.2.11" }, { name: "t2", host: "t2.lan", port: 2222, note: "RHEL" }] });
    assert.deepEqual(out, {
      servers: [
        { name: "t1", host: "192.0.2.11", user: "genie", key: "~/.ssh/k", port: 22, note: "" },
        { name: "t2", host: "t2.lan", user: "genie", key: "~/.ssh/k", port: 2222, note: "RHEL" },
      ],
    });
  });

  it("refuses anything ssh could take as an option or a command, and repeated names", () => {
    for (const host of ["-oProxyCommand=sh", "a b", "10.0.0.1;id", "10.0.0.256", ""])
      assert.ok("error" in parseServersConfig({ servers: [{ name: "t1", host }] }), host);
    for (const key of ["../k", "~/../k", "-i", "k", "~/k\n"])
      assert.ok("error" in parseServersConfig({ ssh: { key }, servers: [{ name: "t1", host: "10.0.0.1" }] }), key);
    assert.ok("error" in parseServersConfig({ servers: [{ name: "t1", host: "10.0.0.1" }, { name: "t1", host: "10.0.0.2" }] }));
    assert.ok("error" in parseServersConfig({ servers: [{ name: "T 1", host: "10.0.0.1" }] }));
    assert.ok("error" in parseServersConfig({ servers: [] }));
    assert.ok("error" in parseServersConfig(null));
  });
});

describe("ssh", () => {
  it("runs one fixed command, the host after `--`", () => {
    const argv = sshArgs({ name: "t1", host: "10.0.0.1", user: "genie", key: "~/.ssh/k", port: 22, note: "" }, "/home/genie");
    assert.deepEqual(argv.slice(-3), ["--", "10.0.0.1", "python3 -I -"]);
    assert.equal(argv[argv.indexOf("-i") + 1], "/home/genie/.ssh/k");
    assert.ok(argv.includes("BatchMode=yes") && argv.includes("IdentitiesOnly=yes"));
  });

  it("hands the request to Python as the same data, whatever it holds", () => {
    const request = { action: "x", what: `a "quote" 'too' $(id) \`id\` \\ é ✓  \n;`, command: ["sh", "-c", "echo ''\"\""] };
    const src = remoteProgram("import json\ndef main(r):\n    print(json.dumps(json.loads(r)))\n", request);
    assert.ok(/^[\x00-\x7f]*$/.test(src.trimEnd().split("\n").at(-1)!));
    assert.deepEqual(JSON.parse(execFileSync("python3", ["-I", "-"], { input: src }).toString()), request);
  });

  it("says why there was no answer in a few words of its own", () => {
    assert.equal(sshFailure("", null, true, 15), "no answer in 15 s");
    assert.equal(sshFailure("ssh: connect to host 192.0.2.1 port 22: Connection timed out", 255, false, 15), "no answer (timed out)");
    assert.equal(sshFailure("genie@x: Permission denied (publickey).", 255, false, 15), "refused our key");
    assert.equal(sshFailure("Host key verification failed.", 255, false, 15), "its host key isn't the one known here");
    assert.equal(sshFailure("whatever <b>it said</b>", 3, false, 15), "ssh failed (exit 3)");
  });
});

describe("parseProbe", () => {
  it("reads an answer and drops the entries that don't read", () => {
    const p = parseProbe(`noise before\n${probe({ jobs: [job(), { job: { id: "../etc" } }], found: [{ pid: "x" }] })}\n`)!;
    assert.equal(p.cores, 16);
    assert.equal(p.jobs.length, 1);
    assert.equal(p.found.length, 0);
    assert.equal(p.dropped, 2);
  });

  it("refuses what isn't an answer of this version", () => {
    assert.equal(parseProbe("not json"), null);
    assert.equal(parseProbe(probe({ v: 2 })), null);
    assert.equal(parseProbe(probe({ mem: "lots" })), null);
    assert.equal(parseProbe(JSON.stringify([1])), null);
  });

  it("cuts what's too long and ignores a bad agent rather than the job", () => {
    const p = parseProbe(probe({ jobs: [job({ what: "x".repeat(500), agent: { name: "R", session: "; rm", model: "<b>" } })] }))!;
    assert.equal(p.jobs[0].job.what!.length, 200);
    assert.equal(p.jobs[0].job.agent!.session, null);
    assert.equal(p.jobs[0].job.agent!.model, null);
  });
});

describe("cleanLine", () => {
  it("takes escapes and control characters out, a JSON log's message for its JSON, secrets masked", () => {
    assert.equal(cleanLine("\x1b[32mok\x1b[0m\x07 done"), "ok done");
    assert.equal(cleanLine('{"level":"info","time":"x","msg":"Armata\'s simulation: new build"}'), "Armata's simulation: new build");
    assert.equal(cleanLine('{"level":"warn","msg":"slow"}'), "warn: slow");
    assert.ok(!cleanLine("token gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789").includes("abcdefghij"));
    assert.ok(!cleanLine("DATABASE_URL=postgres://u:" + "secretpw@h/db").includes("secretpw"));
    assert.equal(cleanLine("x".repeat(400)).length, 300);
    assert.equal(cleanLine("<script>alert(1)</script>"), "<script>alert(1)</script>"); // (shown as text, never HTML)
  });

  it("gives a log's last lines that say something", () => {
    assert.deepEqual(lastLines("a\n\n b\r\nc\n", 2), [" b", "c"]);
  });
});

describe("progressOf", () => {
  const started = NOW - 3600;

  it("reads lite:final's maps: battles done of all, time left at its own pace", () => {
    const p = progressOf({ head: "243 battles across 3 maps, 3 armies and 3 opponents.\n", tail: "Map 3001 done (81/243 battles)\nMap 3002 done (162/243 battles)\n" }, [], started, NOW)!;
    assert.equal(p.text, "162 of 243 battles");
    assert.equal(p.etaSeconds, 1800); // (an hour for 162: half an hour for 81)
    assert.equal(p.stepSeconds, 1800);
  });

  it("says lite:final is starting before its first map is in", () => {
    const p = progressOf({ head: "243 battles across 3 maps, 3 armies and 3 opponents.\nPlaying on 16 workers\n", tail: "" }, [], started, NOW)!;
    assert.equal(p.done, 0);
    assert.equal(p.etaSeconds, null);
  });

  const header = (gens: string) => `runs/G.2-save.json: generation 140, hidden 16, population 64, learning all; opponent pool (sentinel); 16 game threads; ${gens} generations → /home/genie/armata/runs/g-s1.json\n`;
  const gen = (n: number, s: number) => `gen ${n}: won 67/100 (judged at ${n - 1}) [sentinel 12/20], best 80/100 at 120, mean reward 287.8; learning all: infantry 222.1; 64 battles bought 438 infantry (in 64); ${s} s`;

  it("reads lite:train's generations against the number asked, time left from their seconds", () => {
    const p = progressOf({ from: 9000, head: header("100"), tail: ["…ing all: infantry 222.1; 64 s", gen(141, 300), gen(142, 320), gen(143, 340)].join("\n") }, [], started, NOW)!;
    assert.equal(p.done, 3);
    assert.equal(p.total, 100);
    assert.equal(p.text, "generation 143 · 3 of 100 generations");
    assert.equal(p.etaSeconds, 320 * 97);
    assert.equal(p.score, "last test: won 67 of 100 · best 80 of 100 at generation 120");
  });

  it("gives no time left to a run that goes on until stopped", () => {
    for (const gens of ["100000", "until stopped"]) {
      const p = progressOf({ head: "", tail: `${header(gens)}${gen(141, 300)}` }, [], started, NOW)!;
      assert.equal(p.total, null);
      assert.equal(p.etaSeconds, null);
      assert.equal(p.text, "generation 141 (runs until stopped)");
    }
  });

  it("counts lite:duel's battle lines against its --maps, and a generic progress line", () => {
    const duel = progressOf({ head: "", tail: "301: West won 3–1, zones 2–1, units 9/12 vs 2/12, 80 s\n    West bought …\n302: West lost 1–3, zones 1–2, units 2/12 vs 9/12, 81 s\n" }, ["npx", "tsx", "scripts/lite-duel.ts", "--maps", "301,302,303,304"], started, NOW)!;
    assert.equal(duel.text, "2 of 4 battles");
    const g = progressOf({ head: "", tail: "warming up\nprogress 3/10 maps\n" }, [], started, NOW)!;
    assert.equal(g.text, "3 of 10 maps");
    assert.equal(g.etaSeconds, 8400);
  });

  it("says nothing when the log doesn't tell", () => {
    assert.equal(progressOf({ head: "loading\n", tail: "" }, ["npm", "run", "lite:duel", "--", "--maps", "301,302"], started, NOW), null);
    assert.equal(progressOf(null, [], started, NOW), null);
    assert.equal(progressOf({ head: "", tail: "Map 1 done (90/81 battles)\n" }, [], started, NOW), null);
  });
});

describe("outcomeOf", () => {
  it("finds how a job ended in its last lines", () => {
    assert.equal(outcomeOf(["gen 304: …", "paused at generation 304 (926.1 min)"]), "paused at generation 304");
    assert.equal(outcomeOf(["training stopped: no maps"]), "training stopped: no maps");
    assert.equal(outcomeOf(["West won 46 of 64; East 18 (900 s on 16 threads)"]), "won 46 of 64 battles");
    assert.equal(outcomeOf(["nothing"]), null);
  });
});

describe("jobs", () => {
  it("a running job: its purpose, progress, agent, ticket and share of the CPU", () => {
    const p = read({ jobs: [job()] });
    const j = recordedJob(p.jobs[0], p);
    assert.equal(j.state, "running");
    assert.equal(j.what, "Final check of g-s5");
    assert.equal(j.progress!.text, "162 of 243 battles");
    assert.equal(j.agent!.name, "Ramona");
    assert.equal(j.ticket, 958);
    assert.equal(j.cpu, 95);
    assert.equal(j.quietFor, null);
    assert.deepEqual(j.lines, ["Map 3001 done (81/243 battles)", "Map 3002 done (162/243 battles)"]);
  });

  it("a job gone quiet: its log silent past three of its steps (20 minutes at least)", () => {
    const p = read({ jobs: [job({}, { log: { size: 1, mtime: NOW - 3700, head: "", tail: "Map 3001 done (81/243 battles)\n" } })] });
    const j = recordedJob(p.jobs[0], p);
    assert.equal(quietAfterSeconds(j.progress), 3 * 3600);
    assert.equal(j.quietFor, null); // (an hour a map: an hour's silence is no news)
    const q = read({ jobs: [job({}, { log: { size: 1, mtime: NOW - 1500, head: "", tail: "progress 1/10\n" } })] });
    assert.equal(recordedJob(q.jobs[0], { ...q, now: NOW }).quietFor, null);
    const r = read({ jobs: [job({}, { log: { size: 1, mtime: NOW - 1500, head: "", tail: "loading\n" } })] });
    assert.equal(recordedJob(r.jobs[0], r).quietFor, 1500);
  });

  it("ended jobs: ok, failed, stopped by someone, lost", () => {
    const ended = (exit: unknown, extra: Record<string, unknown> = {}) => {
      const p = read({ jobs: [job({}, { state: "ended", exit, log: { size: 1, mtime: NOW }, last: ["gen 304: …", "paused at generation 304 (9 min)"], ...extra })] });
      return recordedJob(p.jobs[0], p);
    };
    const ok = ended({ code: 0, ended: NOW - 60 });
    assert.equal(ok.state, "ok");
    assert.equal(ok.outcome, "paused at generation 304");
    assert.equal(ok.endedAt, (NOW - 60) * 1000);
    assert.equal(ended({ code: 3, ended: NOW }, { last: ["boom"] }).outcome, "exit 3");
    assert.equal(ended({ code: 127, error: "No such file", ended: NOW }).state, "failed");
    const stopped = ended({ code: null, signal: 15, ended: NOW }, { stop: { by: "Chief of Staff", at: NOW, kill: false } });
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.outcome, "stopped by Chief of Staff · paused at generation 304");
    const p = read({ jobs: [job({}, { state: "lost", log: null })] });
    assert.equal(recordedJob(p.jobs[0], p).state, "lost");
  });

  it("work found running without the command: what it is from its command, agent unknown", () => {
    const p = read({
      found: [
        {
          pid: 77,
          user: "genie",
          argv: ["/usr/local/bin/node", "--require", "x/preflight.cjs", "scripts/lite-train.ts", "--from", "runs/G.2-save.json", "--out", "runs/g-s1.json"],
          cwd: "/home/genie/armata",
          started: NOW - 600,
          cpuTicks: 400,
          rss: GB,
          procs: 3,
          via: "detached",
          logPath: "/home/genie/armata/runs/g-s1.log",
          log: null,
        },
      ],
    });
    const j = foundJob(p.found[0], p);
    assert.equal(j.what, "Training run g-s1");
    assert.equal(j.agent, null);
    assert.equal(j.found, true);
    assert.equal(j.cpu, 50);
    assert.equal(j.progress, null);
  });

  it("says what a command is", () => {
    assert.equal(describeCommand(["npx", "tsx", "scripts/lite-duel.ts", "--west", "file:runs/G.2-save.json", "--east", "script:phalanx", "--army", "europe"]).what, "Test battles: G.2-save against the Phalanx, as europe");
    assert.equal(describeCommand(["npm", "run", "lite:final", "--", "--from", "runs/g-s5.json"]).what, "Final check of g-s5's finalists");
    assert.equal(describeCommand(["/usr/bin/python3", "bench.py", "--fast"]).what, "python3 bench.py --fast");
  });
});

describe("serverView", () => {
  const conf = { name: "t8", host: "10.0.0.8", note: "" };
  const at = { readAt: 1, lastSeen: 1, error: null, pending: false };

  it("free, working, unreachable, asking", () => {
    assert.equal(serverView(conf, { ...at, probe: read() }).state, "free");
    assert.equal(serverView(conf, { ...at, probe: read({ jobs: [job()] }) }).state, "working");
    assert.equal(serverView(conf, { ...at, probe: read({ found: [{ pid: 7, argv: ["node", "x.js"], started: NOW }] }) }).state, "working");
    assert.equal(serverView(conf, { ...at, probe: null, error: "no answer in 15 s" }).state, "unreachable");
    assert.equal(serverView(conf, { ...at, probe: null, readAt: null, lastSeen: null, pending: true }).state, "asking");
    const stale = serverView(conf, { ...at, probe: read({ jobs: [job()] }), error: "refused the connection" });
    assert.equal(stale.state, "unreachable");
    assert.equal(stale.late, true);
    assert.equal(stale.jobs.length, 1);
    assert.equal(serverView(conf, { ...at, probe: read(), pending: true }).late, true);
  });

  it("puts the recent jobs latest first, and marks a full disk", () => {
    const v = serverView(conf, {
      ...at,
      probe: read({
        disks: [{ path: "/", total: 154 * GB, free: 4 * GB }],
        jobs: [job({ id: "20261217-100000-aaaa" }, { state: "ended", exit: { code: 0, ended: NOW - 900 } }), job({ id: "20261217-110000-bbbb" }, { state: "ended", exit: { code: 1, ended: NOW - 60 } })],
      }),
    });
    assert.deepEqual(v.recent.map((j) => j.id), ["20261217-110000-bbbb", "20261217-100000-aaaa"]);
    assert.equal(v.disk!.full, true);
    assert.equal(diskFull(100 * GB, 50 * GB), false);
    assert.equal(diskFull(1000 * GB, 90 * GB), true);
  });

  it("sums up in one line", () => {
    assert.equal(summaryLine([{ state: "working" }, { state: "working" }, ...Array(6).fill({ state: "free" })]), "8 servers · 2 working · 6 free");
    assert.equal(summaryLine([{ state: "free" }, { state: "unreachable" }, { state: "asking" }]), "3 servers · 0 working · 1 free · 1 unreachable · 1 still answering");
  });
});

describe("currentTerminal", () => {
  const agent = { name: "Ramona", session: "$3", created: 100, kind: "claude" as const, model: null };
  it("follows the terminal through a rename, by tmux's session id and creation time", () => {
    assert.equal(currentTerminal(agent, [{ id: "$3", created: 100, name: "Chief of Staff" }]), "Chief of Staff");
  });
  it("is none once the terminal is closed, even if another took its name or its id", () => {
    assert.equal(currentTerminal(agent, [{ id: "$9", created: 300, name: "Ramona" }]), null);
    assert.equal(currentTerminal(agent, [{ id: "$3", created: 200, name: "Ramona" }]), null);
  });
  it("matches a job started outside a terminal (--as) by name", () => {
    assert.equal(currentTerminal({ ...agent, session: null, created: null }, [{ id: "$1", created: 1, name: "Ramona" }]), "Ramona");
  });
});

describe("words", () => {
  it("spans of time", () => {
    assert.equal(span(45), "45 s");
    assert.equal(span(720), "12 min");
    assert.equal(span(3 * 3600 + 300), "3 h 05 min");
    assert.equal(span(3 * 86400), "3 days");
  });
  it("model marks", () => {
    assert.deepEqual(modelMark("claude", "opus"), { family: "opus", label: "Opus" });
    assert.deepEqual(modelMark("claude", "claude-fable-5"), { family: "fable", label: "Fable" });
    assert.deepEqual(modelMark("codex", null), { family: "codex", label: "Codex" });
    assert.deepEqual(modelMark("claude", null), { family: "other", label: "Claude" });
    assert.equal(modelMark("shell", null), null);
  });
});

// The staff terminal's parse (agent-term-core.ts) on transcript lines made here: what each kind of line becomes, what
// is never shown (the brief, a message's words, thinking, a file read, an edit's text), the masking on every text
// (secret-shaped values are built in pieces at run time: none sits in this file), escapes and redrawn lines, the
// output's caps, the ring and the since-cursor.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commandText, ingestTermLine, newTermParse, OUT_BYTES, OUT_LINES, outputTail, sayText, TERM_STEPS, termSince, type TermParse } from "./agent-term-core";

const AT = "2026-12-20T20:00:00.000Z";
const env = { isSidechain: true, agentId: "a0000000000000001", cwd: "/opt/project/admin", sessionId: "s0000000-1111", timestamp: AT };
const say = (text: string, id = "m1") => JSON.stringify({ ...env, type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }] } });
const call = (id: string, name: string, input: Record<string, unknown>) =>
  JSON.stringify({ ...env, type: "assistant", message: { id: `m-${id}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, content: unknown, isError = false) => JSON.stringify({ ...env, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } });
const user = (content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ ...env, ...extra, type: "user", message: { role: "user", content } });

// (built at run time, never written whole in the repository)
const GH = ["gh", "p_"].join("") + "Zq7".repeat(12) + "Ab12";
const ANT = ["sk", "ant", "api03"].join("-") + "-" + "Qx9_".repeat(10);
const PGURL = ["postgres", "://app:"].join("") + "Hunter" + "22pw@db.internal:5432/app";
const KEYLINE = ["DATABASE", "_URL"].join("") + "=" + "postgres://u:" + "S3cretPw@h/d";
const SECRETS = [GH, ANT, "Hunter22pw", "S3cretPw", "Zq7Zq7Zq7Zq7", "Qx9_Qx9_Qx9_"];
const clean = (s: string | undefined) => !SECRETS.some((x) => (s ?? "").includes(x));

function parse(lines: string[], fromStart = true): TermParse {
  const p = newTermParse(fromStart);
  for (const l of lines) ingestTermLine(p, l);
  return p;
}

describe("the staff terminal's parse", () => {
  it("shows its commands with their output, its edits, its calls and its own words; never its brief", () => {
    const p = parse([
      user("Fix the relay's install script.\nThe owner said: keep the old flags."),
      say("Reading the install script first."),
      call("t1", "Read", { file_path: "/opt/project/admin/scripts/install.sh" }),
      result("t1", "#!/bin/bash\necho secret-looking-file-contents"),
      call("t2", "Bash", { command: "npm test -- relay", description: "Run the relay's tests" }),
      result("t2", "ok 1 - relay starts\nok 2 - relay stops\n# pass 2"),
      call("t3", "Edit", { file_path: "/opt/project/admin/scripts/install.sh", old_string: "a\nb", new_string: "a\nb\nc\nd" }),
      result("t3", "The file has been updated."),
      call("t4", "Agent", { description: "Review the install", prompt: "You review…" }),
      JSON.stringify({ ...env, type: "assistant", message: { id: "m9", model: "claude-opus-5-5", role: "assistant", content: [{ type: "thinking", thinking: "private reasoning here" }] } }),
    ]);
    const kinds = p.steps.map((s) => `${s.kind}:${s.text}`);
    assert.deepEqual(kinds, ["say:Reading the install script first.", "look:Read scripts/install.sh", "cmd:npm test -- relay", "edit:Edit scripts/install.sh", "agent:Agent: Review the install"]);
    const cmd = p.steps[2];
    assert.equal(cmd.desc, "Run the relay's tests");
    assert.equal(cmd.state, "ok");
    assert.equal(cmd.out, "ok 1 - relay starts\nok 2 - relay stops\n# pass 2");
    assert.equal(p.steps[1].out, undefined, "a file read: its name, never its text");
    assert.equal(p.steps[3].plus, 4);
    assert.equal(p.steps[3].minus, 2);
    assert.equal(p.steps[3].out, undefined, "an edit: never its text");
    assert.equal(p.steps[4].state, "run", "no answer yet: still running");
    const all = JSON.stringify(p.steps);
    assert.ok(!/owner said|old flags|Fix the relay/.test(all), "the brief is never shown");
    assert.ok(!/private reasoning/.test(all), "thinking is never shown");
    assert.ok(!/secret-looking-file-contents/.test(all));
  });

  it("marks a message sent to it, an interruption, its report and an API error, never a message's words", () => {
    const p = parse([
      user("The brief."),
      say("Working."),
      user("The owner says: also do the other thing with hunter2"),
      user([{ type: "text", text: "[Request interrupted by user]" }]),
      JSON.stringify({ ...env, type: "assistant", message: { id: "mh", model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: "h1", name: "SubagentHandback", input: { message: "## Done: the relay installs\nDetails follow." } }] } }),
      JSON.stringify({ ...env, type: "assistant", isApiErrorMessage: true, message: { id: "me", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "API Error: 529 overloaded" }] } }),
      user("meta note", { isMeta: true }),
    ]);
    assert.deepEqual(
      p.steps.map((s) => s.text),
      ["Working.", "A new message from the chief", "Interrupted", "Handed back its report: ## Done: the relay installs", "API error: API Error: 529 overloaded"],
    );
    assert.ok(!/hunter2|other thing/.test(JSON.stringify(p.steps)));
  });

  it("read from its tail: the first person's text is a message, not the brief", () => {
    const p = parse([user("A later message to it.")], false);
    assert.deepEqual(p.steps.map((s) => s.text), ["A new message from the chief"]);
  });

  it("a failed call shows its error's first lines; a failed command its output", () => {
    const p = parse([
      call("e1", "Edit", { file_path: "/x/a.ts", old_string: "zz", new_string: "y" }),
      result("e1", "<tool_use_error>String to replace not found in file.</tool_use_error>", true),
      call("b1", "Bash", { command: "npm run build" }),
      result("b1", "Exit code 1\nerror TS2322: Type 'string' is not assignable", true),
    ]);
    assert.equal(p.steps[0].state, "fail");
    assert.match(p.steps[0].out!, /String to replace not found/);
    assert.equal(p.steps[1].state, "fail");
    assert.equal(p.steps[1].out, "Exit code 1\nerror TS2322: Type 'string' is not assignable");
  });

  it("masks secrets in commands, descriptions, output, its words and its report, by the overlay's masking", () => {
    const p = parse([
      say(`Connecting with ${PGURL} now; the token is ${GH}`),
      call("s1", "Bash", { command: `curl -H "Authorization: Bearer ${GH}" https://api.example.com\nexport ${KEYLINE}`, description: `Use ${ANT}` }),
      result("s1", [{ type: "text", text: `HTTP/1.1 200\nx-token: ${GH}\n${KEYLINE}\nkey=${ANT}\n-----BEGIN ${"OPENSSH"} PRIVATE KEY-----\n${"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ".repeat(1)}\n-----END ${"OPENSSH"} PRIVATE KEY-----` }]),
      call("s2", "Grep", { pattern: GH, path: "/opt/project/admin/src" }),
      JSON.stringify({ ...env, type: "assistant", message: { id: "mh", model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: "h1", name: "SubagentHandback", input: { message: `Done; used ${ANT}` } }] } }),
    ]);
    for (const s of p.steps) for (const f of [s.text, s.desc, s.out]) assert.ok(clean(f), `leaked in ${s.kind}: ${f}`);
    assert.ok(!/b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ/.test(p.steps[1].out!), "a private key's body is masked");
    assert.match(p.steps[1].out!, /HTTP\/1\.1 200/, "the rest of the output stays");
  });

  it("strips terminal escapes and keeps a redrawn line's last drawing", () => {
    const esc = String.fromCharCode(27);
    const { text } = outputTail(`${esc}[32m✔ passed${esc}[0m 12\n 10%\r 50%\r100% done\n${esc}]0;title${String.fromCharCode(7)}plain\u0007bell`);
    assert.equal(text, "✔ passed 12\n100% done\nplainbell");
    assert.ok(!text.includes(esc));
  });

  it("keeps the last OUT_LINES lines, at most OUT_BYTES, saying how many were left out", () => {
    const many = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n");
    const a = outputTail(many);
    assert.equal(a.text.split("\n").length, OUT_LINES);
    assert.equal(a.text.split("\n").at(-1), "line 500");
    assert.equal(a.cut, 480);
    const wide = Array.from({ length: 30 }, (_, i) => `${i}:${"w".repeat(300)}`).join("\n");
    const b = outputTail(wide);
    assert.ok(Buffer.byteLength(b.text) <= OUT_BYTES, `${Buffer.byteLength(b.text)}`);
    assert.equal(b.cut + b.text.split("\n").length, 30);
    const one = outputTail("word ".repeat(12_000) + "END");
    assert.ok(Buffer.byteLength(one.text) <= OUT_BYTES && one.text.endsWith("END"), "a single long line keeps its end");
    assert.equal(outputTail("x".repeat(50_000)).text, "", "one unbroken word past the window is never shown in part");
    // a huge output: only its last 16 KB is cleaned, the count still right
    const huge = Array.from({ length: 20_000 }, (_, i) => `row ${i}`).join("\n");
    const c = outputTail(huge);
    assert.equal(c.text.split("\n").at(-1), "row 19999");
    assert.equal(c.cut + c.text.split("\n").length, 20_000);
    assert.equal(outputTail("\n\n  \n").text, "", "blank output: nothing");
  });

  it("a command or its words cut to a few lines", () => {
    assert.equal(commandText("a\nb\nc\nd\ne\nf"), "a\nb\nc\nd\n… 2 more lines");
    assert.equal(sayText("one\n\ntwo\nthree\nfour\nfive"), "one\ntwo\nthree\nfour …");
    assert.equal(sayText("<system-reminder>x</system-reminder>  "), "");
  });

  it("keeps the latest TERM_STEPS steps, and an answer to a call no longer kept is dropped", () => {
    const lines = [call("first", "Bash", { command: "sleep 100" })];
    for (let i = 0; i < TERM_STEPS + 5; i++) lines.push(say(`step ${i}`, `m${i}`));
    lines.push(result("first", "late output"));
    const p = parse(lines);
    assert.equal(p.steps.length, TERM_STEPS);
    assert.equal(p.steps[0].text, "step 5");
    assert.ok(!JSON.stringify(p.steps).includes("late output"));
    assert.equal(p.calls.size, 0);
  });

  it("the since-cursor: new and changed steps only, everything on another parse's cursor", () => {
    const p = parse([say("one"), call("c1", "Bash", { command: "npm test" })]);
    const d0 = termSince(p, null);
    assert.equal(d0.reset, true);
    assert.equal(d0.steps.length, 2);
    ingestTermLine(p, result("c1", "ok"));
    ingestTermLine(p, say("two", "m2"));
    const d1 = termSince(p, d0.cursor);
    assert.equal(d1.reset, false);
    assert.deepEqual(d1.steps.map((s) => [s.n, s.text, s.out ?? null]), [
      [2, "npm test", "ok"],
      [3, "two", null],
    ]);
    assert.deepEqual(termSince(p, d1.cursor).steps, [], "nothing new: nothing sent");
    const other = parse([say("x")]);
    assert.equal(termSince(p, termSince(other, null).cursor).reset, true, "another parse's cursor starts over");
    assert.equal(termSince(p, `${p.epoch}.${p.rev + 5}`).reset, true, "a cursor from its future starts over");
    assert.equal(termSince(p, "garbage").reset, true);
    assert.equal(d1.first, 1);
  });
});

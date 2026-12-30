// The "at work" blocks' parse of the chief's own transcript (at-work-parse.ts) on lines made here: what each kind of
// line becomes, what is never kept (a command's output, a failure's text, thinking, a file read, an edit's text, any
// prompt's words, a sub-agent's lines), the masking on every text (secret-shaped values built in pieces at run time:
// none sits in this file), the chat's deliveries found in prompts (not in a tool's result, nor a summary), where turns
// end, the ring; and the staff terminal's tail reader with this parse on a big transcript in a temporary folder.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { tailReader } from "../agent-term";

import { chatDelivery, ingestWorkLine, newWorkParse, WORK_STEPS, type WorkParse } from "./at-work-parse";

let clock = Date.parse("2026-12-30T10:00:00.000Z");
const at = () => new Date((clock += 1000)).toISOString();
const env = () => ({ isSidechain: false, cwd: "/opt/project", sessionId: "c0ffee00-1111", timestamp: at() });
const say = (text: string, id = `m${clock}`, stop: string | null = null) => JSON.stringify({ ...env(), type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }], stop_reason: stop } });
const call = (id: string, name: string, input: Record<string, unknown>) =>
  JSON.stringify({ ...env(), type: "assistant", message: { id: `m-${id}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" } });
const result = (id: string, content: unknown, isError = false) => JSON.stringify({ ...env(), type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } });
const user = (content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ ...env(), ...extra, type: "user", message: { role: "user", content } });
const LINE = (where: string, n = 1) =>
  `Act as Chief of Staff. Follow /opt/project/.claude/skills/chief-of-staff/SKILL.md and reply through the admin cos CLI. Chat: ${n} new ${n === 1 ? "message" : "messages"} from "Paul" on the Chief of Staff page (${where}). Read ${n === 1 ? "it" : "them"} with: npm --prefix /opt/project/admin run -s cos -- chat unread`;

// (built at run time, never written whole in the repository)
const GH = ["gh", "p_"].join("") + "Zq7".repeat(12) + "Ab12";
const ANT = ["sk", "ant", "api03"].join("-") + "-" + "Qx9_".repeat(10);
const PGURL = ["postgres", "://app:"].join("") + "Hunter" + "22pw@db.internal:5432/app";
const SECRETS = [GH, ANT, "Hunter22pw", "Zq7Zq7Zq7Zq7", "Qx9_Qx9_Qx9_"];

function parse(lines: string[], fromStart = true): WorkParse {
  const p = newWorkParse(fromStart);
  for (const l of lines) ingestWorkLine(p, l);
  return p;
}

describe("the at-work parse of the chief's transcript", () => {
  it("keeps its words' first line, each command's description, edits with counts, other calls; nothing they returned", () => {
    const p = parse([
      user(LINE("main chat")),
      JSON.stringify({ ...env(), type: "assistant", message: { id: "think", model: "claude-opus-5-5", role: "assistant", content: [{ type: "thinking", thinking: "private reasoning about Paul" }] } }),
      say("Reading Paul's question first.\nThen the plan: secret second line."),
      call("t1", "Bash", { command: "npm --prefix /opt/project/admin run -s cos -- chat unread", description: "Read the new message" }),
      result("t1", "M-12 Paul (ADMIN): please check the relay, the password is hunter2"),
      call("t2", "Read", { file_path: "/opt/project/admin/scripts/install.sh" }),
      result("t2", "#!/bin/bash\necho file-contents-never-shown"),
      call("t3", "Edit", { file_path: "/opt/project/admin/scripts/install.sh", old_string: "a\nb", new_string: "a\nb\nc\nd" }),
      result("t3", "The file has been updated."),
      call("t4", "Bash", { command: "git status --short\ngit diff | head" }),
      result("t4", " M admin/x.ts"),
      call("t5", "Agent", { description: "Review the relay", prompt: "Paul wrote: please check the relay" }),
      call("t6", "Agent", { prompt: "Paul wrote: another quote" }),
      call("t7", "mcp__genie-mail__mail_send", { to: "x@example.com", body: "mail body never shown" }),
      call("t8", "WebFetch", { url: "https://example.com/page" }),
    ]);
    assert.deepEqual(
      p.steps.map((s) => `${s.kind}:${s.text}`),
      [
        "say:Reading Paul's question first. …",
        "cmd:Read the new message",
        "look:Read admin/scripts/install.sh",
        "edit:Edit admin/scripts/install.sh",
        "cmd:$ git status --short",
        "agent:Agent: Review the relay",
        "agent:Agent started",
        "look:genie-mail › mail_send",
        "look:Fetch example.com/page",
      ],
    );
    assert.equal(p.steps[1].state, "ok");
    assert.equal(p.steps[1].act, "command");
    assert.equal(p.steps[2].act, "reading");
    assert.equal(p.steps[3].plus, 4);
    assert.equal(p.steps[3].minus, 2);
    assert.equal(p.steps[3].act, "editing");
    assert.equal(p.steps[4].code, true, "no description: its first line, as code");
    assert.equal(p.steps[5].act, "staff");
    assert.equal(p.steps[8].act, "web");
    assert.equal(p.steps[8].state, "run", "no answer yet");
    const all = JSON.stringify(p);
    for (const never of ["private reasoning", "hunter2", "file-contents-never-shown", "M admin/x.ts", "Paul wrote", "another quote", "mail body", "secret second line", "Act as Chief", "a\\nb\\nc"])
      assert.ok(!all.includes(never), `never kept: ${never}`);
  });

  it("a failed call is marked failed, its error never kept; an interruption and an API error are marks", () => {
    const p = parse([
      call("b1", "Bash", { command: "npm run build", description: "Build the admin" }),
      result("b1", "Exit code 1\nerror TS2322: the output of a failure", true),
      call("e1", "Edit", { file_path: "/x/a.ts", old_string: "zz", new_string: "y" }),
      result("e1", "<tool_use_error>String to replace not found</tool_use_error>", true),
      user([{ type: "text", text: "[Request interrupted by user]" }]),
      JSON.stringify({ ...env(), type: "assistant", isApiErrorMessage: true, message: { id: "err", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "API Error: 529 overloaded" }] } }),
    ]);
    assert.deepEqual(
      p.steps.map((s) => [s.text, s.state]),
      [
        ["Build the admin", "fail"],
        ["Edit /x/a.ts", "fail"],
        ["Interrupted", "fail"],
        ["API error: API Error: 529 overloaded", "fail"],
      ],
    );
    assert.ok(!/TS2322|not found/.test(JSON.stringify(p)), "never a failure's text");
  });

  it("masks every text before cutting it: descriptions, commands, its words, a call's line", () => {
    const p = parse([
      say(`I'll set the token ${GH} and retry.`),
      call("s1", "Bash", { command: `curl -H "Authorization: Bearer ${ANT}" https://api.example.com`, description: `Try the key ${ANT}` }),
      call("s2", "Bash", { command: `psql ${PGURL} -c "select 1"` }),
      call("s3", "Grep", { pattern: GH, path: "/opt/project" }),
      call("s4", "Bash", { command: `export DATABASE_URL=${PGURL}`, description: "Point at the database" }),
    ]);
    for (const s of p.steps) assert.ok(!SECRETS.some((x) => s.text.includes(x)), `masked: ${s.text}`);
    assert.equal(p.steps.length, 5);
    assert.match(p.steps[2].text, /^\$ psql /);
  });

  it("skips a sub-agent's lines, a compact summary and meta notes' words", () => {
    const p = parse([
      JSON.stringify({ ...env(), isSidechain: true, type: "assistant", message: { id: "side", role: "assistant", content: [{ type: "text", text: "a sub-agent's words" }] } }),
      user(`Summary of the earlier conversation: ${LINE("main chat")}`, { isCompactSummary: true }),
      user("<system-reminder>a note</system-reminder>", { isMeta: true }),
      say("Mine."),
    ]);
    assert.deepEqual(p.steps.map((s) => s.text), ["Mine."]);
    assert.deepEqual(p.prompts, [], "a summary quoting a delivery is none");
  });
});

describe("the chat's deliveries in its prompts", () => {
  it("reads where the messages are from the admin's line, nothing else of it", () => {
    assert.deepEqual(chatDelivery(LINE("main chat")), { main: true, threads: [], more: false });
    assert.deepEqual(chatDelivery(LINE("thread T-34")), { main: false, threads: [34], more: false });
    assert.deepEqual(chatDelivery(LINE("main chat, threads T-3, T-4", 3)), { main: true, threads: [3, 4], more: false });
    assert.deepEqual(chatDelivery(LINE("threads T-1, T-2, T-3, T-4, T-5 and 3 more", 9)), { main: false, threads: [1, 2, 3, 4, 5], more: true });
    assert.equal(chatDelivery("Decision D-129 answered by \"Paul\" (an admin of this server, on the Chief of Staff page). Read it with: … decide answers"), null);
    assert.equal(chatDelivery("Please look at the main chat"), null);
  });

  it("finds it in a prompt, a decision's line before it, and in one put into the turn (an attachment); never in a tool's result", () => {
    const p = parse([
      user(`Decision D-129 answered by "Paul" (an admin of this server, on the Chief of Staff page). Read it with: npm --prefix /opt/project/admin run -s cos -- decide answers ${LINE("thread T-7").replace("Act as Chief of Staff. Follow /opt/project/.claude/skills/chief-of-staff/SKILL.md and reply through the admin cos CLI. ", "")}`),
      call("q1", "Bash", { command: "tmux capture-pane -p", description: "Look at a pane" }),
      result("q1", LINE("main chat")),
      JSON.stringify({ ...env(), type: "attachment", attachment: { type: "queued_command", prompt: LINE("main chat") } }),
      user([{ type: "text", text: LINE("thread T-9") }]),
    ]);
    assert.deepEqual(
      p.prompts.map((x) => [x.main, x.threads, x.after]),
      [
        [false, [7], 0],
        [true, [], 1],
        [false, [9], 1],
      ],
    );
  });
});

describe("where its turns end", () => {
  it("its last words with a stop reason; a new prompt after its last words; an interruption; Claude Code's own mark", () => {
    const p = parse([
      user(LINE("main chat")),
      call("a", "Bash", { command: "ls", description: "List" }),
      result("a", "x"),
      say("Done.", "w1", "end_turn"),
      user("Something typed in the terminal"),
      say("Sure, here it is."),
      user("Another prompt"),
      call("b", "Bash", { command: "sleep 9", description: "Wait" }),
      user([{ type: "text", text: "[Request interrupted by user]" }]),
      user("Go on"),
      say("Going on."),
      JSON.stringify({ ...env(), type: "system", subtype: "turn_duration", durationMs: 1200 }),
    ]);
    assert.deepEqual(p.ends.map((e) => e.after), [2, 3, 5, 6]);
  });

  it("a prompt put into the turn after a call's answer ends nothing", () => {
    const p = parse([user(LINE("main chat")), call("a", "Bash", { command: "npm test", description: "Test" }), result("a", "ok"), user(LINE("thread T-2")), call("b", "Bash", { command: "ls", description: "List" })]);
    assert.deepEqual(p.ends, []);
    assert.equal(p.prompts.length, 2);
    assert.equal(p.tail?.tool, true);
  });

  it("keeps the latest WORK_STEPS steps, numbered from the parse's start", () => {
    const lines: string[] = [];
    for (let i = 0; i < WORK_STEPS + 10; i++) lines.push(say(`step ${i}`, `s${i}`));
    const p = parse(lines);
    assert.equal(p.steps.length, WORK_STEPS);
    assert.equal(p.steps[0].n, 11);
    assert.equal(p.seq, WORK_STEPS + 10);
  });
});

describe("the tail reader with this parse", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "at-work-parse-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("reads a 12 MB transcript from its last 8 MB, then only what is appended", async () => {
    const file = path.join(dir, "c0ffee00-1111.jsonl");
    let body = `${say("at the head")}\n`;
    const filler = result("big", "x ".repeat(40_000));
    while (body.length < 12 * 1024 * 1024) body += `${filler}\n`;
    body += `${user(LINE("main chat"))}\n${call("n1", "Bash", { command: "npm test", description: "Run the tests" })}\n`;
    writeFileSync(file, body);
    const r = tailReader(async () => file, { fresh: newWorkParse, line: ingestWorkLine }, { tail: 8 * 1024 * 1024 });
    const t0 = performance.now();
    const a = await r.get("c0ffee00-1111", "main");
    const cold = performance.now() - t0;
    assert.ok(a);
    assert.equal(a.partial, true);
    assert.equal(a.parse.partial, true);
    assert.deepEqual(a.parse.steps.map((s) => s.text), ["Run the tests"]);
    assert.equal(a.parse.prompts.length, 1);
    appendFileSync(file, `${result("n1", "ok")}\n${say("All green.")}\n`);
    const t1 = performance.now();
    const b = await r.get("c0ffee00-1111", "main");
    const warm = performance.now() - t1;
    assert.equal(b?.parse, a.parse, "the same parse, grown");
    assert.deepEqual(b!.parse.steps.map((s) => [s.text, s.state]), [["Run the tests", "ok"], ["All green.", undefined]]);
    console.log(`  (cold read of the last 8 MB: ${cold.toFixed(0)} ms; an appended step: ${warm.toFixed(1)} ms)`);
  });
});

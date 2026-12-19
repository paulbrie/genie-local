import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RateLimiter } from "../portal/core";
import type { AuditRow } from "../mcp/store";
import { ChatMemory, chatReads, OWNER, PROJECTS } from "../mcp/testing";
import { DEFAULT_CLOSED_PROJECTS } from "../mcp/threads-core";
import { toolRunner } from "../mcp/tools";
import { VoiceFocusStore } from "../mcp/voice-focus";
import { voiceApi, type VoiceApiStore } from "./api";
import { callLive, VOICE_LIMITS, VoiceConfirms, type CallEnding, type CallRow, type ProviderName, type VoiceEnv, type VoiceSettings } from "./core";
import { fakeElevenLabs } from "./elevenlabs-fake";
import { pickProvider, type ElevenLabsDeps } from "./provider";
import { VoiceNotReady } from "./store";

// The voice call's routes on a store in memory, with the Claude connector's real tool functions on a chat in memory
// (../mcp/testing.ts): who may call, the switches, one call at a time, the caps, and a write's two steps in code.

const BASE = "https://box.example.com/admin/api/voice";
const START = Date.parse("2026-12-19T10:00:00Z");

class CallsMemory implements VoiceApiStore {
  row: VoiceSettings = { enabled: true, closedProjects: [...DEFAULT_CLOSED_PROJECTS], dailyCapMinutes: 30, monthlyCapMinutes: 700, keySet: false, keyHint: null, agentId: null };
  notReady = false;
  calls: CallRow[] = [];
  constructor(
    private readonly clock: () => number,
    private readonly chat: ChatMemory,
  ) {}
  async settings() {
    if (this.notReady) throw new VoiceNotReady();
    return { ...this.row, closedProjects: [...this.row.closedProjects] };
  }
  async activeCall(owner: string) {
    const c = this.calls.find((x) => x.ownerEmail === owner && callLive(x, new Date(this.clock())));
    return c ? { ...c } : null;
  }
  async getCall(id: number) {
    const c = this.calls.find((x) => x.id === id);
    return c ? { ...c } : null;
  }
  async start(c: { owner: string; provider: ProviderName; expiresAt: Date }) {
    const now = this.clock();
    for (const x of this.calls) if (!x.endedAt && x.expiresAt.getTime() <= now) Object.assign(x, { endedAt: x.expiresAt, endedHow: "expired", seconds: Math.round((x.expiresAt.getTime() - x.startedAt.getTime()) / 1000) });
    const live = this.calls.find((x) => x.ownerEmail === c.owner && !x.endedAt);
    if (live) return { ok: false as const, active: { ...live } };
    const row: CallRow = { id: this.calls.length + 1, ownerEmail: c.owner, provider: c.provider, startedAt: new Date(now), expiresAt: c.expiresAt, endedAt: null, endedHow: null, seconds: null, toolCalls: 0, writes: 0 };
    this.calls.push(row);
    return { ok: true as const, call: { ...row } };
  }
  async end(id: number, how: CallEnding) {
    const c = this.calls.find((x) => x.id === id);
    if (!c) return null;
    if (!c.endedAt) {
      const at = Math.min(this.clock(), c.expiresAt.getTime());
      Object.assign(c, { endedAt: new Date(at), endedHow: how, seconds: Math.round((at - c.startedAt.getTime()) / 1000) });
    }
    return { ...c };
  }
  async usage(owner: string) {
    const now = this.clock();
    let day = 0;
    let month = 0;
    for (const c of this.calls.filter((x) => x.ownerEmail === owner)) {
      const s = c.seconds ?? Math.round((Math.min(now, c.expiresAt.getTime()) - c.startedAt.getTime()) / 1000);
      if (c.startedAt.getTime() > now - VOICE_LIMITS.monthMs) month += s;
      if (c.startedAt.getTime() > now - VOICE_LIMITS.dayMs) day += s;
    }
    return { daySeconds: day, monthSeconds: month };
  }
  async bump(id: number, d: { toolCalls?: number; writes?: number }) {
    const c = this.calls.find((x) => x.id === id)!;
    c.toolCalls += d.toolCalls ?? 0;
    c.writes += d.writes ?? 0;
  }
  async writesSince(subject: string, ms: number) {
    return this.chat.messages.filter((m) => m.via === "voice_call" && m.bySubject === subject && m.createdAt.getTime() > this.clock() - ms).length;
  }
}

function setup(over: { env?: VoiceEnv; viewer?: { subject: string } | null; owner?: string | null; el?: ElevenLabsDeps } = {}) {
  let now = START;
  const clock = () => now;
  const chat = new ChatMemory(clock);
  const PAYROLL = { slug: "evoplayground", name: "OMV payroll" };
  chat.projectList = [...chat.projectList, PAYROLL];
  const store = new CallsMemory(clock, chat);
  const focus = new VoiceFocusStore(clock);
  const audits: AuditRow[] = [];
  const logs: string[] = [];
  const users = new Map([
    [OWNER, { enabled: true, admin: true }],
    ["ana@example.com", { enabled: true, admin: true }],
  ]);
  let viewer = over.viewer === undefined ? { subject: `user:${OWNER}` } : over.viewer;
  const env = over.env ?? { VOICE_CALL: "on", VOICE_STAND_IN: "1", NODE_ENV: "development" };
  const api = voiceApi({
    env,
    store,
    owner: async () => (over.owner === undefined ? OWNER : over.owner),
    access: async (email) => users.get(email) ?? null,
    who: async () => viewer,
    provider: (settings) => pickProvider(env, settings, (l) => logs.push(l), over.el),
    runner: (caller) =>
      toolRunner(
        {
          reads: chatReads(chat, async () => [...PROJECTS, PAYROLL]),
          chat,
          voice: { show: (email, thread) => focus.show(email, thread) },
          closed: async () => (await store.settings()).closedProjects,
          audit: async (row) => void audits.push(row),
          chiefPage: "/admin/chief",
          now: clock,
          log: (l) => logs.push(l),
        },
        caller,
      ),
    confirms: new VoiceConfirms(clock),
    limiter: new RateLimiter(),
    now: () => new Date(now),
    log: (l) => logs.push(l),
  });
  const req = (path: string, method = "POST", body?: unknown) =>
    new Request(`${BASE}${path}`, { method, headers: { "content-type": "application/json", "x-real-ip": "203.0.113.7" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return {
    api,
    store,
    chat,
    focus,
    audits,
    logs,
    users,
    advance: (ms: number) => (now += ms),
    setViewer: (v: { subject: string } | null) => (viewer = v),
    req,
    /** a call started (201), its id */
    async call() {
      const r = await api.start(req("/call"));
      assert.equal(r.status, 201, await r.clone().text());
      return ((await r.json()) as { call: { id: number } }).call.id;
    },
    /** one tool through the route: its status and answer */
    async tool(body: Record<string, unknown>) {
      const r = await api.tool(req("/tool", "POST", body));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the details are the tools' own, checked field by field
      return { status: r.status, out: (await r.json()) as { spoken: string; details?: Record<string, any>; isError: boolean; outcome: string; confirm?: { id: string; expiresAt: string } } };
    },
  };
}

type Setup = ReturnType<typeof setup>;

/** A thread of the portal waiting for the owner. */
function waiting(s: Setup) {
  const t = s.chat.addThread({ title: "Passerelle vocale : brancher le connecteur", state: "needs_you" });
  s.chat.say(t.id, "chief", "Le build est vert. Je déploie ce soir, d'accord ?");
  return t;
}

describe("who may call, and when", () => {
  it("off: 404 with VOICE_CALL unset, or the owner's switch off; 503 not ready before migration 0053", async () => {
    const off = setup({ env: { VOICE_STAND_IN: "1" } });
    for (const r of [await off.api.status(off.req("/call", "GET")), await off.api.start(off.req("/call")), await off.api.tool(off.req("/tool", "POST", {})), await off.api.end(off.req("/call/1/end"), "1")]) assert.equal(r.status, 404);
    const s = setup();
    s.store.row.enabled = false;
    assert.equal((await s.api.status(s.req("/call", "GET"))).status, 404);
    s.store.row.enabled = true;
    s.store.notReady = true;
    const r = await s.api.status(s.req("/call", "GET"));
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { code: string }).code, "not_ready");
  });

  it("only the Claude connector's owner, signed in with Genie, an enabled admin now; never the shared login", async () => {
    const s = setup();
    assert.equal((await s.api.status(s.req("/call", "GET"))).status, 200);
    for (const [v, status, words] of [
      [null, 401, /Sign in/],
      [{ subject: "admin" }, 403, /shared password login/],
      [{ subject: "user:ana@example.com" }, 403, /owner only/],
    ] as const) {
      s.setViewer(v);
      const r = await s.api.start(s.req("/call"));
      assert.equal(r.status, status);
      assert.match(((await r.json()) as { error: string }).error, words);
    }
    s.setViewer({ subject: `user:${OWNER.toUpperCase()}` });
    assert.equal((await s.api.status(s.req("/call", "GET"))).status, 200, "the email's case aside");
    s.users.set(OWNER, { enabled: true, admin: false });
    assert.equal((await s.api.start(s.req("/call"))).status, 403);
    assert.equal(s.store.calls.length, 0);
    const none = setup({ owner: null });
    assert.match(((await (await none.api.status(none.req("/call", "GET"))).json()) as { error: string }).error, /no owner is set/);
  });

  it("the stand-in only where allowed: in production, or without VOICE_STAND_IN, the call isn't configured (nothing started)", async () => {
    const s = setup();
    const st = (await (await s.api.status(s.req("/call", "GET"))).json()) as { provider: { name: string; configured: boolean }; usage: { dailyCapMinutes: number } };
    assert.deepEqual(st.provider, { name: "stand-in", configured: true, why: null });
    assert.equal(st.usage.dailyCapMinutes, 30);
    for (const env of [
      { VOICE_CALL: "on", VOICE_STAND_IN: "1", NODE_ENV: "production" },
      { VOICE_CALL: "on", NODE_ENV: "development" },
    ]) {
      const p = setup({ env });
      const r = await p.api.start(p.req("/call"));
      assert.equal(r.status, 503);
      const b = (await r.json()) as { code: string; error: string };
      assert.equal(b.code, "not_configured");
      assert.match(b.error, /ElevenLabs/);
      assert.equal(p.store.calls.length, 0);
      if (env.NODE_ENV === "production") assert.ok(p.logs.some((l) => /ignored in production/.test(l)));
    }
  });
});

describe("a call", () => {
  it("one at a time (409 naming the one going on, which may be ended from here); ended once; the stand-in's session", async () => {
    const s = setup();
    const r = await s.api.start(s.req("/call"));
    const b = (await r.json()) as { call: { id: number; provider: string; expiresAt: string }; session: { kind: string } };
    assert.deepEqual([r.status, b.call.provider, b.session.kind], [201, "stand-in", "stand-in"]);
    assert.equal(Date.parse(b.call.expiresAt) - START, 15 * 60_000);
    const again = await s.api.start(s.req("/call"));
    assert.equal(again.status, 409);
    const busy = (await again.json()) as { code: string; active: { id: number } };
    assert.deepEqual([busy.code, busy.active.id], ["busy", b.call.id]);
    s.advance(90_000);
    const end = await s.api.end(s.req(`/call/${b.call.id}/end`, "POST", { how: "other_tab" }), String(b.call.id));
    const e = (await end.json()) as { call: { seconds: number; endedHow: string } };
    assert.deepEqual([end.status, e.call.seconds, e.call.endedHow], [200, 90, "other_tab"]);
    s.advance(10_000);
    const twice = (await (await s.api.end(s.req(`/call/${b.call.id}/end`), String(b.call.id))).json()) as { call: { seconds: number; endedHow: string } };
    assert.deepEqual([twice.call.seconds, twice.call.endedHow], [90, "other_tab"], "answered as it is");
    assert.equal((await s.api.start(s.req("/call"))).status, 201);
    // another person's call, or one that isn't: 404
    assert.equal((await s.api.end(s.req("/call/99/end"), "99")).status, 404);
  });

  it("the caps: 30 minutes in 24 hours (then 429), a call cut to what is left; a stale call ended as expired", async () => {
    const s = setup();
    const id = await s.call();
    s.advance(16 * 60_000);
    // never ended by its page: the next start ends it at its end
    const second = await s.call();
    assert.equal(s.store.calls[id - 1].endedHow, "expired");
    assert.equal(s.store.calls[id - 1].seconds, 15 * 60);
    assert.equal(s.store.calls[second - 1].expiresAt.getTime() - (START + 16 * 60_000), 15 * 60_000);
    s.advance(14 * 60_000);
    await s.api.end(s.req(`/call/${second}/end`), String(second));
    // 29 minutes used: the next call gets 1 minute
    const third = await s.call();
    assert.equal(s.store.calls[third - 1].expiresAt.getTime() - (START + 30 * 60_000), 60_000);
    s.advance(60_000);
    const over = await s.api.start(s.req("/call"));
    assert.equal(over.status, 429);
    assert.match(((await over.json()) as { error: string }).error, /day's voice time is used up \(30 minutes/);
    // the next day, room again
    s.advance(24 * 3600_000);
    assert.equal((await s.api.start(s.req("/call"))).status, 201);
  });
});

describe("a call's tools: the Claude connector's own", () => {
  it("reads: the same answers, audited as the connector's with the call instead of a token; counted on the call", async () => {
    const s = setup();
    const id = await s.call();
    const t = waiting(s);
    const f = await s.tool({ callId: id, tool: "get_factory_status", args: {}, toolCallId: "tc-1" });
    assert.equal(f.status, 200);
    assert.match(f.out.spoken, /^Le Chief of Staff tourne/);
    assert.equal(f.out.details!.link, "/admin/chief");
    const r = await s.tool({ callId: id, tool: "read_thread", args: { thread: `T-${t.id}` } });
    assert.match(r.out.spoken, new RegExp(`^Le fil T-${t.id}`));
    assert.equal(s.focus.focusOf(OWNER)?.thread, t.id, "the owner's page follows");
    assert.deepEqual(
      s.audits.map((a) => [a.method, a.tool, a.tokenId, a.clientId, a.callId, a.outcome]),
      [
        ["voice/tool", "get_factory_status", null, null, id, "ok"],
        ["voice/tool", "read_thread", null, null, id, "ok"],
      ],
    );
    assert.equal(s.store.calls[0].toolCalls, 2);
  });

  it("a write: read back first, nothing posted; the same tool, arguments and confirmation post it once, marked as a voice call", async () => {
    const s = setup();
    const id = await s.call();
    const t = waiting(s);
    const n = s.chat.messages.length;
    const args = { thread: `T-${t.id}`, text: "Oui, vas-y, on livre vendredi." };
    const held = await s.tool({ callId: id, tool: "reply_thread", args, toolCallId: "tc-7" });
    assert.equal(held.out.outcome, "needs_confirm");
    assert.equal(held.out.isError, false);
    assert.equal(held.out.spoken, `Je poste dans le fil T-${t.id} : « Oui, vas-y, on livre vendredi ». Je confirme ?`);
    assert.deepEqual(held.out.details!.pending, { tool: "reply_thread", thread: `T-${t.id}`, threadTitle: t.title, text: args.text });
    assert.match(held.out.confirm!.id, /^vcc_[A-Za-z0-9_-]{22}$/);
    assert.equal(Date.parse(held.out.confirm!.expiresAt) - START, 2 * 60_000);
    assert.equal(s.chat.messages.length, n, "nothing posted");
    assert.equal(s.chat.kicks, 0);
    // the yes, with the keys in another order: posted
    s.advance(20_000);
    const posted = await s.tool({ callId: id, tool: "reply_thread", args: { text: args.text, thread: args.thread }, confirm: held.out.confirm!.id, toolCallId: "tc-8" });
    assert.deepEqual([posted.out.outcome, posted.out.isError], ["ok", false]);
    const m = s.chat.messages.at(-1)!;
    assert.deepEqual([m.threadId, m.body, m.bySubject, m.byName, m.byAdmin, m.via], [t.id, args.text, `user:${OWNER}`, "Paul", true, "voice_call"]);
    assert.equal(posted.out.details!.via, "voice_call");
    assert.equal(s.chat.kicks, 1);
    assert.equal(s.store.calls[0].writes, 1);
    assert.equal(s.focus.focusOf(OWNER)?.thread, t.id);
    // the same yes again (a retry): the same message, nothing posted twice, not counted
    const again = await s.tool({ callId: id, tool: "reply_thread", args, confirm: held.out.confirm!.id });
    assert.equal(again.out.details!.repeated, true);
    assert.equal(again.out.details!.message, posted.out.details!.message);
    assert.equal(s.chat.messages.length, n + 1);
    assert.equal(s.store.calls[0].writes, 1);
    // the audit: a hash and a length, never the words
    assert.ok(!JSON.stringify(s.audits).includes("vendredi"));
    assert.deepEqual(
      s.audits.map((a) => a.outcome),
      ["needs_confirm", "ok", "ok"],
    );
  });

  it("no yes, nothing: a no drops it; other arguments, another tool, another call or past 2 minutes, refused in words", async () => {
    const s = setup();
    const id = await s.call();
    const t = waiting(s);
    const n = s.chat.messages.length;
    const args = { thread: t.id, text: "Oui." };
    const hold = async () => (await s.tool({ callId: id, tool: "reply_thread", args })).out.confirm!.id;
    // a no
    const c1 = await hold();
    const no = await s.tool({ callId: id, cancel: c1 });
    assert.deepEqual([no.out.spoken, no.out.outcome], ["D'accord, je n'ai rien posté.", "cancelled"]);
    assert.equal((await s.tool({ callId: id, tool: "reply_thread", args, confirm: c1 })).out.isError, true, "dropped: gone");
    // other words than those read back
    const c2 = await hold();
    const other = await s.tool({ callId: id, tool: "reply_thread", args: { ...args, text: "Non." }, confirm: c2 });
    assert.deepEqual([other.out.isError, other.out.details!.confirm], [true, "mismatch"]);
    assert.match(other.out.spoken, /pas ce que je t'ai relu|rien posté/);
    // too late
    const c3 = await hold();
    s.advance(2 * 60_000 + 1);
    const late = await s.tool({ callId: id, tool: "reply_thread", args, confirm: c3 });
    assert.deepEqual([late.out.isError, late.out.details!.confirm], [true, "expired"]);
    // a made-up one
    assert.equal((await s.tool({ callId: id, tool: "reply_thread", args, confirm: "vcc_AAAAAAAAAAAAAAAAAAAAAA" })).out.details!.confirm, "unknown");
    // another call's
    const c4 = await hold();
    await s.api.end(s.req(`/call/${id}/end`), String(id));
    const id2 = await s.call();
    assert.equal((await s.tool({ callId: id2, tool: "reply_thread", args, confirm: c4 })).out.details!.confirm, "unknown");
    assert.equal(s.chat.messages.length, n, "nothing posted at all");
    assert.equal(s.chat.kicks, 0);
  });

  it("create_task the same way: the project read back, then opened with the call's family and no token", async () => {
    const s = setup();
    const id = await s.call();
    const args = { project: "portail", description: "Ajoute un export CSV des factures." };
    const held = await s.tool({ callId: id, tool: "create_task", args, toolCallId: "tc-1" });
    assert.equal(held.out.spoken, "J'ouvre une tâche pour Portail : « Ajoute un export CSV des factures ». Je confirme ?");
    assert.equal(s.chat.threads.size, 0);
    const ok = await s.tool({ callId: id, tool: "create_task", args, confirm: held.out.confirm!.id });
    assert.equal(ok.out.outcome, "ok");
    assert.deepEqual(
      s.chat.tasks.map((x) => [x.project, x.tokenId, x.family]),
      [["portal", null, `vc-${id}`]],
    );
    assert.equal(s.chat.messages.at(-1)!.via, "voice_call");
    const cancel = await s.tool({ callId: id, cancel: (await s.tool({ callId: id, tool: "create_task", args: { ...args, description: "Autre chose à faire." } })).out.confirm!.id });
    assert.equal(cancel.out.spoken, "D'accord, je n'ai rien ouvert.");
    assert.equal(s.chat.threads.size, 1);
  });

  it("a call's bounds: 1,000 characters; 10 writes in 10 minutes, the 11th refused before its read-back", async () => {
    const s = setup();
    const id = await s.call();
    const t = waiting(s);
    const long = await s.tool({ callId: id, tool: "reply_thread", args: { thread: t.id, text: "a".repeat(1001) } });
    assert.deepEqual([long.out.isError, long.out.spoken], [true, "Ce message dépasse 1 000 caractères, le maximum à la voix : je n'ai rien posté. Raccourcis-le."]);
    for (let i = 1; i <= 10; i++) {
      const args = { thread: t.id, text: `Message ${i}.` };
      const h = await s.tool({ callId: id, tool: "reply_thread", args });
      assert.equal(h.out.outcome, "needs_confirm", `write ${i}`);
      assert.equal((await s.tool({ callId: id, tool: "reply_thread", args, confirm: h.out.confirm!.id })).out.outcome, "ok");
    }
    const eleventh = await s.tool({ callId: id, tool: "reply_thread", args: { thread: t.id, text: "Message 11." } });
    assert.deepEqual([eleventh.out.isError, eleventh.out.outcome, eleventh.out.confirm], [true, "limited", undefined]);
    assert.match(eleventh.out.spoken, /^Dix envois en dix minutes/);
    assert.equal(s.chat.messages.filter((m) => m.via === "voice_call").length, 10);
    // ten minutes on, room again
    s.advance(10 * 60_000 + 1);
    await s.api.end(s.req(`/call/${id}/end`), String(id));
    const id2 = await s.call();
    assert.equal((await s.tool({ callId: id2, tool: "reply_thread", args: { thread: t.id, text: "Message 11." } })).out.outcome, "needs_confirm");
  });

  it("60 tool calls a minute per call, then 429 in words", async () => {
    const s = setup();
    const id = await s.call();
    for (let i = 0; i < 60; i++) assert.equal((await s.tool({ callId: id, tool: "list_projects", args: {} })).status, 200);
    const r = await s.tool({ callId: id, tool: "list_projects", args: {} });
    assert.equal(r.status, 429);
    assert.equal(r.out.outcome, "limited");
  });

  it("a closed project through a call: by number on read, refused on writes before any read-back", async () => {
    const s = setup();
    const id = await s.call();
    const pay = s.chat.addThread({ title: "Bulletins de paie OMV", project: "evoplayground", state: "needs_you" });
    const r = await s.tool({ callId: id, tool: "read_thread", args: { thread: pay.id } });
    assert.equal(r.out.outcome, "closed_project");
    assert.ok(!/OMV|paie/.test(JSON.stringify(r.out)));
    const w = await s.tool({ callId: id, tool: "reply_thread", args: { thread: pay.id, text: "Oui." } });
    assert.deepEqual([w.out.isError, w.out.confirm], [true, undefined]);
    const c = await s.tool({ callId: id, tool: "create_task", args: { project: "OMV payroll", description: "Recalcule les salaires." } });
    assert.deepEqual([c.out.isError, c.out.spoken], [true, "Ce projet est fermé à la voix : je n'ai rien ouvert. Ouvre la tâche sur la page Chief of Staff."]);
    const p = await s.tool({ callId: id, tool: "list_projects", args: {} });
    assert.ok(!/OMV|evoplayground/.test(JSON.stringify(p.out)));
    // the settings' list: opened to voice, it reads as any other
    s.store.row.closedProjects = [];
    assert.match((await s.tool({ callId: id, tool: "read_thread", args: { thread: pay.id } })).out.spoken, /Bulletins de paie/);
  });

  it("no call going on, another person's, a tool that isn't, arguments that don't fit: nothing run", async () => {
    const s = setup();
    const none = await s.tool({ callId: 1, tool: "list_projects", args: {} });
    assert.deepEqual([none.status, none.out.outcome], [409, "call_ended"]);
    const id = await s.call();
    s.advance(15 * 60_000);
    assert.equal((await s.tool({ callId: id, tool: "list_projects", args: {} })).status, 409, "past its end");
    const id2 = await s.call();
    assert.equal((await s.tool({ callId: String(id2), tool: "list_projects", args: {} })).status, 200, "an id as a string");
    assert.equal((await s.tool({ callId: id2, tool: "drop_tables", args: {} })).status, 400);
    const bad = await s.tool({ callId: id2, tool: "read_thread", args: { thread: "T-1", extra: 1 } });
    assert.deepEqual([bad.out.isError, bad.out.spoken], [true, "Je n'ai pas compris la demande : redis-la autrement."]);
    assert.equal((await s.api.tool(new Request(`${BASE}/tool`, { method: "POST", body: "{not json" }))).status, 400);
    s.setViewer({ subject: "user:ana@example.com" });
    assert.equal((await s.tool({ callId: id2, tool: "list_projects", args: {} })).status, 403);
  });
});

describe("ElevenLabs: a call's token, minted for it", () => {
  const KEY = "sk_test_0123456789abcdef0123456789abcdef";
  /** A setup over the fake API with a key and an agent kept (as `voice -- key set` and `agent apply` leave them). */
  async function withFake(transport: "webrtc" | "websocket" = "webrtc") {
    const fake = await fakeElevenLabs({ key: KEY });
    const agent = `agent_kept`;
    fake.agents.set(agent, { agent_id: agent });
    let key: string | null = KEY;
    const el: ElevenLabsDeps = { key: async () => key, base: fake.base, transport };
    const s = setup({ env: { VOICE_CALL: "on", NODE_ENV: "production" }, el });
    el.log = (l) => s.logs.push(l);
    Object.assign(s.store.row, { keySet: true, keyHint: "set 2026-12-19 10:00Z by genie", agentId: agent });
    return { s, fake, agent, setKey: (k: string | null) => (key = k) };
  }

  it("the page gets the token alone; the key goes in xi-api-key to the token endpoint, for the kept agent, nowhere else", async () => {
    const { s, fake, agent } = await withFake();
    try {
      const st = (await (await s.api.status(s.req("/call", "GET"))).json()) as { provider: { name: string; configured: boolean } };
      assert.deepEqual(st.provider, { name: "elevenlabs", configured: true, why: null });
      assert.equal(fake.requests.length, 0, "the status asks ElevenLabs nothing");
      const r = await s.api.start(s.req("/call"));
      const text = await r.clone().text();
      assert.equal(r.status, 201, text);
      const b = (await r.json()) as { call: { provider: string }; session: Record<string, unknown> };
      assert.equal(b.call.provider, "elevenlabs");
      assert.deepEqual(b.session, { kind: "elevenlabs", transport: "webrtc", conversationToken: "fake-token-1" });
      assert.ok(!text.includes(KEY) && !text.includes(agent), "no key, no agent id in the answer");
      assert.equal(fake.requests.length, 1);
      assert.deepEqual([fake.requests[0].method, fake.requests[0].path, fake.requests[0].key], ["GET", `/v1/convai/conversation/token?agent_id=${agent}`, KEY]);
      assert.ok(s.logs.some((l) => /call 1 is ElevenLabs conversation conv_fake1/.test(l)));
      assert.ok(!s.logs.some((l) => l.includes(KEY)));
    } finally {
      await fake.close();
    }
  });

  it("over WebSocket: a signed URL instead", async () => {
    const { s, fake, agent } = await withFake("websocket");
    try {
      const b = (await (await s.api.start(s.req("/call"))).json()) as { session: Record<string, unknown> };
      assert.deepEqual(b.session, { kind: "elevenlabs", transport: "websocket", signedUrl: fake.signedUrl });
      assert.equal(fake.requests[0].path, `/v1/convai/conversation/get-signed-url?agent_id=${agent}`);
    } finally {
      await fake.close();
    }
  });

  it("the caps and the one call are checked before anything is minted: nothing asked of ElevenLabs then", async () => {
    const { s, fake } = await withFake();
    try {
      s.store.row.dailyCapMinutes = 1;
      const id = await s.call();
      assert.equal(fake.requests.length, 1);
      assert.equal((await s.api.start(s.req("/call"))).status, 409);
      s.advance(61_000);
      await s.api.end(s.req(`/call/${id}/end`), String(id));
      const over = await s.api.start(s.req("/call"));
      assert.equal(over.status, 429);
      assert.equal(fake.requests.length, 1, "neither the second call nor the one over the cap minted anything");
    } finally {
      await fake.close();
    }
  });

  it("no key, or a key and no agent: 503 in words, no call row, nothing asked", async () => {
    const { s, fake } = await withFake();
    try {
      s.store.row.agentId = null;
      let r = await s.api.start(s.req("/call"));
      assert.equal(r.status, 503);
      assert.match(((await r.json()) as { error: string }).error, /agent isn't made yet.*agent apply/);
      s.store.row.keySet = false;
      r = await s.api.start(s.req("/call"));
      assert.equal(r.status, 503);
      assert.match(((await r.json()) as { error: string }).error, /key isn't kept.*key set/);
      assert.deepEqual([s.store.calls.length, fake.requests.length], [0, 0]);
    } finally {
      await fake.close();
    }
  });

  it("their 401, 429 and 500, a key that can't be read, an agent they lost: 502 in words, the row ended at once, the key in no answer or log line", async () => {
    const { s, fake, setKey } = await withFake();
    try {
      const cases: [() => void, RegExp][] = [
        [() => fake.failNext(/token/, 401, { detail: { status: "invalid_api_key", message: `Invalid key ${KEY}` } }), /refused the key \(401\)/],
        [() => fake.failNext(/token/, 429), /limiting requests.*\(429\)/],
        [() => fake.failNext(/token/, 500), /had a problem \(500\)/],
        [() => fake.agents.clear(), /doesn't know it \(404\).*agent apply/],
      ];
      for (const [arrange, words] of cases) {
        arrange();
        const r = await s.api.start(s.req("/call"));
        const text = await r.text();
        assert.equal(r.status, 502, text);
        assert.match(text, words);
        assert.match(text, /mint_failed/);
        assert.ok(!text.includes(KEY));
        const last = s.store.calls.at(-1)!;
        assert.equal(last.endedHow, "error", "the row ended, so the owner may call again");
      }
      setKey(null);
      fake.agents.set("agent_kept", { agent_id: "agent_kept" });
      const gone = await s.api.start(s.req("/call"));
      assert.equal(gone.status, 502);
      assert.ok(s.logs.some((l) => /couldn't start \(elevenlabs_key_401\)/.test(l)));
      assert.ok(!s.logs.some((l) => l.includes(KEY)));
    } finally {
      await fake.close();
    }
  });

  it("the page says why a call ended beside how (a fixed code, the log only)", async () => {
    const s = setup();
    const id = await s.call();
    const r = await s.api.end(s.req(`/call/${id}/end`, "POST", { how: "error", why: "connection_lost" }), String(id));
    assert.equal(r.status, 200);
    assert.ok(s.logs.includes(`[voice] call ${id} ended (error: connection_lost)`));
    const id2 = await s.call();
    await s.api.end(s.req(`/call/${id2}/end`, "POST", { how: "ended", why: "<script>" }), String(id2));
    assert.ok(s.logs.includes(`[voice] call ${id2} ended (ended)`), "an unknown why isn't logged");
  });
});

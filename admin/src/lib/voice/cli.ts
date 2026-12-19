// `npm run voice -- …` (scripts/voice.mts binds it to the admin's database; cli.test.ts runs it on a store in memory and
// a fake of ElevenLabs' API): the owner's switch, the caps, the calls, the ElevenLabs key and the agent. The key is
// read from a hidden prompt or stdin (never argv), checked for its shape, encrypted with APP_ENC_KEY (crypto-core.ts)
// and kept; nothing prints it or any part of it, nor puts it in an error. `agent plan` and `agent apply` are the only
// commands that send anything to ElevenLabs (and `status`, its count of minutes, unless --local).

import { parseArgs } from "node:util";

import { decryptWith, encryptWith } from "../crypto-core";
import { voiceCallOn, type CallRow, type Usage, type VoiceSettings } from "./core";
import { applyAgent, planAgent, planLines, type DesiredAgent } from "./agent-apply";
import { elevenLabs, ElevenLabsError } from "./elevenlabs";
import { elevenLabsBase, keyShapeRefusal, theirUsage, transportOf, type ToolConfig } from "./elevenlabs-core";
import { pickProvider } from "./provider";
import { VoiceError } from "./store";

export const USAGE = `usage: voice status [--local] | on | off | cap --day <minutes> [--month <minutes>] | calls [--limit 20]
       voice key set | key status | key clear
       voice agent plan | agent apply | agent show   [--origin https://<public host>] [--llm <model>] [--voice <voice id>]`;

export class UsageError extends Error {}

/** What the CLI needs of the database (store.ts, bound to a db). */
export type CliStore = {
  settings(): Promise<VoiceSettings>;
  owner(): Promise<string | null>;
  setEnabled(on: boolean, by: string): Promise<void>;
  setCaps(caps: { daily?: number; monthly?: number }, by: string): Promise<void>;
  usage(owner: string): Promise<Usage>;
  listCalls(limit: number): Promise<CallRow[]>;
  keyEnc(): Promise<string | null>;
  setKey(enc: string, note: string, by: string): Promise<void>;
  clearKey(by: string): Promise<boolean>;
  setAgentId(id: string | null, by: string): Promise<void>;
};

export type CliDeps = {
  store: CliStore;
  out(line: string): void;
  env: Record<string, string | undefined>;
  /** the key typed or piped in (a hidden prompt on a terminal) */
  readSecret(): Promise<string>;
  /** APP_ENC_KEY as the key (the admin's: its environment, else its .env.local) */
  encKey(): Buffer;
  /** the server's public origin (--origin, else the admin's APP_PUBLIC_HOSTS), or null: it names the agent */
  origin(flag: string | undefined): string | null;
  /** voice/agent.ts: the agent for some tool ids and options, and the client tools */
  agent(o: { origin: string; llm?: string; voiceId?: string | null }): { desired: DesiredAgent; tools: ToolConfig[]; name: string };
  fetch?: typeof fetch;
  now?: () => Date;
  /** who runs it (the log's `updated_by`) */
  by: string;
};

const at = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")}Z` : "-");
const minutes = (s: number) => `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;

export async function runCli(d: CliDeps, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { day: { type: "string" }, month: { type: "string" }, limit: { type: "string" }, local: { type: "boolean" }, origin: { type: "string" }, llm: { type: "string" }, voice: { type: "string" } },
  });
  const [command, sub, ...rest] = positionals;
  const now = () => d.now?.() ?? new Date();
  const out = d.out;
  const base = () => elevenLabsBase({ ELEVENLABS_API_BASE: d.env.ELEVENLABS_API_BASE, NODE_ENV: d.env.NODE_ENV }, out);

  /** The key, decrypted, for the agent commands; refused in words without one. */
  const key = async (): Promise<string> => {
    const enc = await d.store.keyEnc();
    if (!enc) throw new VoiceError("No ElevenLabs key is kept on this server: npm run -s voice -- key set first. Nothing was sent.");
    try {
      return decryptWith(d.encKey(), enc);
    } catch {
      throw new VoiceError("The ElevenLabs key kept here can't be read (APP_ENC_KEY changed since it was set?): set it again with npm run -s voice -- key set. Nothing was sent.");
    }
  };
  const agentOpts = () => {
    const origin = d.origin(values.origin);
    if (!origin)
      throw new VoiceError("This server's public address isn't known here (APP_PUBLIC_HOSTS is in the admin's systemd unit): give it, e.g. --origin https://box.example.com. Nothing was sent.");
    const llm = values.llm ?? d.env.VOICE_AGENT_LLM;
    if (llm !== undefined && !/^[a-z0-9][a-z0-9.-]{1,60}$/.test(llm)) throw new VoiceError(`"${llm.slice(0, 40)}" isn't a model id (e.g. claude-haiku-5-5).`);
    const voiceId = values.voice ?? d.env.VOICE_AGENT_VOICE_ID ?? null;
    if (voiceId !== null && !/^[A-Za-z0-9]{8,40}$/.test(voiceId)) throw new VoiceError("That isn't an ElevenLabs voice id.");
    return { origin, ...(llm ? { llm } : {}), voiceId };
  };
  const words = (e: unknown) => (e instanceof ElevenLabsError ? `${e.message}${e.detail ? ` They said: ${e.detail}` : ""}` : e instanceof Error ? e.message : String(e));

  if (!command || command === "status") {
    if (sub) throw new UsageError(USAGE);
    const s = await d.store.settings();
    const owner = await d.store.owner().catch(() => null);
    const env = { VOICE_CALL: d.env.VOICE_CALL, VOICE_STAND_IN: d.env.VOICE_STAND_IN, NODE_ENV: d.env.NODE_ENV };
    const transport = transportOf(d.env);
    const p = pickProvider(env, s, () => {}, { key: async () => null, base: base(), transport }).configured();
    out(`Voice calls: ${s.enabled ? "on" : "off"} (the owner's switch; the admin's environment must also say VOICE_CALL=on${voiceCallOn(env) ? ", as this shell's does" : ""}).`);
    out(`Owner: ${owner ?? "none (npm run mcp -- owner set <email>)"}: only they see the Talk button.`);
    out(`Provider: ${p.ok ? `ready (${s.keySet ? `ElevenLabs over ${transport === "webrtc" ? "WebRTC" : "WebSocket"}` : "the stand-in"})` : p.why}`);
    out(`ElevenLabs key: ${s.keySet ? `kept, encrypted (${s.keyHint ?? "when not noted"})` : "not set (npm run -s voice -- key set)"}.`);
    out(`ElevenLabs agent: ${s.agentId ?? "not made (npm run -s voice -- agent plan, then agent apply)"}.`);
    out(`Caps: ${s.dailyCapMinutes} min in 24 hours, ${s.monthlyCapMinutes} min in 30 days; a call 15 min at most.`);
    if (owner) {
      const u = await d.store.usage(owner);
      out(`Used here: ${minutes(u.daySeconds)} of ${s.dailyCapMinutes} min in 24 hours, ${minutes(u.monthSeconds)} of ${s.monthlyCapMinutes} min in 30 days.`);
    }
    if (s.keySet && s.agentId && !values.local) {
      try {
        const client = elevenLabs({ key: await key(), base: base(), fetch: d.fetch });
        const nowSecs = Math.floor(now().getTime() / 1000);
        const r = await client.conversations(s.agentId, nowSecs - 30 * 86400);
        const t = theirUsage(r.list, nowSecs, r.capped);
        out(
          `ElevenLabs' own count for the agent: ${t.day.calls} call(s), ${minutes(t.day.seconds)} in 24 hours; ${t.month.calls} call(s), ${minutes(t.month.seconds)} in 30 days${t.capped ? " (the first 500 calls only)" : ""}${t.credits !== null ? `; ${Math.round(t.credits)} credits` : ""}${t.usd !== null ? `, about $${t.usd.toFixed(2)}` : ""}.`,
        );
      } catch (e) {
        out(`ElevenLabs' own count couldn't be read: ${words(e)}`);
      }
    }
    out(`Closed to voice: ${s.closedProjects.join(", ") || "none"} (npm run mcp -- closed).`);
    return;
  }
  if (command === "on" || command === "off") {
    if (sub) throw new UsageError(USAGE);
    await d.store.setEnabled(command === "on", d.by);
    out(
      command === "on"
        ? "Voice calls are on: the owner sees Talk on the Chief of Staff page (where the admin runs with VOICE_CALL=on and a provider is set up)."
        : "Voice calls are off: no Talk button, the routes answer 404. A call going on can't use its tools any more.",
    );
    return;
  }
  if (command === "cap") {
    if (sub) throw new UsageError(USAGE);
    const day = values.day === undefined ? undefined : Number(values.day);
    const month = values.month === undefined ? undefined : Number(values.month);
    if (day === undefined && month === undefined) throw new UsageError("usage: voice cap --day <minutes> [--month <minutes>]");
    await d.store.setCaps({ daily: day, monthly: month }, d.by);
    const s = await d.store.settings();
    out(`Caps: ${s.dailyCapMinutes} min in 24 hours, ${s.monthlyCapMinutes} min in 30 days.`);
    return;
  }
  if (command === "calls") {
    if (sub) throw new UsageError(USAGE);
    const limit = values.limit ? Number(values.limit) : 20;
    if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit takes a whole number");
    const list = await d.store.listCalls(limit);
    if (!list.length) return void out("No call yet.");
    for (const c of list.reverse())
      out(
        `#${c.id}  ${at(c.startedAt)}  ${c.ownerEmail}  ${c.provider}  ${c.endedAt ? `${minutes(c.seconds ?? 0)}, ${c.endedHow ?? "ended"}` : `going on until ${at(c.expiresAt)}`}  ${c.toolCalls} tool call(s), ${c.writes} write(s)`,
      );
    return;
  }

  if (command === "key") {
    if (rest.length) throw new UsageError(USAGE);
    if (sub === "set") {
      // (stripped of a terminal's paste marks and the line's end; refused whole when it isn't one)
      const k = (await d.readSecret()).replace(/\u001b\[20[01]~/g, "").trim();
      const refusal = keyShapeRefusal(k);
      if (refusal) throw new VoiceError(refusal);
      const encKey = d.encKey();
      const enc = encryptWith(encKey, k);
      if (decryptWith(encKey, enc) !== k) throw new VoiceError("The key couldn't be encrypted and read back: nothing was kept.");
      const note = `set ${at(now())} by ${d.by.replace(/[^\w .()@-]/g, "").slice(0, 60)}`;
      await d.store.setKey(enc, note, d.by);
      const s = await d.store.settings();
      out(`Kept the ElevenLabs key, encrypted with APP_ENC_KEY (${note}). Nothing was sent to ElevenLabs.`);
      out(s.agentId ? `The agent ${s.agentId} stays: npm run -s voice -- agent plan checks it with this key.` : "Next: npm run -s voice -- agent plan, then agent apply.");
      return;
    }
    if (sub === "status") {
      const s = await d.store.settings();
      out(s.keySet ? `The ElevenLabs key is kept, encrypted (${s.keyHint ?? "when not noted"}). No part of it is shown.` : "No ElevenLabs key is kept (npm run -s voice -- key set).");
      return;
    }
    if (sub === "clear") {
      const had = await d.store.clearKey(d.by);
      const s = await d.store.settings();
      out(had ? `Forgot the ElevenLabs key: no call can start until it is set again.${s.agentId ? ` The agent ${s.agentId} stays at ElevenLabs (delete it there if it is done with).` : ""}` : "No ElevenLabs key was kept.");
      return;
    }
    throw new UsageError(USAGE);
  }

  if (command === "agent") {
    if (rest.length) throw new UsageError(USAGE);
    if (sub === "show") {
      const o = agentOpts();
      const a = d.agent(o);
      const s = await d.store.settings();
      out(`The agent voice/agent.ts describes (sent by agent apply; the tools' ids come from ElevenLabs then). Kept agent: ${s.agentId ?? "none"}.`);
      out(JSON.stringify({ agent: a.desired(a.tools.map((t) => `<${t.name}'s id>`)), tools: a.tools }, null, 2));
      return;
    }
    if (sub === "plan" || sub === "apply") {
      const s = await d.store.settings();
      const k = await key();
      const o = agentOpts();
      const a = d.agent(o);
      const client = elevenLabs({ key: k, base: base(), fetch: d.fetch, timeoutMs: 20_000 });
      try {
        if (sub === "plan") {
          for (const line of planLines(await planAgent(client, s.agentId, a.desired, a.tools), a.name)) out(line);
          return;
        }
        const r = await applyAgent(client, s.agentId, a.desired, a.tools, (id) => d.store.setAgentId(id, d.by));
        for (const line of r.lines) out(line);
        out(`Calls go to the agent ${r.agentId} ("${a.name}"), private: only a token this server mints for the owner's call opens it. Then: npm run -s voice -- on (and VOICE_CALL=on in the admin's environment).`);
        return;
      } catch (e) {
        throw new VoiceError(words(e));
      }
    }
    throw new UsageError(USAGE);
  }
  throw new UsageError(USAGE);
}

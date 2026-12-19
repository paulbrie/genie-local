// The voice call in the admin in the database (store.test.ts runs it on a throwaway Postgres): its settings (on or
// off, the projects closed to voice, the caps, the ElevenLabs key encrypted and the agent's id), its calls (one not ended per owner, how long, how they ended, no word
// of them) and the count of writes posted by voice. No "server-only" import and the db handed in, so the tests and
// the CLI (scripts/voice.mts, scripts/mcp.mts) give their own; the app's is in ./index.ts. SQL only: migration 0053
// isn't declared in schema.ts; before it everything throws VoiceNotReady, except the closed projects (the default
// list) and the writes' count (none). See AGENTS.md "The voice call in the admin".

import { sql } from "drizzle-orm";

import { date, pgCode, rows } from "../peers/store";
import type { Db } from "../mcp/store";
import { DEFAULT_CLOSED_PROJECTS } from "../mcp/threads-core";
import { CALL_ENDINGS, VOICE_LIMITS, type CallEnding, type CallRow, type ProviderName, type Usage, type VoiceSettings } from "./core";

export type { Db };

/** Migration 0053 hasn't run: no voice settings, no calls. */
export class VoiceNotReady extends Error {
  constructor() {
    super("Voice calls aren't ready on this server: their database change (migration 0053) hasn't run yet.");
  }
}

/** Something the CLI was asked that can't be done, in words. */
export class VoiceError extends Error {}

async function ready<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    // undefined_table, undefined_column
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) throw new VoiceNotReady();
    throw e;
  }
}

// ─── Settings ───────────────────────────────────────────────────────────────

type SettingsRow = { enabled: boolean; closed_projects: string[] | null; daily_cap_minutes: number; monthly_cap_minutes: number; key_set: boolean; api_key_hint: string | null; agent_id: string | null };

export async function getSettings(db: Db): Promise<VoiceSettings> {
  return ready(async () => {
    const [r] = await rows<SettingsRow>(
      db,
      sql`select enabled, closed_projects, daily_cap_minutes, monthly_cap_minutes, api_key_enc is not null as key_set, api_key_hint, agent_id from voice_settings where id = 1`,
    );
    if (!r) return { enabled: false, closedProjects: [...DEFAULT_CLOSED_PROJECTS], dailyCapMinutes: 30, monthlyCapMinutes: 700, keySet: false, keyHint: null, agentId: null };
    return {
      enabled: r.enabled === true,
      closedProjects: r.closed_projects ?? [],
      dailyCapMinutes: r.daily_cap_minutes,
      monthlyCapMinutes: r.monthly_cap_minutes,
      keySet: r.key_set === true,
      keyHint: r.api_key_hint,
      agentId: r.agent_id,
    };
  });
}

/**
 * The projects closed to voice and to the Claude connector: the settings' list, or the default one before migration
 * 0053 (the connector filters from now on, whatever the database).
 */
export async function closedList(db: Db): Promise<string[]> {
  try {
    return (await getSettings(db)).closedProjects;
  } catch (e) {
    if (e instanceof VoiceNotReady) return [...DEFAULT_CLOSED_PROJECTS];
    throw e;
  }
}

/** The one row, made if it isn't there (the migration makes it; a hand that deleted it doesn't break the CLI). */
const ensureRow = (db: Db) => db.execute(sql`insert into voice_settings (id) values (1) on conflict do nothing`);

export async function setEnabled(db: Db, on: boolean, by: string | null): Promise<void> {
  await ready(async () => {
    await ensureRow(db);
    await db.execute(sql`update voice_settings set enabled = ${on}, updated_at = now(), updated_by = ${by} where id = 1`);
  });
}

export async function setCaps(db: Db, caps: { daily?: number; monthly?: number }, by: string | null): Promise<void> {
  const ok = (n: number | undefined, max: number) => n === undefined || (Number.isInteger(n) && n >= 1 && n <= max);
  if (!ok(caps.daily, 600)) throw new VoiceError("The daily cap is a whole number of minutes, 1 to 600.");
  if (!ok(caps.monthly, 20000)) throw new VoiceError("The monthly cap is a whole number of minutes, 1 to 20000.");
  await ready(async () => {
    await ensureRow(db);
    await db.execute(
      sql`update voice_settings set daily_cap_minutes = coalesce(${caps.daily ?? null}::int, daily_cap_minutes), monthly_cap_minutes = coalesce(${caps.monthly ?? null}::int, monthly_cap_minutes),
            updated_at = now(), updated_by = ${by} where id = 1`,
    );
  });
}

/** Close a project to voice (its folder name, as kept); false when it was already. */
export async function addClosed(db: Db, slug: string, by: string | null): Promise<boolean> {
  const s = slug.trim();
  if (!/^[\w.-]{1,120}$/.test(s)) throw new VoiceError(`"${slug}" isn't a project's folder name.`);
  return ready(async () => {
    await ensureRow(db);
    const r = await rows<{ id: number }>(
      db,
      sql`update voice_settings set closed_projects = array_append(closed_projects, ${s}), updated_at = now(), updated_by = ${by}
          where id = 1 and not (${s} = any(closed_projects)) returning id`,
    );
    return r.length > 0;
  });
}

/** Open a project to voice again; false when it wasn't closed. */
export async function removeClosed(db: Db, slug: string, by: string | null): Promise<boolean> {
  return ready(async () => {
    const r = await rows<{ id: number }>(
      db,
      sql`update voice_settings set closed_projects = array_remove(closed_projects, ${slug.trim()}), updated_at = now(), updated_by = ${by}
          where id = 1 and ${slug.trim()} = any(closed_projects) returning id`,
    );
    return r.length > 0;
  });
}

// ─── The ElevenLabs key and agent ───────────────────────────────────────────

/**
 * The key as kept: encrypted (crypto-core.ts' `v1:…`, APP_ENC_KEY), or null. Read only when a call starts and by the
 * CLI's agent commands; never shown.
 */
export async function getKeyEnc(db: Db): Promise<string | null> {
  return ready(async () => {
    const [r] = await rows<{ api_key_enc: string | null }>(db, sql`select api_key_enc from voice_settings where id = 1`);
    return r?.api_key_enc ?? null;
  });
}

/**
 * Keep a key, already encrypted, with its note (`api_key_hint`: when and by whom, never a character of the key). The
 * agent id stays: a new key of the same account still reaches it.
 */
export async function setKey(db: Db, enc: string, note: string, by: string | null): Promise<void> {
  if (!/^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(enc)) throw new VoiceError("The key must be kept encrypted.");
  await ready(async () => {
    await ensureRow(db);
    await db.execute(sql`update voice_settings set api_key_enc = ${enc}, api_key_hint = ${note.slice(0, 200)}, updated_at = now(), updated_by = ${by} where id = 1`);
  });
}

/** Forget the key (and its note); false when none was kept. The agent id stays, for a key set again. */
export async function clearKey(db: Db, by: string | null): Promise<boolean> {
  return ready(async () => {
    const r = await rows<{ id: number }>(
      db,
      sql`update voice_settings set api_key_enc = null, api_key_hint = null, updated_at = now(), updated_by = ${by} where id = 1 and api_key_enc is not null returning id`,
    );
    return r.length > 0;
  });
}

/** The agent `voice -- agent apply` made (its ElevenLabs id), or null to forget it. */
export async function setAgentId(db: Db, agentId: string | null, by: string | null): Promise<void> {
  if (agentId !== null && !/^[\w-]{1,100}$/.test(agentId)) throw new VoiceError("That isn't an ElevenLabs agent id.");
  await ready(async () => {
    await ensureRow(db);
    await db.execute(sql`update voice_settings set agent_id = ${agentId}, updated_at = now(), updated_by = ${by} where id = 1`);
  });
}

// ─── Calls ──────────────────────────────────────────────────────────────────

type CallDbRow = {
  id: number;
  owner_email: string;
  provider: string;
  started_at: Date;
  expires_at: Date;
  ended_at: Date | null;
  ended_how: string | null;
  seconds: number | null;
  tool_calls: number;
  writes: number;
};

const CALL_COLUMNS = sql.raw("id, owner_email, provider, started_at, expires_at, ended_at, ended_how, seconds, tool_calls, writes");

const callOf = (r: CallDbRow): CallRow => ({
  id: r.id,
  ownerEmail: r.owner_email,
  provider: r.provider === "elevenlabs" ? "elevenlabs" : "stand-in",
  startedAt: date(r.started_at)!,
  expiresAt: date(r.expires_at)!,
  endedAt: date(r.ended_at),
  endedHow: (CALL_ENDINGS as readonly string[]).includes(r.ended_how ?? "") ? (r.ended_how as CallEnding) : null,
  seconds: r.seconds,
  toolCalls: r.tool_calls,
  writes: r.writes,
});

/** Calls past their end and never ended (a tab closed, a phone locked): ended at their end, as expired. */
export async function expireStale(db: Db): Promise<number> {
  return ready(
    async () =>
      (
        await rows<{ id: number }>(
          db,
          sql`update voice_calls set ended_at = expires_at, ended_how = 'expired', seconds = greatest(0, round(extract(epoch from (expires_at - started_at))))::int
              where ended_at is null and expires_at <= now() returning id`,
        )
      ).length,
  );
}

/** The owner's call going on (not ended, not past its end), or null. */
export async function activeCall(db: Db, owner: string): Promise<CallRow | null> {
  return ready(async () => {
    const [r] = await rows<CallDbRow>(db, sql`select ${CALL_COLUMNS} from voice_calls where owner_email = ${owner.toLowerCase()} and ended_at is null and expires_at > now() order by id desc limit 1`);
    return r ? callOf(r) : null;
  });
}

export async function getCall(db: Db, id: number): Promise<CallRow | null> {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return ready(async () => {
    const [r] = await rows<CallDbRow>(db, sql`select ${CALL_COLUMNS} from voice_calls where id = ${id}`);
    return r ? callOf(r) : null;
  });
}

/**
 * A new call for the owner, unless one goes on (one at a time: the index holds it even against two tabs at once):
 * `{ok: false, active}` then. Stale ones are ended first.
 */
export async function startCall(db: Db, c: { owner: string; provider: ProviderName; expiresAt: Date }): Promise<{ ok: true; call: CallRow } | { ok: false; active: CallRow | null }> {
  return ready(async () => {
    await expireStale(db);
    try {
      const [r] = await rows<CallDbRow>(
        db,
        sql`insert into voice_calls (owner_email, provider, expires_at) values (${c.owner.toLowerCase()}, ${c.provider}, ${c.expiresAt.toISOString()}) returning ${CALL_COLUMNS}`,
      );
      return { ok: true, call: callOf(r) };
    } catch (e) {
      // unique_violation: voice_calls_one_live
      if (pgCode(e) === "23505") return { ok: false, active: await activeCall(db, c.owner) };
      throw e;
    }
  });
}

/** End a call (once: an ended one is answered as it is); its length to now, or to its end when that came first. */
export async function endCall(db: Db, id: number, how: CallEnding): Promise<CallRow | null> {
  return ready(async () => {
    await rows(
      db,
      sql`update voice_calls set ended_at = least(now(), expires_at), ended_how = ${how},
            seconds = greatest(0, round(extract(epoch from (least(now(), expires_at) - started_at))))::int
          where id = ${id} and ended_at is null`,
    );
    return getCall(db, id);
  });
}

/** A tool call made, a write posted: counted on the call (for the log). */
export async function bumpCall(db: Db, id: number, d: { toolCalls?: number; writes?: number }): Promise<void> {
  await ready(async () => {
    await db.execute(sql`update voice_calls set tool_calls = tool_calls + ${d.toolCalls ?? 0}, writes = writes + ${d.writes ?? 0} where id = ${id}`);
  });
}

/** The owner's seconds of calls in the last 24 hours and the last 30 days (one going on: to now). */
export async function usage(db: Db, owner: string): Promise<Usage> {
  return ready(async () => {
    const [r] = await rows<{ day: number | null; month: number | null }>(
      db,
      sql`select
            coalesce(sum(s) filter (where started_at > now() - make_interval(secs => ${VOICE_LIMITS.dayMs / 1000})), 0)::int as day,
            coalesce(sum(s), 0)::int as month
          from (select started_at, coalesce(seconds, greatest(0, extract(epoch from (least(now(), expires_at) - started_at))))::int as s
                from voice_calls where owner_email = ${owner.toLowerCase()} and started_at > now() - make_interval(secs => ${VOICE_LIMITS.monthMs / 1000})) c`,
    );
    return { daySeconds: r?.day ?? 0, monthSeconds: r?.month ?? 0 };
  });
}

/** The messages posted by voice calls (replies and tasks' first messages) by this person in the last `ms`. */
export async function writesSince(db: Db, subject: string, ms: number): Promise<number> {
  try {
    const [r] = await rows<{ n: number }>(
      db,
      sql`select count(*)::int as n from chief_messages m where m.author = 'user' and m.by_subject = ${subject}
            and m.via = 'voice_call' and m.created_at > now() - make_interval(secs => ${ms / 1000})`,
    );
    return r?.n ?? 0;
  } catch (e) {
    // (before migration 0052 there is no via, so no voice write)
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) return 0;
    throw e;
  }
}

export async function listCalls(db: Db, limit = 20): Promise<CallRow[]> {
  return ready(async () => (await rows<CallDbRow>(db, sql`select ${CALL_COLUMNS} from voice_calls order by id desc limit ${Math.max(1, Math.min(500, limit))}`)).map(callOf));
}

/** Whether migration 0053 ran (voice_settings and voice_calls are there). */
export async function voiceReady(db: Db): Promise<boolean> {
  const [r] = await rows<{ ok: boolean }>(db, sql`select to_regclass('voice_settings') is not null and to_regclass('voice_calls') is not null as ok`);
  return r?.ok === true;
}

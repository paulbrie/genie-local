"use client";

import { Coins, RefreshCw } from "lucide-react";
import dynamic from "next/dynamic";
import { useEffect, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { SourceView, TotalData, UsageData } from "@/lib/usage/api";
import {
  compactTokens,
  exactTokens,
  minutesWords,
  modelIdLabel,
  moneyWords,
  orderRows,
  RANGE_LABEL,
  RANGES,
  totalOf,
  zoneNote,
  type GroupRow,
  type Money,
  type ModelRow,
  type ProjectRow,
  type RangeKey,
  type Tokens,
} from "@/lib/usage/core";

import { call } from "./chat-client";
import { agoText } from "./decision-card";
import "./usage.css";

const UsageChart = dynamic(() => import("./usage-chart"), { ssr: false, loading: () => <div className="chf-us-chart" /> });

type Ready = Extract<UsageData, { ready: true }>;
export type UsageBy = "model" | "thread";

/** how often the tab reads again while on screen; while the records are being read, sooner */
const POLL_MS = 60_000;
const BUSY_POLL_MS = 5_000;
const EXACT_KEY = "admin.chief.usage.exact";
/** the tab tells the header's total what it just read, so the two never disagree for a minute */
const TODAY_EVENT = "admin:usage-today";

/** The tab's data, read while it is on screen (and the tab visible), again sooner while a reading is going on. */
function useUsage(on: boolean): { data: UsageData | null; error: string | null; reload: () => void; loading: boolean } {
  const [data, setData] = useState<UsageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const busy = !!(data?.ready && (data.reading.running || data.reading.pending > 0));
  useEffect(() => {
    if (!on) return;
    let active = true;
    const run = async () => {
      if (document.visibilityState !== "visible") return;
      setLoading(true);
      const r = await call("/api/chief/usage", "GET");
      if (!active) return;
      setLoading(false);
      if (r.ok) {
        const d = r.json as unknown as UsageData;
        setData(d);
        setError(null);
        if (d.ready) {
          const t = d.total.tokens.today;
          const detail: TotalData = { ready: true, day: d.window.today, total: totalOf(t), cacheRead: t.cacheRead, tokens: t };
          window.dispatchEvent(new CustomEvent(TODAY_EVENT, { detail }));
        }
      } else setError(typeof r.json.error === "string" ? r.json.error : `The usage couldn't be read (${r.status}).`);
    };
    void run();
    const id = setInterval(run, busy ? BUSY_POLL_MS : POLL_MS);
    document.addEventListener("visibilitychange", run);
    return () => {
      active = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", run);
    };
  }, [on, tick, busy]);
  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}

/**
 * The header's total beside the staff count (admins only): "today: 41.2 M tokens", every model counted, today's UTC day;
 * its tooltip says the exact count and how much of it was re-read from the cache. Opens the Usage tab. Read every
 * minute while the page is visible (one indexed sum); nothing shown before migration 0055 or for a member.
 */
export function UsageTotal({ on, compact, open, onOpen }: { on: boolean; compact: boolean; open: boolean; onOpen: () => void }) {
  const [t, setT] = useState<TotalData | null>(null);
  useEffect(() => {
    if (!on) return;
    let active = true;
    const run = async () => {
      if (document.visibilityState !== "visible") return;
      const r = await call("/api/chief/usage/total", "GET");
      if (active && r.ok) setT(r.json as unknown as TotalData);
    };
    const told = (e: Event) => setT((e as CustomEvent<TotalData>).detail);
    void run();
    const id = setInterval(run, POLL_MS);
    document.addEventListener("visibilitychange", run);
    window.addEventListener(TODAY_EVENT, told);
    return () => {
      active = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", run);
      window.removeEventListener(TODAY_EVENT, told);
    };
  }, [on]);
  if (!on || !t?.ready) return null;
  const words = `Tokens today (UTC day ${t.day}), every model counted: ${exactTokens(t.total)}, of which ${exactTokens(t.cacheRead)} re-read from the cache. Opens the Usage tab.`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button type="button" className="chf-us-total" aria-pressed={open} aria-label={words} onClick={onOpen} data-testid="usage-total" data-total={t.total}>
            <Coins aria-hidden />
            {compact ? (
              <b>{compactTokens(t.total)}</b>
            ) : (
              <span>
                today: <b>{compactTokens(t.total)}</b> tokens
              </span>
            )}
          </button>
        }
      />
      <TooltipContent side="bottom">{words}</TooltipContent>
    </Tooltip>
  );
}

function useExact(): [boolean, (v: boolean) => void] {
  const [exact, setExact] = useState(false);
  useEffect(() => {
    try {
      // (this browser's choice, read once it is on screen)
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExact(localStorage.getItem(EXACT_KEY) === "1");
    } catch {
      /* no storage */
    }
  }, []);
  return [
    exact,
    (v) => {
      setExact(v);
      try {
        localStorage.setItem(EXACT_KEY, v ? "1" : "0");
      } catch {
        /* no storage */
      }
    },
  ];
}

/** A count in a cell: compact ("41.2 M") or exact, the exact one always in `data-n` (and to the tests). */
function N({ n, exact }: { n: number; exact: boolean }) {
  return <span data-n={n}>{exact ? exactTokens(n) : compactTokens(n)}</span>;
}

function MoneyCell({ m }: { m: Money }) {
  const w = moneyWords(m);
  return (
    <td className="chf-us-num" data-usd={m.usd ? m.usd.toFixed(6) : undefined}>
      {w.text}
      {w.note && <span className="chf-us-sub block">{w.note}</span>}
    </td>
  );
}

/** The four kinds of tokens and their total, as cells; on a phone the four go under the name (`Narrow`). */
function TokenCells({ t, exact }: { t: Tokens; exact: boolean }) {
  return (
    <>
      <td className="chf-us-num chf-us-wide" data-k="input">
        <N n={t.input} exact={exact} />
      </td>
      <td className="chf-us-num chf-us-wide" data-k="output">
        <N n={t.output} exact={exact} />
      </td>
      <td className="chf-us-num chf-us-wide" data-k="cacheRead">
        <N n={t.cacheRead} exact={exact} />
      </td>
      <td className="chf-us-num chf-us-wide" data-k="cacheWrite">
        <N n={t.cacheWrite} exact={exact} />
      </td>
      <td className="chf-us-num" data-k="total">
        <b>
          <N n={totalOf(t)} exact={exact} />
        </b>
      </td>
    </>
  );
}

function Narrow({ t, exact }: { t: Tokens; exact: boolean }) {
  const f = (n: number) => (exact ? exactTokens(n) : compactTokens(n));
  return (
    <span className="chf-us-narrow">
      read {f(t.input)} · written {f(t.output)} · cache {f(t.cacheRead)} re-read, {f(t.cacheWrite)} written
    </span>
  );
}

function Head({ first }: { first: ReactNode }) {
  return (
    <thead>
      <tr>
        <th scope="col">{first}</th>
        <th scope="col" className="chf-us-num chf-us-wide">
          Read
        </th>
        <th scope="col" className="chf-us-num chf-us-wide">
          Written
        </th>
        <th scope="col" className="chf-us-num chf-us-wide">
          Re-read from cache
        </th>
        <th scope="col" className="chf-us-num chf-us-wide">
          Written to cache
        </th>
        <th scope="col" className="chf-us-num">
          Total
        </th>
        <th scope="col" className="chf-us-num">
          <span className="sm:hidden">Estimate</span>
          <span className="hidden sm:inline">Estimate at list price</span>
        </th>
      </tr>
    </thead>
  );
}

function ModelTable({ rows, total, range, exact }: { rows: ModelRow[]; total: Ready["total"]; range: RangeKey; exact: boolean }) {
  return (
    <table className="chf-us-table" data-testid="usage-models">
      <caption className="sr-only">Tokens by model, {RANGE_LABEL[range].toLowerCase()}</caption>
      <Head first="Model" />
      <tbody>
        {orderRows(rows, range).map((r) => (
          <tr key={r.key} data-row={r.key} data-counted={r.counted ? "yes" : "no"} data-zero={r.counted && totalOf(r.tokens[range]) === 0 ? "" : undefined}>
            <th scope="row" className="font-normal">
              <span className="chf-us-name" data-colour={r.colour}>
                <span className="chf-us-swatch" aria-hidden />
                <span className="chf-us-name-main">
                  <span className="font-medium">{r.name}</span>
                  {r.ids.length > 0 && <span className="chf-us-ids">{r.ids.map(modelIdLabel).join(", ")}</span>}
                  <span className="chf-us-sub">{r.basis}</span>
                  {r.counted && <Narrow t={r.tokens[range]} exact={exact} />}
                </span>
              </span>
            </th>
            {r.counted ? (
              <>
                <TokenCells t={r.tokens[range]} exact={exact} />
                <MoneyCell m={r.money[range]} />
              </>
            ) : (
              <td colSpan={6} className="chf-us-num">
                not counted
              </td>
            )}
          </tr>
        ))}
        <tr data-total="" data-row="total">
          <th scope="row" className="text-left">
            All counted
            <Narrow t={total.tokens[range]} exact={exact} />
          </th>
          <TokenCells t={total.tokens[range]} exact={exact} />
          <MoneyCell m={total.money[range]} />
        </tr>
      </tbody>
    </table>
  );
}

function GroupTable({ groups, range, exact, onOpenThread }: { groups: GroupRow[]; range: RangeKey; exact: boolean; onOpenThread: (id: number) => void }) {
  return (
    <table className="chf-us-table" data-testid="usage-threads">
      <caption className="sr-only">Tokens by thread, {RANGE_LABEL[range].toLowerCase()}</caption>
      <Head first="Thread, or whose" />
      <tbody>
        {groups.map((g) => (
          <tr key={g.key} data-row={g.key}>
            <th scope="row" className="font-normal">
              <span className="chf-us-name-main">
                {g.thread ? (
                  <button type="button" className="chf-us-thread" onClick={() => onOpenThread(g.thread!.id)}>
                    T-{g.thread.id} {g.thread.title}
                  </button>
                ) : (
                  <span className="font-medium">{g.name}</span>
                )}
                <span className="chf-us-sub">
                  {g.thread ? (
                    <>
                      {g.thread.project ? <span className="chf-us-chip">{g.thread.project}</span> : "no project"} · {g.agents} {g.agents === 1 ? "staffer" : "staff"} with transcripts
                      {g.thread.closed ? " · closed" : ""}
                    </>
                  ) : g.kind === "chief" ? (
                    "its own session's turns: not shared out to threads (nothing in them says which thread a turn was for)"
                  ) : g.kind === "chief_agents" ? (
                    "agents of the chief's sessions that no thread's staff line names"
                  ) : g.kind === "other" ? (
                    "other terminals, the admin's own jobs, sessions started elsewhere on this server"
                  ) : (
                    "Codex's sessions, codex-box's jobs and Muse record no agent id of the chief's"
                  )}
                </span>
                <Narrow t={g.tokens[range]} exact={exact} />
              </span>
            </th>
            <TokenCells t={g.tokens[range]} exact={exact} />
            <MoneyCell m={g.money[range]} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ProjectTable({ projects, range, exact }: { projects: ProjectRow[]; range: RangeKey; exact: boolean }) {
  return (
    <table className="chf-us-table" data-testid="usage-projects">
      <caption className="sr-only">Tokens by project, {RANGE_LABEL[range].toLowerCase()}</caption>
      <Head first="Project" />
      <tbody>
        {projects.map((p) => (
          <tr key={p.key} data-row={p.key}>
            <th scope="row" className="font-normal">
              <span className="chf-us-name-main">
                <span className="font-medium">{p.name}</span>
                <span className="chf-us-sub">{[p.threads && `${p.threads} ${p.threads === 1 ? "thread" : "threads"}`, p.jobs && `${p.jobs} codex-box ${p.jobs === 1 ? "job" : "jobs"}`].filter(Boolean).join(" · ")}</span>
                <Narrow t={p.tokens[range]} exact={exact} />
              </span>
            </th>
            <TokenCells t={p.tokens[range]} exact={exact} />
            <MoneyCell m={p.money[range]} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Sources({ sources }: { sources: SourceView[] }) {
  return (
    <div className="chf-us-sources" data-testid="usage-sources">
      {sources.map((s) => {
        const state = s.found === null ? { tone: "none", text: s.key === "voice" ? "minutes" : "not counted" } : s.found ? { tone: "ok", text: s.files !== null ? `${s.files.toLocaleString("en-US")} ${s.files === 1 ? "record" : "records"} found` : "kept" } : { tone: "missing", text: "not on this server" };
        return (
          <div key={s.key} className="chf-us-source" data-source={s.key} data-found={s.found === false ? "no" : "yes"}>
            <b>{s.name}</b>
            <span className="chf-us-source-state" data-tone={state.tone}>
              {state.text}
            </span>
            <span>{s.note}</span>
            {s.oldest && (
              <span className="text-muted-foreground">
                Kept from {s.oldest} to {s.newest}
              </span>
            )}
            {s.where && <span className="chf-us-ids">{s.where}</span>}
          </div>
        );
      })}
    </div>
  );
}

/**
 * The Usage tab (the owner's D-82; admins only): the tokens of every model counted on this server, by model or by
 * thread and project, for today, the last 7 days or since the start of the records (UTC days), read, written, re-read
 * from the cache and written to it kept apart, with an estimate at list price; tokens per day as a chart; where each
 * count comes from and what isn't counted; the voice call's minutes. Read only.
 */
export function UsageView({ admin, by, onBy, onOpenThread }: { admin: boolean; by: UsageBy; onBy: (b: UsageBy) => void; onOpenThread: (id: number) => void }) {
  const { data, error, loading, reload } = useUsage(admin);
  const [range, setRange] = useState<RangeKey>("today");
  const [exact, setExact] = useExact();
  const [zone, setZone] = useState<string | null>(null);
  const today = data?.ready ? data.window.today : null;
  useEffect(() => {
    if (!today) return;
    // (the viewer's zone is the browser's: said once it is on screen)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setZone(zoneNote(today));
  }, [today]);

  if (!admin) return <p className="chf-banner m-4" data-tone="info">Only this server&apos;s admins see the usage.</p>;
  if (!data) return <section className="chf-us">{error ? <p className="chf-banner" data-tone="warn">{error}</p> : <p className="chf-loading">Reading…</p>}</section>;
  if (!data.ready)
    return (
      <section className="chf-us">
        <p className="chf-banner" data-tone="warn" data-testid="usage-not-ready">
          {data.message}
        </p>
      </section>
    );
  const counted = data.models.some((m) => m.counted);
  const busy = data.reading.running || data.reading.pending > 0;
  return (
    <section className="chf-us" aria-label="Usage" data-testid="usage-view">
      <div className="chf-us-bar">
        <div className="chf-us-seg" role="tablist" aria-label="Usage by">
          {(
            [
              ["model", "By model"],
              ["thread", "By thread and project"],
            ] as const
          ).map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={by === k} onClick={() => onBy(k)}>
              {label}
            </button>
          ))}
        </div>
        <div className="chf-us-seg" role="radiogroup" aria-label="Range">
          {RANGES.map((k) => (
            <button key={k} type="button" role="radio" aria-checked={range === k} onClick={() => setRange(k)}>
              {RANGE_LABEL[k]}
            </button>
          ))}
        </div>
        <label className="chf-us-check">
          <input type="checkbox" checked={exact} onChange={(e) => setExact(e.target.checked)} /> Exact figures
        </label>
        <span className="chf-us-status" data-busy={busy ? "" : undefined} role="status">
          {busy ? (data.reading.pending ? `Reading the records: ${data.reading.pending} still to read…` : "Reading the records…") : data.reading.lastAt ? `Records read ${agoText(data.reading.lastAt)}` : "Not read yet"}
          {data.reading.error && ` · the last reading failed: ${data.reading.error}`}
        </span>
        <Button size="xs" variant="ghost" onClick={reload} disabled={loading} aria-label="Read again">
          <RefreshCw aria-hidden />
        </Button>
      </div>
      <p className="chf-us-note">
        {zone ?? "Days are UTC days."} {data.since}
      </p>

      {!counted && (
        <p className="chf-us-empty" data-testid="usage-empty">
          {busy ? "Nothing counted yet: the records are being read for the first time." : "Nothing counted yet: no Claude transcripts, Codex records, codex-box jobs or Muse ledger were found on this server (see the sources below)."}
        </p>
      )}

      {by === "model" ? (
        <>
          <div className="chf-us-block">
            <h2 className="chf-us-h">Tokens by model · {RANGE_LABEL[range].toLowerCase()}</h2>
            <ModelTable rows={data.models} total={data.total} range={range} exact={exact} />
            <p className="chf-us-note">
              Read: input not taken from the cache. Re-read from cache: input read back from the provider&apos;s prompt cache, billed at a fraction. Written to cache: input stored in it for the next
              calls. <b>Estimate at list price</b>, from each provider&apos;s own pricing page (read on 2026-12-20; a model with no price found there is left blank): Claude and Codex here run under
              subscriptions, so it is an indication of weight, not a bill. Muse runs on your own hardware: no per-token price.
            </p>
          </div>
          {data.chart.series.length > 0 && (
            <div className="chf-us-block" data-testid="usage-chart">
              <h2 className="chf-us-h">Tokens per day, the last 14 (UTC)</h2>
              <div className="chf-us-legend">
                {/* (the top of the stack first, as the tooltip lists them) */}
                {[...data.chart.series].reverse().map((s) => (
                  <span key={s.key} data-colour={s.colour}>
                    <i aria-hidden />
                    {s.name}
                  </span>
                ))}
              </div>
              <UsageChart chart={data.chart} />
            </div>
          )}
        </>
      ) : (
        <>
          <div className="chf-us-block">
            <h2 className="chf-us-h">By thread · {RANGE_LABEL[range].toLowerCase()}</h2>
            {data.groups.length ? <GroupTable groups={orderGroups(data.groups, range)} range={range} exact={exact} onOpenThread={onOpenThread} /> : <p className="chf-us-empty">Nothing counted yet.</p>}
            <p className="chf-us-note">
              A thread&apos;s tokens are its staffers&apos; own: the agents its staff lines name with their id (<code>thread staff … --agent</code>), each one&apos;s transcript, on whatever model it ran.
              This table covers Claude staff transcripts. Open Token usage in a thread to include linked Codex sessions and Muse jobs. The chief&apos;s own turns stay separate.
            </p>
          </div>
          <div className="chf-us-block">
            <h2 className="chf-us-h">By project · {RANGE_LABEL[range].toLowerCase()}</h2>
            {data.projects.length ? <ProjectTable projects={orderRows(data.projects, range)} range={range} exact={exact} /> : <p className="chf-us-empty">No thread with counted staff, and no codex-box job, yet.</p>}
            <p className="chf-us-note">The threads&apos; projects (their staffers&apos; tokens, as above) and codex-box&apos;s jobs, which record theirs. What isn&apos;t in a thread isn&apos;t in a project here.</p>
          </div>
        </>
      )}

      <div className="chf-us-block">
        <h2 className="chf-us-h">Where the counts come from</h2>
        <Sources sources={data.sources} />
      </div>
      <div className="chf-us-block" data-testid="usage-voice">
        <h2 className="chf-us-h">The voice call</h2>
        <p className="chf-us-note">
          {data.voice.ready
            ? `${minutesWords(data.voice.today)} today, ${minutesWords(data.voice.week)} in the last 7 days, ${minutesWords(data.voice.all)} since ${data.voice.since ?? "the start"} (${data.voice.calls} ${data.voice.calls === 1 ? "call" : "calls"} ended), from the calls' own table. ElevenLabs counts minutes, not tokens.`
            : "The voice call isn't set up on this server's database (migration 0053)."}
        </p>
      </div>
      <div className="chf-us-block">
        <h2 className="chf-us-h">Not counted</h2>
        <ul className="chf-us-list">
          {data.notCounted.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** Threads by weight in the range, then the chief's own, its other agents, other sessions and the rest, as they come. */
function orderGroups(groups: readonly GroupRow[], range: RangeKey): GroupRow[] {
  const threads = groups.filter((g) => g.kind === "thread").sort((a, b) => totalOf(b.tokens[range]) - totalOf(a.tokens[range]) || (a.thread?.id ?? 0) - (b.thread?.id ?? 0));
  return [...threads, ...groups.filter((g) => g.kind !== "thread")];
}

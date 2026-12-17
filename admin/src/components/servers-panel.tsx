"use client";

import { AlertTriangle, Check, ChevronDown, CircleSlash, RefreshCw, Square, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useState } from "react";
import { useSubject } from "subjecto/react";

import { TermDot } from "@/components/nav-status";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { BASE_PATH } from "@/lib/config";
import { formatBytes } from "@/lib/format";
import type { JobView, ServerView } from "@/lib/servers-core";
import { agentKindWords, modelMark, span } from "@/lib/servers-words";
import { liveTerminals, openTerminal } from "@/store/terminals";

import "./servers-panel.css";

type Status = {
  summary: string;
  servers: ServerView[];
  terminals: Record<string, string>;
  tickets: Record<number, { title: string; status: string; project: string }>;
  checkedAt: number;
};

const EVERY_MS = 15_000;
const SOON_MS = 3_000;

/** "14:05", or "16 Dec 14:05" past a day. */
function clock(at: number, now: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return now - at < 20 * 3600_000 ? time : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

/**
 * The project's work servers (the Servers tab): a line saying how many work and how many are free, then a card a
 * server: free, working or unreachable (with when it was last seen), its CPU, memory and disk, what runs on it in
 * plain words with its progress and time left where the log tells them, since when, the agent who started it (its
 * terminal a click away) and the ticket; then its recent jobs, how they ended, their last log lines on demand. Read
 * only. Asked every 15 s while the tab is in sight (sooner while a server is slow to answer), never while hidden.
 */
export function ServersPanel({ slug }: { slug: string }) {
  const [data, setData] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [asked, setAsked] = useState(0);
  const api = `${BASE_PATH}/api/projects/${encodeURIComponent(slug)}/servers`;

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      clearTimeout(timer);
      setBusy(true);
      let next = EVERY_MS;
      try {
        const r = await fetch(api, { cache: "no-store" });
        const json = (await r.json().catch(() => null)) as (Status & { error?: string }) | null;
        if (!r.ok || !json || json.error) throw new Error(json?.error ?? `the admin answered ${r.status}`);
        if (!live) return;
        setData(json);
        setError(null);
        if (json.servers.some((s) => s.state === "asking" || s.late)) next = SOON_MS;
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : "couldn't ask");
      } finally {
        if (live) {
          setBusy(false);
          setNow(Date.now());
        }
      }
      // (asked again only while the tab is in sight)
      if (live && document.visibilityState === "visible") timer = setTimeout(load, next);
    };
    void load();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
      else clearTimeout(timer);
    };
    document.addEventListener("visibilitychange", onVisible);
    const tick = setInterval(() => setNow(Date.now()), 10_000);
    return () => {
      live = false;
      clearTimeout(timer);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [api, asked]);
  const refresh = useCallback(() => setAsked((n) => n + 1), []);

  return (
    <TooltipProvider delay={300} closeDelay={0}>
      <div className="srv">
        <div className="srv-top">
          <p className="srv-summary" aria-live="polite">
            {data ? data.summary : error ? "Servers" : "Asking the servers…"}
          </p>
          <div className="srv-top-right">
            {data && <span className="srv-checked">checked {span((now - data.checkedAt) / 1000)} ago</span>}
            <Button variant="outline" size="sm" onClick={refresh} disabled={busy} aria-label="Ask the servers again">
              <RefreshCw className={busy ? "animate-spin" : ""} />
              <span className="srv-wide-only">Refresh</span>
            </Button>
          </div>
        </div>
        {error && (
          <p role="alert" className="srv-error">
            {error}
          </p>
        )}
        {data && (
          <div className="srv-grid">
            {data.servers.map((v) => (
              <ServerCard key={v.name} v={v} data={data} slug={slug} now={now} />
            ))}
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}

/** A tooltip whose trigger is `children`'s own element (a link, a button, a span made focusable). */
function Tip({ text, children }: { text: React.ReactNode; children: React.ReactElement }) {
  const id = useId();
  return (
    <Tooltip>
      <TooltipTrigger render={children} aria-describedby={id} />
      <TooltipContent id={id} role="tooltip" className="srv-tip">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

const STATE_WORD: Record<ServerView["state"], string> = { free: "Free", working: "Working", unreachable: "Unreachable", asking: "Asking…" };

function ServerCard({ v, data, slug, now }: { v: ServerView; data: Status; slug: string; now: number }) {
  const quiet = v.jobs.some((j) => j.quietFor !== null);
  const full = !!v.disk?.full;
  const titleId = useId();
  return (
    <section className="srv-card" data-state={v.state} data-alert={quiet || full || undefined} aria-labelledby={titleId}>
      <header className="srv-head">
        <h3 id={titleId} className="srv-name">
          {v.name}
        </h3>
        <span className="srv-state" data-state={v.state}>
          {v.state === "working" && <span className="srv-pulse" aria-hidden />}
          {STATE_WORD[v.state]}
        </span>
        <span className="srv-host">
          {v.host}
          {v.note ? ` · ${v.note}` : ""}
        </span>
      </header>

      {v.state === "unreachable" && (
        <p className="srv-why">
          Not answering: {v.error}.{" "}
          {v.lastSeen ? `Last seen ${clock(v.lastSeen, now)} (${span((now - v.lastSeen) / 1000)} ago).` : "Not seen since the admin started."}
          {v.readAt && v.jobs.length > 0 && " What it was doing then is below."}
        </p>
      )}
      {v.state !== "unreachable" && v.late && v.readAt && (
        <p className="srv-late">Slow to answer: what&apos;s shown was read at {clock(v.readAt, now)}.</p>
      )}
      {v.state === "asking" && <p className="srv-late">Waiting for its first answer…</p>}

      {(v.cpu !== null || v.mem || v.disk) && (
        <div className="srv-meters" data-stale={v.state === "unreachable" || undefined}>
          <Meter label="CPU" percent={v.cpu} text={v.cpu === null ? "–" : `${Math.round(v.cpu)}%`} detail={v.cores ? `${v.cores} cores` : null} />
          <Meter
            label="Memory"
            percent={v.mem ? (v.mem.used / Math.max(1, v.mem.total)) * 100 : null}
            text={v.mem ? `${formatBytes(v.mem.used)} of ${formatBytes(v.mem.total)}` : "–"}
          />
          <Meter
            label="Disk"
            percent={v.disk ? (v.disk.used / Math.max(1, v.disk.total)) * 100 : null}
            text={v.disk ? `${formatBytes(v.disk.used)} of ${formatBytes(v.disk.total)}` : "–"}
            alarm={full ? "almost full" : null}
          />
        </div>
      )}

      {v.jobs.length > 0 ? (
        <ul className="srv-jobs" aria-label={`Running on ${v.name}`} data-stale={v.state === "unreachable" || undefined}>
          {v.jobs.map((j, i) => (
            <li key={j.id ?? `found-${i}`}>
              <RunningJob j={j} server={v.name} data={data} slug={slug} now={now} />
            </li>
          ))}
        </ul>
      ) : (
        v.state === "free" && <p className="srv-idle">Nothing running.</p>
      )}

      {v.recent.length > 0 && <Recent v={v} data={data} slug={slug} now={now} />}
    </section>
  );
}

function Meter({ label, percent, text, detail, alarm }: { label: string; percent: number | null; text: string; detail?: string | null; alarm?: string | null }) {
  const pct = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const level = alarm ? "full" : pct >= 90 ? "high" : pct >= 70 ? "mid" : "low";
  return (
    <div className="srv-meter" data-level={level}>
      <span className="srv-meter-label">{label}</span>
      <span
        className="srv-meter-bar"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent === null ? undefined : Math.round(pct)}
        aria-valuetext={`${text}${alarm ? `, ${alarm}` : ""}`}
      >
        <span style={{ width: `${pct}%` }} />
      </span>
      <span className="srv-meter-text">
        {text}
        {detail ? <span className="srv-muted"> · {detail}</span> : null}
        {alarm && (
          <span className="srv-alarm">
            <AlertTriangle aria-hidden /> {alarm}
          </span>
        )}
      </span>
    </div>
  );
}

function RunningJob({ j, server, data, slug, now }: { j: JobView; server: string; data: Status; slug: string; now: number }) {
  const [more, setMore] = useState(false);
  const p = j.progress;
  const pct = p && p.total ? Math.min(100, (p.done / p.total) * 100) : null;
  const last = j.lines.at(-1);
  return (
    <div className="srv-job" data-quiet={j.quietFor !== null || undefined}>
      <div className="srv-job-what">{j.what}</div>
      {p ? (
        <div className="srv-progress">
          {pct !== null && (
            <span className="srv-progress-bar" role="progressbar" aria-label={`${j.what}: ${p.text}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
              <span style={{ width: `${pct}%` }} />
            </span>
          )}
          <span className="srv-progress-text">
            {p.text}
            {p.etaSeconds !== null && <> · about {span(p.etaSeconds)} left</>}
          </span>
          {p.score && <span className="srv-score">{p.score}</span>}
        </div>
      ) : (
        <div className="srv-muted srv-small">Its log doesn&apos;t say how far it is.</div>
      )}
      <div className="srv-meta">
        <span>
          since {clock(j.startedAt, now)} ({span((now - j.startedAt) / 1000)})
        </span>
        <Agent j={j} server={server} data={data} />
        <Ticket j={j} data={data} slug={slug} />
        {j.cpu !== null && (
          <span className="srv-muted">
            CPU {Math.round(j.cpu)}%{j.rss ? ` · ${formatBytes(j.rss)}` : ""}
          </span>
        )}
      </div>
      {j.quietFor !== null && (
        <p className="srv-quiet" role="status">
          <AlertTriangle aria-hidden /> Its log has said nothing for {span(j.quietFor)}: it may be stuck.
        </p>
      )}
      {last && (
        <div className="srv-lines">
          {more ? (
            <pre className="srv-pre">{j.lines.join("\n")}</pre>
          ) : (
            <p className="srv-last" title={undefined}>
              {last}
            </p>
          )}
          {j.lines.length > 1 && (
            <button type="button" className="srv-link" aria-expanded={more} onClick={() => setMore((m) => !m)}>
              {more ? "fewer lines" : `last ${j.lines.length} lines`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Who started a job: its terminal (a click opens it, its live mark beside it) and model, or "agent unknown". */
function Agent({ j, server, data }: { j: JobView; server: string; data: Status }) {
  const [terms] = useSubject(liveTerminals);
  if (!j.agent) {
    const how = [j.via ? `started ${j.via === "detached" ? "detached (nohup)" : `through ${j.via}`}` : null, j.user ? `as ${j.user}` : null, j.folder ? `in ${j.folder}` : null]
      .filter(Boolean)
      .join(", ");
    return (
      <Tip text={`Started without the servers command, so nothing says which agent or ticket it's for${how ? `: ${how}` : ""}.`}>
        <span tabIndex={0} className="srv-agent srv-unknown">
          agent unknown
        </span>
      </Tip>
    );
  }
  const terminal = j.id ? data.terminals[`${server}/${j.id}`] : undefined;
  const live = terminal ? terms.find((t) => t.name === terminal) : undefined;
  const mark = modelMark(j.agent.kind, j.agent.model);
  const kind = agentKindWords(j.agent.kind);
  const renamed = terminal && terminal !== j.agent.name;
  const tip = [
    `Started by ${j.agent.name}${kind ? ` (${kind}${j.agent.model ? `, ${j.agent.model}` : ""})` : ""}`,
    renamed ? `, its terminal renamed ${terminal} since` : "",
    terminal ? ". Opens its terminal." : j.agent.session ? ". Its terminal is closed." : ".",
  ].join("");
  const body = (
    <>
      {live ? <TermDot status={live.status} /> : null}
      <span className="srv-agent-name">{terminal ?? j.agent.name}</span>
      {mark && (
        <span className="srv-model" data-family={mark.family}>
          {mark.label}
        </span>
      )}
      {!terminal && j.agent.session && <span className="srv-muted">(closed)</span>}
    </>
  );
  return (
    <Tip text={tip}>
      {terminal ? (
        <button type="button" className="srv-agent srv-agent-open" onClick={() => openTerminal(terminal)}>
          {body}
        </button>
      ) : (
        <span tabIndex={0} className="srv-agent">
          {body}
        </span>
      )}
    </Tip>
  );
}

function Ticket({ j, data, slug }: { j: JobView; data: Status; slug: string }) {
  if (j.ticket === null) return j.found ? null : <span className="srv-muted">no ticket</span>;
  const t = data.tickets[j.ticket];
  const project = t?.project ?? j.project ?? slug;
  return (
    <Tip text={t ? `#${j.ticket} · ${t.title} (${t.status.replace("_", " ")})` : `Ticket #${j.ticket}`}>
      <Link href={`/projects/${encodeURIComponent(project)}/tasks?task=${j.ticket}`} className="srv-ticket">
        #{j.ticket}
      </Link>
    </Tip>
  );
}

const ENDED: Record<string, { word: string; icon: typeof Check }> = {
  ok: { word: "Finished", icon: Check },
  failed: { word: "Failed", icon: X },
  stopped: { word: "Stopped", icon: Square },
  lost: { word: "Lost", icon: CircleSlash },
};

function Recent({ v, data, slug, now }: { v: ServerView; data: Status; slug: string; now: number }) {
  const [open, setOpen] = useState(false);
  const failed = v.recent.filter((j) => j.state === "failed" || j.state === "lost").length;
  const listId = useId();
  return (
    <div className="srv-recent">
      <button type="button" className="srv-recent-toggle" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)}>
        <ChevronDown className={open ? "rotate-180" : ""} aria-hidden />
        Recent jobs ({v.recent.length}
        {failed ? `, ${failed} failed` : ""})
      </button>
      {open && (
        <ul id={listId} className="srv-recent-list">
          {v.recent.map((j) => (
            <li key={j.id}>
              <EndedJob j={j} server={v.name} data={data} slug={slug} now={now} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function EndedJob({ j, server, data, slug, now }: { j: JobView; server: string; data: Status; slug: string; now: number }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [why, setWhy] = useState<string | null>(null);
  const e = ENDED[j.state] ?? ENDED.lost;
  const Icon = e.icon;
  const took = j.endedAt ? (j.endedAt - j.startedAt) / 1000 : null;

  const show = async () => {
    if (lines) return setLines(null);
    setState("loading");
    try {
      const q = new URLSearchParams({ server, job: j.id ?? "", lines: "40" });
      const r = await fetch(`${BASE_PATH}/api/projects/${encodeURIComponent(slug)}/servers/log?${q}`, { cache: "no-store" });
      const json = (await r.json().catch(() => null)) as { lines?: string[]; error?: string; missing?: boolean } | null;
      if (!r.ok || !json?.lines) throw new Error(json?.error ?? `the admin answered ${r.status}`);
      setLines(json.lines.length ? json.lines : [json.missing ? "(its log is gone)" : "(its log is empty)"]);
      setState("idle");
    } catch (err) {
      setWhy(err instanceof Error ? err.message : "couldn't read it");
      setState("error");
    }
  };

  return (
    <div className="srv-ended" data-state={j.state}>
      <div className="srv-ended-head">
        <span className="srv-ended-mark" data-state={j.state}>
          <Icon aria-hidden />
          {e.word}
        </span>
        <span className="srv-ended-what">{j.what}</span>
      </div>
      <div className="srv-meta">
        {j.outcome && <span>{j.outcome}</span>}
        {took !== null && <span>took {span(took)}</span>}
        {j.endedAt && <span>ended {clock(j.endedAt, now)}</span>}
        <Agent j={j} server={server} data={data} />
        <Ticket j={j} data={data} slug={slug} />
        {j.id && (
          <button type="button" className="srv-link" aria-expanded={!!lines} onClick={() => void show()} disabled={state === "loading"}>
            {state === "loading" ? "reading…" : lines ? "hide its log" : "last lines of its log"}
          </button>
        )}
      </div>
      {state === "error" && <p className="srv-error-small">{why}</p>}
      {lines && <pre className="srv-pre">{lines.join("\n")}</pre>}
    </div>
  );
}

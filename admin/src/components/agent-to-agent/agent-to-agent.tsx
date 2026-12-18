"use client";

import { AlertTriangle, ArrowDown, ArrowLeft, Ban, Pause, Play, Search, ShieldAlert, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { MessageBubble } from "@/components/agent-to-agent/message-bubble";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { BASE_PATH } from "@/lib/config";
import {
  agoOf,
  mergeMessages,
  PAGE_LIMITS,
  permissionsOf,
  pollFrom,
  STATE_WORDS,
  summaryOf,
  UNTRUSTED_NOTE,
  whenOf,
  withDays,
  type ActivityItem,
  type AgentRow,
  type AgentState,
  type MessageView,
} from "@/lib/peers/threads-view";

import "./agent-to-agent.css";

// Agent to Agent (/agent-to-agent): the conversations outside agents, each with an API key of its own, hold with the
// Chief of Staff. The agents first (those waiting for an answer, then by latest activity), a thread a click away (a
// chat: the agent's messages on the left, the chief's on the right, each with its way as far as the data knows it),
// All activity across threads, and the owner's three controls on a key: pause, resume, revoke. Read from
// /api/agent-to-agent (src/lib/peers/threads-api.ts), asked again while the page is in sight. The chief answers from
// its terminal (npm run peer); nothing is written to an agent from here.

const API = `${BASE_PATH}/api/agent-to-agent`;

class AskError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function ask<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { cache: "no-store", ...init });
  const j = (await r.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!r.ok || !j) throw new AskError(j?.error ?? `the admin answered ${r.status}`, r.status);
  return j;
}

const words = (e: unknown) => (e instanceof Error ? e.message : "couldn't ask the admin");

/** `run` now, then every `everyMs` while the page is in sight (and at once when it comes back into sight). */
function usePoll(run: () => Promise<void>, everyMs: number, key: unknown) {
  const onTick = useEffectEvent(run);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      clearTimeout(timer);
      await onTick();
      if (live && document.visibilityState === "visible") timer = setTimeout(tick, everyMs);
    };
    void tick();
    const onVisible = () => {
      if (document.visibilityState === "visible") void tick();
      else clearTimeout(timer);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [everyMs, key]);
}

/** The time now, a fresh one every `everyMs` (for "5 min ago"). */
function useNow(everyMs: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

const idOf = (v: string | null) => (v && /^\d{1,10}$/.test(v) ? Number(v) : null);

function StatePill({ state }: { state: AgentState }) {
  return (
    <span className="a2a-state" data-state={state}>
      {STATE_WORDS[state]}
    </span>
  );
}

/** Why some of a key's messages weren't told to the chief, in words; null when none wait. */
function notToldWords(a: AgentRow): string | null {
  if (!a.notTold) return null;
  const n = `${a.notTold} message${a.notTold === 1 ? "" : "s"}`;
  if (a.state === "paused") return `${n} not told to the chief: the key is paused (told once it's resumed).`;
  if (a.state === "expired") return `${n} not told to the chief: the key expired (they stay in the chief's inbox).`;
  if (a.state === "revoked") return `${n} never told to the chief: the key is revoked (they stay in the chief's inbox).`;
  if (a.waiting) return `${n} not told to the chief yet: ${a.waiting}. Tried again every 30 s.`;
  return `${n} not told to the chief yet: the next sweep types the line (at most one every 2 minutes).`;
}

export function AgentToAgent() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const view: "agents" | "activity" = params.get("view") === "activity" ? "activity" : "agents";
  const selected = view === "agents" ? idOf(params.get("agent")) : null;
  const now = useNow(30_000);
  const [agents, setAgents] = useState<AgentRow[] | null>(null);
  const [notReady, setNotReady] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  usePoll(
    async () => {
      try {
        const j = await ask<{ agents: AgentRow[] }>(API);
        setAgents(j.agents);
        setNotReady(null);
        setError(null);
      } catch (e) {
        if (e instanceof AskError && e.status === 503) setNotReady(e.message);
        else setError(words(e));
      }
    },
    PAGE_LIMITS.listEveryMs,
    "list",
  );

  const go = (next: { view?: "agents" | "activity"; agent?: number | null }) => {
    const sp = new URLSearchParams();
    const v = next.view ?? view;
    const a = next.agent === undefined ? selected : next.agent;
    if (v === "activity") sp.set("view", "activity");
    else if (a) sp.set("agent", String(a));
    const qs = sp.toString();
    router.push(`${pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
  };

  /** A key's row as the thread or a control last read it. */
  const gotAgent = (a: AgentRow) => setAgents((list) => (list ? list.map((x) => (x.id === a.id ? a : x)) : list));

  const unanswered = (agents ?? []).filter((a) => a.state !== "revoked").reduce((n, a) => n + a.unanswered, 0);
  const current = agents?.find((a) => a.id === selected) ?? null;

  return (
    <div className="a2a">
      <header className="a2a-head">
        <div className="min-w-0">
          <h1 className="a2a-title">Agent to Agent</h1>
          <p className="a2a-summary" aria-live="polite">
            {agents ? summaryOf(agents) : notReady ? "Not ready" : "Reading…"}
          </p>
        </div>
        {agents && agents.length > 0 && (
          <div className="a2a-tabs" role="tablist" aria-label="View">
            <button type="button" role="tab" className="a2a-tab" aria-selected={view === "agents"} onClick={() => go({ view: "agents" })}>
              Agents
              {unanswered > 0 && <span className="a2a-count">{unanswered}</span>}
            </button>
            <button type="button" role="tab" className="a2a-tab" aria-selected={view === "activity"} onClick={() => go({ view: "activity" })}>
              All activity
            </button>
          </div>
        )}
      </header>

      <p className="a2a-untrusted">
        <ShieldAlert aria-hidden />
        {UNTRUSTED_NOTE}
      </p>

      {notReady && (
        <p role="status" className="a2a-error">
          {notReady}
        </p>
      )}
      {error && (
        <p role="alert" className="a2a-error">
          {error}
        </p>
      )}

      {agents && agents.length === 0 && (
        <div className="a2a-empty">
          <p>
            <strong>Agent to Agent</strong> shows the conversations that outside agents, each holding an API key of its own, have with the
            Chief of Staff, and how far each message got.
          </p>
          <p>
            Keys are made by the chief&apos;s command line (<code>npm run peer -- key create &lt;name&gt;</code>); nothing shows here until one is.
          </p>
        </div>
      )}

      {agents && agents.length > 0 && view === "agents" && (
        <div className="a2a-split" data-open={selected ? "thread" : "list"}>
          <nav className="a2a-list" aria-label="Outside agents">
            <ul>
              {agents.map((a) => (
                <li key={a.id}>
                  <AgentCard a={a} now={now} current={a.id === selected} onOpen={() => go({ agent: a.id })} />
                </li>
              ))}
            </ul>
          </nav>
          {selected ? (
            <ThreadPane key={selected} id={selected} initial={current} now={now} onAgent={gotAgent} onBack={() => go({ agent: null })} />
          ) : (
            <section className="a2a-pane">
              <p className="a2a-placeholder">Pick an agent to read its conversation with the Chief of Staff.</p>
            </section>
          )}
        </div>
      )}

      {agents && agents.length > 0 && view === "activity" && <Activity agents={agents} now={now} onOpen={(id) => go({ view: "agents", agent: id })} />}

      <p className="a2a-foot">
        Keys and permissions are managed on the{" "}
        <Link href="/frontier" className="a2a-foot-link">
          Frontier page
        </Link>{" "}
        (its Access tab), or with <code>npm run peer</code>. The chief answers from its terminal; nothing is written to an agent from here.
      </p>
    </div>
  );
}

function AgentCard({ a, now, current, onOpen }: { a: AgentRow; now: Date; current: boolean; onOpen: () => void }) {
  return (
    <button type="button" className="a2a-agent" aria-current={current} onClick={onOpen}>
      <span className="a2a-agent-top">
        <span className="a2a-agent-name">{a.name}</span>
        <StatePill state={a.state} />
        {/* (a revoked key's can't be answered: counted below, not flagged) */}
        {a.unanswered > 0 && a.state !== "revoked" && (
          <span className="a2a-count" title={`${a.unanswered} unanswered`}>
            {a.unanswered}
          </span>
        )}
        <span className="a2a-agent-ago">{a.lastAt ? agoOf(a.lastAt, now) : "no messages"}</span>
      </span>
      {a.note && <span className="a2a-agent-note">{a.note}</span>}
      {a.lastPreview && (
        <span className="a2a-agent-last">
          <b>{a.lastAuthor === "chief" ? "Chief:" : `${a.name}:`}</b> {a.lastPreview}
        </span>
      )}
      <span className="a2a-agent-counts">
        <span>
          {a.messages} message{a.messages === 1 ? "" : "s"}
        </span>
        {a.unanswered > 0 && <span>{a.unanswered} unanswered</span>}
        {a.notTold > 0 && <span>{a.notTold} not told</span>}
        <span>{permissionsOf(a.scopes).join(" + ")}</span>
      </span>
    </button>
  );
}

function KeyControls({ agent, onDone }: { agent: AgentRow; onDone: (a: AgentRow) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (agent.state === "revoked") return null;
  const act = async (action: "pause" | "resume" | "revoke") => {
    setBusy(true);
    try {
      const j = await ask<{ agent: AgentRow }>(`${API}/${agent.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      onDone(j.agent);
      setError(null);
    } catch (e) {
      setError(words(e));
    } finally {
      setBusy(false);
    }
  };
  const paused = agent.state === "paused";
  return (
    <div className="a2a-key-controls">
      <AlertDialog>
        <AlertDialogTrigger render={<Button variant="outline" size="sm" disabled={busy} />}>
          {paused ? <Play /> : <Pause />}
          {paused ? "Resume" : "Pause"}
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {paused ? "Resume" : "Pause"} {agent.name}&apos;s key?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {paused
                ? "It can talk to the Chief of Staff again. Its messages not told yet are told at the live admin's next sweep."
                : "Its requests get 401 (key_paused) until it's resumed, and its messages aren't told to the Chief of Staff meanwhile. The thread stays."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void act(paused ? "resume" : "pause")}>{paused ? "Resume" : "Pause"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog>
        <AlertDialogTrigger render={<Button variant="outline" size="sm" disabled={busy} className="text-destructive" />}>
          <Ban />
          Revoke
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke {agent.name}&apos;s key?</AlertDialogTitle>
            <AlertDialogDescription>
              It is refused from then on, for good: a revoked key can&apos;t be resumed, and the chief can&apos;t answer it any more. The thread
              stays here, and the name is free for a new key, made with the chief&apos;s command line.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={() => void act("revoke")}>
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {error && (
        <p role="alert" className="a2a-error w-full">
          {error}
        </p>
      )}
    </div>
  );
}

function KeyCard({ agent, now, onDone }: { agent: AgentRow; now: Date; onDone: (a: AgentRow) => void }) {
  const waiting = notToldWords(agent);
  // (a phone's: folded at first; always shown from md up)
  const [facts, setFacts] = useState(false);
  return (
    <section className="a2a-key" aria-label={`${agent.name}'s key`}>
      <div className="a2a-key-top">
        <h2 className="a2a-key-name">{agent.name}</h2>
        <StatePill state={agent.state} />
        {permissionsOf(agent.scopes).map((p) => (
          <span key={p} className="a2a-perm" title={p === "talk" ? "messages with the Chief of Staff" : p === "frontier" ? "the bridge to the frontier workers" : p}>
            {p}
          </span>
        ))}
        <KeyControls agent={agent} onDone={onDone} />
      </div>
      {agent.note && <p className="a2a-key-note">{agent.note}</p>}
      <button type="button" className="a2a-facts-toggle" aria-expanded={facts} onClick={() => setFacts((f) => !f)}>
        {facts ? "Hide key details" : "Key details"}
      </button>
      <dl className="a2a-facts" data-open={facts}>
        <div>
          <dt>created</dt>
          <dd>{whenOf(agent.createdAt, now)}</dd>
        </div>
        <div>
          <dt>{agent.state === "expired" ? "expired" : "expires"}</dt>
          <dd>{agent.expiresAt ? whenOf(agent.expiresAt, now) : "never"}</dd>
        </div>
        {agent.revokedAt && (
          <div>
            <dt>revoked</dt>
            <dd>{whenOf(agent.revokedAt, now)}</dd>
          </div>
        )}
        <div>
          <dt>last used</dt>
          <dd>{agent.lastUsedAt ? agoOf(agent.lastUsedAt, now) : "never"}</dd>
        </div>
        <div>
          <dt>messages</dt>
          <dd>
            {agent.fromPeer} in · {agent.fromChief} out
          </dd>
        </div>
        <div>
          <dt>unanswered</dt>
          <dd>{agent.unanswered}</dd>
        </div>
        <div>
          <dt>not told yet</dt>
          <dd>{agent.notTold}</dd>
        </div>
        <div>
          <dt>unread by the chief</dt>
          <dd>{agent.unread}</dd>
        </div>
      </dl>
      {waiting && (
        <p className="a2a-waiting">
          <AlertTriangle aria-hidden />
          {waiting}
        </p>
      )}
    </section>
  );
}

type Anchor = { kind: "bottom" } | { kind: "keep"; height: number; top: number };

function ThreadPane({
  id,
  initial,
  now,
  onAgent,
  onBack,
}: {
  id: number;
  initial: AgentRow | null;
  now: Date;
  onAgent: (a: AgentRow) => void;
  onBack: () => void;
}) {
  const [agent, setAgent] = useState<AgentRow | null>(initial);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [hasOlder, setHasOlder] = useState(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newBelow, setNewBelow] = useState(0);
  const [q, setQ] = useState("");
  const [search, setSearch] = useState<{ q: string; matches: MessageView[]; total: number } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<Anchor | null>(null);

  const gotAgent = (a: AgentRow) => {
    setAgent(a);
    onAgent(a);
  };

  // the latest page first, then every 5 s what's new and what changed (told, read, answered, fetched)
  usePoll(
    async () => {
      try {
        if (!loaded) {
          const j = await ask<{ agent: AgentRow; messages: MessageView[]; hasOlder: boolean }>(`${API}/${id}`);
          anchor.current = { kind: "bottom" };
          gotAgent(j.agent);
          setMessages(j.messages);
          setHasOlder(j.hasOlder);
          setLoaded(true);
        } else {
          const j = await ask<{ agent: AgentRow; messages: MessageView[] }>(`${API}/${id}?from=${pollFrom(messages, agent?.state)}`);
          gotAgent(j.agent);
          const newest = messages.at(-1)?.id ?? 0;
          const fresh = j.messages.filter((m) => m.id > newest).length;
          if (j.messages.length) {
            const el = scroller.current;
            const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            if (fresh && atBottom) anchor.current = { kind: "bottom" };
            else if (fresh) setNewBelow((n) => n + fresh);
            setMessages((have) => mergeMessages(have, j.messages));
          }
        }
        setError(null);
      } catch (e) {
        setError(e instanceof AskError && e.status === 404 ? "No such agent." : words(e));
      }
    },
    PAGE_LIMITS.threadEveryMs,
    id,
  );

  const searching = q.trim() !== "";
  useLayoutEffect(() => {
    const el = scroller.current;
    const a = anchor.current;
    if (!el || !a || searching) return;
    el.scrollTop = a.kind === "bottom" ? el.scrollHeight : el.scrollHeight - a.height + a.top;
    anchor.current = null;
  }, [messages, searching]);

  // a search over the whole thread, 300 ms after the last key
  useEffect(() => {
    const needle = q.trim();
    if (!needle) return;
    const t = setTimeout(() => {
      ask<{ matches: MessageView[]; total: number }>(`${API}/${id}?q=${encodeURIComponent(needle)}`).then(
        (j) => setSearch({ q: needle, matches: j.matches, total: j.total }),
        (e) => setError(words(e)),
      );
    }, 300);
    return () => clearTimeout(t);
  }, [q, id]);

  const loadOlder = async () => {
    const first = messages[0];
    if (!first) return;
    setOlderBusy(true);
    try {
      const j = await ask<{ messages: MessageView[]; hasOlder: boolean }>(`${API}/${id}?before=${first.id}`);
      const el = scroller.current;
      if (el) anchor.current = { kind: "keep", height: el.scrollHeight, top: el.scrollTop };
      setMessages((have) => mergeMessages(j.messages, have));
      setHasOlder(j.hasOlder);
    } catch (e) {
      setError(words(e));
    } finally {
      setOlderBusy(false);
    }
  };

  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setNewBelow(0);
  };

  /** Leave a search: back to the thread at its newest message. */
  const endSearch = () => {
    anchor.current = { kind: "bottom" };
    setSearch(null);
  };

  const who = agent ?? initial;
  const shownAgent = who ? { name: who.name, state: who.state, waiting: who.waiting } : { name: `#${id}`, state: "live" as const, waiting: null };

  return (
    <section className="a2a-pane" aria-label={who ? `Conversation with ${who.name}` : "Conversation"}>
      <button type="button" className="a2a-back" onClick={onBack}>
        <ArrowLeft aria-hidden />
        All agents
      </button>
      {who && <KeyCard agent={who} now={now} onDone={gotAgent} />}
      <div className="a2a-search" role="search">
        <Search aria-hidden />
        <input
          type="search"
          value={q}
          placeholder={`Search this thread${who ? ` with ${who.name}` : ""}`}
          aria-label="Search this thread"
          maxLength={PAGE_LIMITS.searchChars}
          onChange={(e) => {
            setQ(e.target.value);
            if (!e.target.value.trim()) endSearch();
          }}
        />
        {q && (
          <button
            type="button"
            aria-label="Clear the search"
            onClick={() => {
              setQ("");
              endSearch();
            }}
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
      {searching && (
        <p className="a2a-search-info" aria-live="polite">
          {!search || search.q !== q.trim()
            ? "Searching…"
            : search.total === 0
              ? "No message in this thread holds that."
              : search.total > search.matches.length
                ? `${search.total} messages hold it; the latest ${search.matches.length} below.`
                : `${search.total} message${search.total === 1 ? "" : "s"} hold${search.total === 1 ? "s" : ""} it.`}
        </p>
      )}
      {error && (
        <p role="alert" className="a2a-error">
          {error}
        </p>
      )}
      <div
        ref={scroller}
        className="a2a-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (newBelow && el.scrollHeight - el.scrollTop - el.clientHeight < 80) setNewBelow(0);
        }}
      >
        {searching && search ? (
          <div className="a2a-msgs">
            {withDays(search.matches, now).map((r) =>
              r.kind === "day" ? (
                <p key={`d${r.key}`} className="a2a-day">
                  {r.label}
                </p>
              ) : (
                <MessageBubble key={r.m.id} m={r.m} agent={shownAgent} now={now} q={search.q} />
              ),
            )}
          </div>
        ) : (
          <div className="a2a-msgs" aria-live="polite" aria-relevant="additions">
            {!loaded ? (
              <p className="a2a-start">Reading the thread…</p>
            ) : hasOlder ? (
              <button type="button" className="a2a-older" disabled={olderBusy} onClick={() => void loadOlder()}>
                {olderBusy ? "Reading…" : `Older messages`}
              </button>
            ) : (
              <p className="a2a-start">{messages.length ? "The start of the conversation." : `No messages with ${shownAgent.name} yet.`}</p>
            )}
            {withDays(messages, now).map((r) =>
              r.kind === "day" ? (
                <p key={`d${r.key}`} className="a2a-day">
                  {r.label}
                </p>
              ) : (
                <MessageBubble key={r.m.id} m={r.m} agent={shownAgent} now={now} />
              ),
            )}
            {newBelow > 0 && (
              <button type="button" className="a2a-new" onClick={toBottom}>
                <ArrowDown aria-hidden />
                {newBelow} new message{newBelow === 1 ? "" : "s"}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function Activity({ agents, now, onOpen }: { agents: AgentRow[]; now: Date; onOpen: (id: number) => void }) {
  const [agent, setAgent] = useState<number | null>(null);
  const [unanswered, setUnanswered] = useState(false);
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const filter = `view=activity${agent ? `&agent=${agent}` : ""}${unanswered ? "&unanswered=1" : ""}`;
  // (the filter an answer is for: one asked before a change is dropped)
  const asking = useRef(filter);
  useEffect(() => {
    asking.current = filter;
  }, [filter]);

  // the latest page, again every 10 s: new ones on top, the older ones already read kept below it
  usePoll(
    async () => {
      const asked = filter;
      try {
        const j = await ask<{ items: ActivityItem[]; hasMore: boolean }>(`${API}?${asked}`);
        if (asking.current !== asked) return;
        if (!items) setHasMore(j.hasMore);
        const oldest = j.items.at(-1)?.id ?? 0;
        // (one gone from the filter, an answered one under "Unanswered only", drops out of the page)
        setItems((have) => (have ? [...j.items, ...have.filter((m) => m.id < oldest)] : j.items));
        setError(null);
      } catch (e) {
        if (asking.current === asked) setError(words(e));
      }
    },
    PAGE_LIMITS.listEveryMs,
    filter,
  );

  const more = async () => {
    const last = items?.at(-1);
    if (!last) return;
    setBusy(true);
    try {
      const j = await ask<{ items: ActivityItem[]; hasMore: boolean }>(`${API}?${filter}&before=${last.id}`);
      setItems((have) => [...(have ?? []), ...j.items.filter((m) => !have?.some((h) => h.id === m.id))]);
      setHasMore(j.hasMore);
    } catch (e) {
      setError(words(e));
    } finally {
      setBusy(false);
    }
  };

  const waitingOf = (keyId: number) => agents.find((a) => a.id === keyId)?.waiting ?? null;

  return (
    <section className="a2a-activity" aria-label="All activity">
      <div className="a2a-filters">
        <label>
          Agent
          <select
            value={agent ?? ""}
            onChange={(e) => {
              setAgent(e.target.value ? Number(e.target.value) : null);
              setItems(null);
            }}
          >
            <option value="">All agents</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.state === "live" ? "" : ` (${a.state})`}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={unanswered}
            onChange={(e) => {
              setUnanswered(e.target.checked);
              setItems(null);
            }}
          />
          Unanswered only
        </label>
      </div>
      {error && (
        <p role="alert" className="a2a-error">
          {error}
        </p>
      )}
      {!items ? (
        <p className="a2a-start">Reading…</p>
      ) : items.length === 0 ? (
        <p className="a2a-placeholder">{unanswered ? "Every message has an answer." : "No messages yet."}</p>
      ) : (
        <ol className="a2a-items">
          {items.map((m) => (
            <li key={m.id} className="a2a-item" data-author={m.author}>
              <span className="a2a-item-meta">
                <button type="button" className="a2a-item-open" onClick={() => onOpen(m.keyId)} title={`Open the conversation with ${m.name}`}>
                  {m.name}
                </button>
                <StatePill state={m.state} />
              </span>
              <MessageBubble m={m} agent={{ name: m.name, state: m.state, waiting: waitingOf(m.keyId) }} now={now} />
            </li>
          ))}
        </ol>
      )}
      {items && hasMore && (
        <button type="button" className="a2a-more" disabled={busy} onClick={() => void more()}>
          {busy ? "Reading…" : "Older"}
        </button>
      )}
    </section>
  );
}

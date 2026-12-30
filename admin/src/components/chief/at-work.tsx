"use client";

import { ChevronDown, ChevronRight, SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { MessageView } from "@/lib/chief/chat-api";
import { atWork, foldWords, headWords, leadOf, mergeWork, workPollMs, WORK_SHOWN, type WorkBlock, type WorkData, type WorkStep } from "@/lib/chief/at-work-core";
import { openTerminal } from "@/store/terminals";

import { call, errorOf } from "./chat-client";
import "./chief-chat.css";

/**
 * The "at work" block under a person's message (the owner, 2026-12-30: "What if we were showing the terminal stream
 * under my question when it is working so that I don't have to open it in a separate window … I'm blind while the cos
 * is working"; agreed instead of the raw terminal: at-work-core.ts has the scope and the words). While the chief works
 * on the message, under it, in place of its "read by the chief" pill: "Working · 3 min · running a command" and the
 * last 6 lines of what it did (its words' first line, each command's description, the files it edits with +/− counts,
 * its other calls in a line, "failed"), newest at the bottom; "Show all" for the rest, "Open terminal" for its
 * terminal window (from General, General closes first: the window is under the dialog). Told but not taken up yet:
 * "Waiting · the chief is busy with something else: …". Its reply posted: one line, "worked 6 min · 23 commands",
 * that opens again; its turn ended with none: "… · no reply yet". Two at work in one stream: the latest open, the
 * earlier a line ("also on a later message"), so the same lines never show twice. React text only: every line was
 * masked on the server.
 *
 * Asked (GET /api/chief/at-work, at-work-api.ts) only while the stream is shown (General open, or the thread) and the
 * tab visible, after the window's load, and only when one of its messages was told to the chief: every 2.5 s while a
 * block is at work or a message told has none yet; else once when what was told changes (a new message told, a reply
 * posted), and when a fold is opened whose lines weren't read; each time only what changed since the last (a cursor).
 * The chief's steps not readable (Codex, no session): no block, the pills as before, asked again every 15 s while a
 * message waits for its reply.
 */

/** What a message list needs to show the blocks: its stream, whether it is on screen, the chief's terminal. */
export type WorkFeed = {
  stream: "main" | number;
  shown: boolean;
  chief: string | null;
  /** before the terminal window opens (General closes: the window is under the dialog) */
  onTerminal?: () => void;
  /** the chat read again (a reply posted: it shows at once) */
  reload?: () => void;
};

type Held = { b: WorkBlock; steps: WorkStep[] | null; epoch: string | null };
const UNKNOWN_MS = 15_000;

const epochOf = (cursor: string | null) => cursor?.split(".")[0] ?? null;

/** The blocks of a stream's messages, kept up to date while the stream is shown (see above). */
export function useAtWork(feed: WorkFeed | undefined, messages: readonly MessageView[]) {
  const [held, setHeld] = useState<ReadonlyMap<number, Held>>(new Map());
  const [error, setError] = useState<string | null>(null);
  // (folds the person opened, and the blocks shown whole: kept for this list while it is mounted)
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());
  const [whole, setWhole] = useState<ReadonlySet<number>>(new Set());
  const told = useMemo(() => messages.filter((m) => m.author === "user" && (m.delivery === "told" || m.delivery === "read")).map((m) => m.id), [messages]);
  // (what was told in the stream, and where each stands: a change asks at once)
  const sig = useMemo(() => messages.filter((m) => m.author === "user" && m.delivery && m.delivery !== "sent").map((m) => `${m.id}:${m.delivery}`).join(","), [messages]);
  // (the server's time at the last answer: the header's minutes, whatever this browser's clock says)
  const [at, setAt] = useState(0);
  const live = useRef({ held: held as ReadonlyMap<number, Held>, cursor: null as string | null, told, opened: opened as ReadonlySet<number>, known: true });
  const kick = useRef<() => void>(() => {});
  const stream = feed?.stream ?? null;
  const shown = !!feed?.shown;
  const reload = feed?.reload;
  const reloadRef = useRef(reload);
  useEffect(() => {
    live.current.told = told;
    live.current.opened = opened;
    reloadRef.current = reload;
  });

  useEffect(() => {
    if (stream === null || !shown || !sig) return;
    let active = true;
    let busy = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      again = false;
      const L = live.current;
      const want = [...L.opened].filter((id) => {
        const h = L.held.get(id);
        return h && !atWork(h.b) && !h.steps;
      });
      const r = await call(`/api/chief/at-work?stream=${stream}${L.cursor ? `&since=${encodeURIComponent(L.cursor)}` : ""}${want.length ? `&open=${want.join(",")}` : ""}`, "GET");
      busy = false;
      if (!active) return;
      if (!r.ok) {
        setError(errorOf(r));
        timer = setTimeout(run, UNKNOWN_MS);
        return;
      }
      const d = r.json as unknown as WorkData;
      const epoch = epochOf(d.cursor);
      const next = new Map<number, Held>();
      let replied = false;
      for (const v of d.blocks) {
        const { lines, full, ...b } = v;
        const had = L.held.get(b.id);
        // (steps of another parse: kept only for a block done, whose list is whole and never merged into again)
        let steps = had && (had.epoch === epoch || had.b.state === "done") ? had.steps : null;
        if (lines) steps = mergeWork(full ? null : steps, v, !!full || d.reset);
        // (at work no more, its last steps not sent: read whole when it's opened)
        else if (had && atWork(had.b)) steps = null;
        if (had && atWork(had.b) && b.state === "done") replied = true;
        const same = had && had.steps === steps && JSON.stringify(had.b) === JSON.stringify(b);
        next.set(b.id, same ? had : { b, steps, epoch: lines ? epoch : (had?.epoch ?? epoch) });
      }
      live.current = { ...live.current, held: next, cursor: d.cursor, known: d.known };
      setHeld(next);
      setAt(Date.parse(d.now) || 0);
      setError(null);
      // (a reply posted while it was watched: the chat read at once, so the reply shows with its fold)
      if (replied) reloadRef.current?.();
      const pace = d.known ? workPollMs([...next.values()].map((h) => h.b), L.told) : L.told.length ? UNKNOWN_MS : null;
      const missing = [...L.opened].some((id) => {
        const h = next.get(id);
        return h && !atWork(h.b) && !h.steps && !want.includes(id);
      });
      if (again || missing) timer = setTimeout(run, 0);
      else if (pace) timer = setTimeout(run, pace);
    };
    kick.current = () => void run();
    // (never in the page's first load: once the window has loaded)
    const start = () => {
      timer = setTimeout(run, 150);
    };
    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
    const back = () => {
      if (document.visibilityState === "visible") void run();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      active = false;
      clearTimeout(timer);
      kick.current = () => {};
      window.removeEventListener("load", start);
      document.removeEventListener("visibilitychange", back);
    };
  }, [stream, shown, sig]);

  const toggle = useCallback((id: number) => {
    setOpened((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      live.current.opened = n;
      return n;
    });
    // (a fold opened whose lines weren't read: asked now)
    const h = live.current.held.get(id);
    if (h && !atWork(h.b) && !h.steps) setTimeout(() => kick.current(), 0);
  }, []);
  const toggleWhole = useCallback((id: number) => {
    setWhole((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  }, []);

  const lead = useMemo(() => leadOf([...held.values()].map((h) => h.b)), [held]);
  return { held, lead, opened, whole, toggle, toggleWhole, error, at };
}

export type AtWork = ReturnType<typeof useAtWork>;

/** A message's block, or nothing (none, or not read yet). */
export function workFor(w: AtWork | null, id: number, feed: WorkFeed | undefined): { node: ReactNode; live: boolean } | null {
  const h = w?.held.get(id);
  if (!w || !h || !feed) return null;
  return {
    live: atWork(h.b),
    node: <AtWorkBlock h={h} now={w.at} lead={w.lead === id} open={w.opened.has(id)} whole={w.whole.has(id)} onToggle={w.toggle} onWhole={w.toggleWhole} chief={feed.chief} onTerminal={feed.onTerminal} />,
  };
}

type BlockProps = {
  h: Held;
  /** the server's time at the last answer */
  now: number;
  /** the stream's latest block at work: open by itself */
  lead: boolean;
  open: boolean;
  whole: boolean;
  onToggle: (id: number) => void;
  onWhole: (id: number) => void;
  chief: string | null;
  onTerminal?: () => void;
};

function AtWorkBlock({ h, now, lead, open, whole, onToggle, onWhole, chief, onTerminal }: BlockProps) {
  const { b, steps } = h;
  const busy = atWork(b);
  const expanded = b.state === "waiting" || (busy ? lead || open : open);
  const id = `chf-aw-${b.id}`;
  const head = headWords(b, now);
  const words = busy ? head.join(" · ") : foldWords(b, now);
  const box = useRef<HTMLElement>(null);
  const reveal = useRef(false);
  // (opened by a click: brought into sight once its lines are there, the last message's below the stream's edge else)
  useEffect(() => {
    if (!reveal.current || !expanded || !steps) return;
    reveal.current = false;
    box.current?.scrollIntoView({ block: "nearest" });
  }, [expanded, steps]);
  if (!expanded)
    return (
      <button
        type="button"
        className="chf-aw-fold"
        data-state={b.state}
        aria-expanded={false}
        aria-controls={id}
        onClick={() => {
          reveal.current = true;
          onToggle(b.id);
        }}
        data-testid="at-work-fold"
      >
        {busy ? <span className="chf-spin" aria-hidden /> : <ChevronRight aria-hidden />}
        <span className="chf-aw-fold-words">{busy ? `${words} · also on a later message` : words}</span>
      </button>
    );
  const list = steps ?? null;
  const shownSteps = list ? (whole ? list : list.slice(-WORK_SHOWN)) : null;
  // (the cursor on its latest call not answered yet, while at work)
  const pending = busy ? list?.findLast((s) => s.state === "run")?.n : undefined;
  return (
    <section ref={box} className="chf-aw" id={id} data-state={b.state} aria-label={busy ? "What the chief is doing on this message" : "What the chief did on this message"} aria-live="off" data-testid="at-work">
      <div className="chf-aw-head">
        {busy && (lead || b.state === "waiting") ? (
          <span className="chf-spin" aria-hidden />
        ) : (
          <button type="button" className="chf-aw-toggle" aria-expanded aria-controls={id} onClick={() => onToggle(b.id)} aria-label="Fold">
            <ChevronDown aria-hidden />
          </button>
        )}
        <span className="chf-aw-title">
          {busy ? (
            <>
              <strong>{head[0]}</strong>
              {head.slice(1).map((w) => ` · ${w}`).join("")}
            </>
          ) : (
            words
          )}
        </span>
      </div>
      {b.state !== "waiting" &&
        (shownSteps === null ? (
          <p className="chf-aw-quiet">Reading…</p>
        ) : (
          <>
            {(whole || list!.length <= WORK_SHOWN) && b.partial && <p className="chf-aw-quiet">… its earlier steps weren&apos;t read</p>}
            {whole && b.steps > list!.length && !b.partial && <p className="chf-aw-quiet">… {b.steps - list!.length} earlier steps not kept</p>}
            {shownSteps.length ? (
              <ol className="chf-aw-lines">
                {shownSteps.map((s) => (
                  <WorkLine key={s.n} s={s} running={s.n === pending} />
                ))}
              </ol>
            ) : (
              <p className="chf-aw-quiet">{busy ? "Starting…" : "Nothing it did was read."}</p>
            )}
          </>
        ))}
      <div className="chf-aw-foot">
        {list && list.length > WORK_SHOWN && (
          <button type="button" className="chf-aw-act" aria-expanded={whole} onClick={() => onWhole(b.id)}>
            {whole ? `Show the last ${WORK_SHOWN}` : `Show all ${list.length}`}
          </button>
        )}
        {chief && (
          <button
            type="button"
            className="chf-aw-act"
            onClick={() => {
              onTerminal?.();
              openTerminal(chief);
            }}
            title={`Open "${chief}" in the terminal dock`}
          >
            <SquareTerminal aria-hidden /> Open terminal
          </button>
        )}
      </div>
    </section>
  );
}

const SYM: Record<WorkStep["kind"], string> = { cmd: "$", edit: "✎", look: "·", agent: "↳", say: "›", mark: "—" };

/** One step in a line: text only, never HTML. */
function WorkLine({ s, running }: { s: WorkStep; running: boolean }) {
  return (
    <li className="chf-aw-line" data-kind={s.kind} data-state={s.state}>
      <span className="chf-aw-sym" aria-hidden>
        {SYM[s.kind]}
      </span>
      <span className="chf-aw-text">{s.code ? <code>{s.text.replace(/^\$ /, "")}</code> : s.text}</span>
      {s.plus || s.minus ? (
        <span className="chf-aw-diff">
          <span data-sign="plus">+{s.plus ?? 0}</span> <span data-sign="minus">−{s.minus ?? 0}</span>
        </span>
      ) : null}
      {s.bg && <span className="chf-aw-tag">in the background</span>}
      {running && <span className="chf-aw-run" role="img" aria-label="running" />}
      {s.state === "fail" && <span className="chf-aw-failed">failed</span>}
    </li>
  );
}

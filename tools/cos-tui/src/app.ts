// The chief of staff's terminal: its conversation in the middle, its team alive on the right, what waits for you
// pinned above the composer, the Spiridush wisp at the top left showing how the chief of staff is. One `view` draws
// the whole screen from the source's snapshot and this file's state; `keys` takes what no focused part took.
// createCosApp returns what runApp (or createTestApp) needs.

import {
  center,
  createMarkdown,
  Dialog,
  drawSparkline,
  fill,
  type Frame,
  Input,
  type Key,
  surfaceOf,
  matchesShortcut,
  type Rect,
  type Span,
  text,
  Textarea,
  truncate,
  widthOf,
  wrap,
} from "tui";

import { clean } from "./clean.ts";
import { keepPick, tabIndexes } from "./focus.ts";
import { ago, duration, gb, stopwatch, tokens } from "./format.ts";
import { guard } from "./guard.ts";
import { createInk, createRetone, type Ink, themeOf } from "./ink.ts";
import { type Layout, layoutFor, stackFor } from "./layout.ts";
import type { AgentStory, Snapshot, Source, Ticket } from "./model.ts";
import { chiefMood } from "./moods.ts";
import { Pane } from "./pane.ts";
import { answeredBy, answerPrefix, type Kept, markAnswered, openQuestions, type Question, questionId, trackQuestions } from "./questions.ts";
import { conversationRows, type Row, type RowCache, whoOf } from "./rows.ts";
import { barCells, boxRows, pct } from "./stats.ts";
import { HISTORY_MAX, memoryStore, type Store } from "./store.ts";
import { agentMark, finished, isLive, liveTree } from "./team.ts";
import { mix, paletteFor, type Palette, type ThemeChoice } from "./theme.ts";
import { clock, shortZone, type Zone } from "./tz.ts";
import { createWisp, fit as wispFit, type Mood } from "./wisp.ts";

export type AppConfig = {
  source: Source;
  now?: () => number;
  theme?: ThemeChoice;
  /** false: reduced motion, nothing moves */
  motion?: boolean;
  mouse?: boolean;
  /** a bell when something new waits for you */
  bell?: boolean;
  store?: Store | null;
  /** false (tests): no timers; the clock moves when the test says */
  timers?: boolean;
  /** raw writes to the terminal, for its title and the bell; none in tests */
  write?: ((s: string) => void) | null;
  onQuit?: () => void;
  /** the zone wall-clock times are shown in, read again now and then (tz.ts createZoneKeeper); UTC when not given */
  zone?: { get(): Zone; refresh?(now: number): Promise<boolean> };
  /** false: no wisp (tests that count rows) */
  wisp?: boolean;
  /** how this app was started, for the hint that says how to leave and come back */
  again?: string;
  /** the name the questions it asked are kept under between runs (one per chief of staff followed); without it they
   *  are kept for this run only (the demo, fixtures, tests) */
  questionsKey?: string | null;
};

type Focus = "composer" | "asks" | "chat" | "team" | "tickets" | "search" | "palette" | "";

/** What waits for an answer before a message goes: a word meaning "close this app", or a risky slash command. */
type Confirm = { kind: "leave"; text: string } | { kind: "risky"; text: string; command: string; does: string; close: boolean };

/** Each mood of the wisp as a colour of the palette: the text's when calm, the accent at work, amber, red. */
const moodColor = (p: Palette, m: Mood) => (m === "busy" ? p.accent : m === "attentive" || m === "strained" ? p.warn : m === "worried" ? p.bad : p.strong);
type Tab = "chat" | "team" | "asks";
type Command = { id: string; label: string; hint?: string; run: () => void };

const SPIN_MS = 260;

/** The part that has the keyboard, as the footer names it. */
const PART_NAMES: Partial<Record<Focus, string>> = { composer: "composer", asks: "questions", chat: "conversation", team: "team", tickets: "tickets", search: "search" };

/** Each part's keys, for the footer: the ones it takes, then how to move on and how to leave. */
const HINTS: Record<string, string> = {
  composer: "↵ send · esc out of the composer · tab next part · ^k commands · ? keys · ^c ^c close",
  asks: "↑↓ pick · ↵ answer · x dismiss · tab next part · ? keys · q close",
  chat: "↑↓ scroll · o open a note · / search · t steps · ↵ write · tab next part · ? keys · q close",
  team: "↑↓ pick · ↵ its story · f all finished · tab next part · ? keys · q close",
  story: "↑↓ scroll · b its brief · esc back to the team · ? keys · q close",
  tickets: "↑↓ pick · ↵ write about it · tab next part · ? keys · q close",
  search: "type to search · ↵ next · ↑ previous · esc close the search",
};
const NARROW_HINTS: Record<string, string> = {
  composer: "↵ send · esc out · ^c ^c close · ^k",
  asks: "↑↓ pick · ↵ answer · x dismiss · q close",
  chat: "↑↓ scroll · o open · / search · ↵ write · q close",
  team: "↑↓ pick · ↵ story · esc back · q close",
  story: "↑↓ scroll · b brief · esc back · q close",
  tickets: "↑↓ pick · ↵ write about it · q close",
  search: "type to search · ↵ next · esc close",
};

/** Esc, and Esc pressed twice quickly, which the terminal's bytes can't tell from Alt+Esc. */
const isEscape = (key: Key) => key.name === "escape" && !key.ctrl && !key.shift;

export function createCosApp(cfg: AppConfig) {
  const source = cfg.source;
  const now = cfg.now ?? Date.now;
  const store = cfg.store ?? memoryStore();
  const saved = store.load();
  const state = {
    theme: (cfg.theme ?? saved.theme ?? "auto") as ThemeChoice,
    motion: cfg.motion ?? saved.motion ?? true,
    mouse: cfg.mouse ?? saved.mouse ?? true,
    showSteps: saved.showSteps ?? false,
    showEvents: saved.showEvents ?? true,
    history: [...saved.history],
    /** the questions dismissed here (their wordings' ids; from before questions were kept, the answered ones too) */
    settled: new Set(saved.settled ?? []),
    /** the questions it asked, kept until answered or dismissed (questions.ts trackQuestions) */
    kept: (cfg.questionsKey ? (saved.asked?.[cfg.questionsKey] ?? []) : []) as readonly Kept[],
    draft: "",
    focus: "composer" as Focus,
    tab: "chat" as Tab,
    stuck: true,
    offset: 0,
    seenTotal: 0,
    search: { open: false, query: "", at: 0 },
    pick: null as string | null,
    teamOffset: 0,
    open: null as string | null,
    story: null as AgentStory | null,
    storyFor: null as string | null,
    storyAt: 0,
    storyOffset: 0,
    showBrief: false,
    /** every finished agent, or only the latest few */
    allFinished: false,
    askPick: 0,
    /** the question picked, by its id: the pick follows it as questions come and go */
    askId: null as string | null,
    /** the ticket picked in the rail, by its number */
    ticketPick: null as number | null,
    /** the notes opened in the conversation (their turns' ids), and the one `o` opens */
    opened: new Set<string>(),
    notePick: null as string | null,
    /** a message held back for a question (close this app? send a risky command?) */
    confirm: null as Confirm | null,
    /** the turns there were when you scrolled up: what came since is "new" */
    seenTurns: 0,
    help: false,
    helpOffset: 0,
    palette: false,
    paletteQuery: "",
    paletteAt: 0,
    sending: false,
    composerNote: null as { text: string; tone: "bad" | "warn" | "ok" } | null,
    toast: null as { text: string; tone: "bad" | "warn" | "ok"; until: number } | null,
    lastAlert: "",
    quitting: false,
  };

  let app: { redraw(): void; focus?(id: string): boolean } | null = null;
  let frameRef: Frame | null = null;
  let timer: NodeJS.Timeout | null = null;
  let composerApi: { setValue(v: string): void } | null = null;
  const cache: RowCache = new Map();
  let look: { key: string; ink: Ink; md: ReturnType<typeof createMarkdown>; retone: (id: number) => number; p: Palette; gen: number } | null = null;
  // what the last frame drew where, for clicks the parts don't take
  const hit = { asks: [] as { y: number; x0: number; x1: number; q: number }[], tabs: [] as { x0: number; x1: number; tab: Tab }[], askBadge: null as { y: number; x0: number; x1: number } | null };
  let lastRows: Row[] = [];
  let lastView = { rows: 1, total: 0, y: 0 };
  let questions: Question[] = [];
  /** what the questions were last worked out from, so a frame doesn't read the conversation again for nothing */
  let askSig = "";
  let askMemo = "";
  /** bumped when a question is answered or dismissed here */
  let askVersion = 0;
  let snap: Snapshot = source.snapshot();
  const zoneKeeper = cfg.zone ?? { get: (): Zone => ({ name: "UTC", source: "server", viewer: false }) };
  const started = now();
  // the wisp: 3 rows at the top left, a larger one in an empty conversation; its mood is the chief of staff's
  const showWisp = cfg.wisp !== false;
  let wisp = createWisp(3, { still: !state.motion });
  let bigWisp = createWisp(6, { still: !state.motion });
  let mood: { mood: Mood; why: string } = { mood: "calm", why: "" };
  /** when the wisp next changes, and for which mood */
  let wispNext = { key: "", at: Infinity };
  /** when the conversation last changed, for "stuck" */
  let lastChange = { key: "", at: started };
  /** the lists as they were, so a pick whose item went moves to its neighbour */
  let before = { team: [] as string[], asks: [] as string[], tickets: [] as number[] };

  const persist = () =>
    store.save({
      history: state.history.slice(-HISTORY_MAX),
      theme: state.theme,
      motion: state.motion,
      mouse: state.mouse,
      showSteps: state.showSteps,
      showEvents: state.showEvents,
      settled: [...state.settled],
      ...(cfg.questionsKey ? { asked: { ...store.load().asked, [cfg.questionsKey]: [...state.kept] } } : {}),
    });

  const redraw = () => app?.redraw();
  const toast = (t: string, tone: "bad" | "warn" | "ok" = "ok", ms = 4000) => {
    state.toast = { text: t, tone, until: now() + ms };
    redraw();
  };
  // a part drawn only from the next frame on (the search's field) takes the focus once it is drawn
  let pendingFocus: Focus = "";
  /** A part took the keyboard (Tab, a click): the footer, the marks and the composer's look change with it. */
  const focused = (id: Focus) => {
    if (state.focus === id) return;
    state.focus = id;
    redraw();
  };
  const focus = (id: Focus) => {
    if (!id) return;
    state.focus = id;
    const done = app?.focus ? app.focus(id) : (frameRef?.focus(id) ?? false);
    pendingFocus = done ? "" : id;
    if (!done) redraw();
  };

  // ── Actions ──────────────────────────────────────────────────────────────────────────────────────────────────────

  function setDraft(v: string) {
    state.draft = v;
    composerApi?.setValue(v);
  }

  function answer(i: number) {
    const q = questions[i];
    if (!q) return;
    state.askPick = i;
    state.askId = q.id;
    const prefix = answerPrefix(q);
    setDraft(state.draft.startsWith("About “") || !state.draft.trim() ? prefix : `${prefix}${state.draft}`);
    state.composerNote = { text: `Answering question ${i + 1}: type your answer and press Enter.`, tone: "warn" };
    if (state.tab === "asks") state.tab = "chat";
    focus("composer");
    redraw();
  }

  function dismiss(i: number) {
    const q = questions[i];
    if (!q) return;
    // every wording it was asked in: asked again in any of them, it stays dismissed
    state.settled.add(q.id);
    for (const w of state.kept.find((k) => k.id === q.id)?.wordings ?? []) state.settled.add(questionId(w));
    askVersion++;
    persist();
    toast("Dismissed. It's no longer listed here; the chief of staff wasn't told.", "ok");
  }

  async function submit(value: string, confirmed = false) {
    const message = value.replace(/\s+$/, "");
    if (!message.trim() || state.sending) return;
    // what's typed here goes to the chief of staff's terminal: a word meaning "close" closes this app instead, and a
    // command that would end or wipe its session asks first
    const g = confirmed ? { kind: "send" as const } : guard(message);
    if (g.kind === "leave") {
      state.confirm = { kind: "leave", text: message };
      redraw();
      return;
    }
    if (g.kind === "risky") {
      state.confirm = { kind: "risky", text: message, command: g.command, does: g.does, close: g.close };
      redraw();
      return;
    }
    if (snap.cos.status === "prompt") {
      state.composerNote = { text: "Not sent: it waits on that choice. Message kept.", tone: "bad" };
      redraw();
      return;
    }
    state.sending = true;
    state.composerNote = { text: "Sending…", tone: "warn" };
    const ids = answeredBy(message, questions);
    const answered = questions.filter((q) => ids.includes(q.id));
    const was = new Map(state.kept.filter((k) => ids.includes(k.id)).map((k) => [k.id, k.answered]));
    if (answered.length) {
      state.kept = markAnswered(state.kept, answered, now());
      askVersion++;
    }
    if (state.history[state.history.length - 1] !== message) state.history.push(message);
    historyAt = -1;
    setDraft("");
    state.stuck = true;
    redraw();
    const r = await source.send(message);
    state.sending = false;
    if (r.ok) {
      state.composerNote = r.note ? { text: r.note, tone: "warn" } : null;
      persist();
    } else {
      // not sent, so not answered: as it was (one asked in passing stays, kept)
      if (answered.length) {
        state.kept = state.kept.map((k) => (ids.includes(k.id) ? { ...k, answered: was.get(k.id) ?? null } : k));
        askVersion++;
      }
      if (!state.draft) setDraft(message);
      state.composerNote = { text: `Not sent: ${r.reason}`, tone: "bad" };
    }
    redraw();
  }

  function openAgent(id: string) {
    state.open = id;
    state.pick = id;
    state.storyOffset = 0;
    state.showBrief = false;
    if (state.storyFor !== id) {
      state.story = null;
      state.storyFor = id;
    }
    loadStory();
    if (snap && layoutFor(frameRef?.rect.columns ?? 100, frameRef?.rect.rows ?? 30).mode === "narrow") state.tab = "team";
    redraw();
  }

  function loadStory() {
    const id = state.open;
    if (!id) return;
    state.storyAt = now();
    void source.story(id).then((s) => {
      if (state.open === id) {
        state.story = s;
        redraw();
      }
    });
  }

  /** The answer to a held-back message: close this app, send it after all, or back to editing it. */
  function resolveConfirm(choice: "close" | "send" | "edit") {
    const c = state.confirm;
    if (!c) return;
    state.confirm = null;
    if (choice === "close") {
      setDraft("");
      quit();
      return;
    }
    if (choice === "send") {
      void submit(c.text, true);
      return;
    }
    state.composerNote = c.kind === "leave" ? { text: "Kept, not sent. Ctrl+C twice, or q outside the composer, closes this app.", tone: "warn" } : { text: `Not sent: ${c.command} ${c.does}.`, tone: "warn" };
    focus("composer");
    redraw();
  }

  function quit() {
    state.quitting = true;
    stop();
    cfg.onQuit?.();
  }

  function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
    source.stop();
  }

  function scrollBy(n: number) {
    const max = Math.max(0, lastView.total - lastView.rows);
    const cur = state.stuck ? max : state.offset;
    const next = Math.max(0, Math.min(max, cur + n));
    state.offset = next;
    state.stuck = next >= max;
    if (!state.stuck && state.seenTotal === 0) {
      state.seenTotal = lastView.total;
      state.seenTurns = snap.turns.length;
    }
    if (state.stuck) state.seenTotal = 0;
    redraw();
  }

  function toEnd() {
    state.stuck = true;
    state.seenTotal = 0;
    redraw();
  }

  /** The search's matches: row and column of each, in reading order. */
  function matches(): { row: number; col: number; len: number }[] {
    const q = state.search.query;
    if (!q) return [];
    const caseful = /[A-Z]/.test(q);
    const needle = caseful ? q : q.toLowerCase();
    const out: { row: number; col: number; len: number }[] = [];
    lastRows.forEach((r, i) => {
      const hay = caseful ? r.plain : r.plain.toLowerCase();
      let at = hay.indexOf(needle);
      while (at >= 0) {
        out.push({ row: i, col: widthOf(r.plain.slice(0, at)), len: widthOf(r.plain.slice(at, at + q.length)) });
        at = hay.indexOf(needle, at + Math.max(1, needle.length));
      }
    });
    return out;
  }

  function jumpMatch(dir: 1 | -1) {
    const list = matches();
    if (!list.length) return;
    state.search.at = (state.search.at + dir + list.length) % list.length;
    const m = list[state.search.at];
    const max = Math.max(0, lastView.total - lastView.rows);
    state.offset = Math.max(0, Math.min(max, m.row - Math.floor(lastView.rows / 2)));
    state.stuck = state.offset >= max;
    redraw();
  }

  function copyLastReply() {
    const t = [...snap.turns].reverse().find((x) => x.role === "cos" && !x.streaming);
    const body = t?.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join("\n\n");
    if (!body || !frameRef) return toast("Nothing to copy yet.", "warn");
    frameRef.copy(body);
    toast("The last reply is on the clipboard (if your terminal lets apps copy: OSC 52).", "ok");
  }

  function cycleTheme() {
    state.theme = state.theme === "auto" ? "dark" : state.theme === "dark" ? "light" : "auto";
    persist();
    toast(`Theme: ${state.theme === "auto" ? "follows the terminal" : state.theme}.`);
  }

  const commands = (): Command[] => {
    const list: Command[] = [];
    questions.forEach((q, i) => list.push({ id: `answer-${q.id}`, label: `Answer: ${q.text}`, hint: `${i + 1}`, run: () => answer(i) }));
    questions.forEach((q, i) => list.push({ id: `dismiss-${q.id}`, label: `Dismiss: ${q.text}`, run: () => dismiss(i) }));
    for (const a of [...snap.agents].sort((x, y) => Number(isLive(y)) - Number(isLive(x)) || (y.startedAt ?? 0) - (x.startedAt ?? 0))) {
      list.push({ id: `agent-${a.id}`, label: `Open agent: ${a.name}`, hint: whoOf(a), run: () => openAgent(a.id) });
    }
    list.push(
      { id: "search", label: "Search the conversation", hint: "/", run: () => openSearch() },
      { id: "end", label: "Jump to the latest", hint: "end", run: toEnd },
      { id: "steps", label: state.showSteps ? "Fold the tool steps" : "Unfold the tool steps", hint: "t", run: () => toggle("showSteps") },
      { id: "events", label: state.showEvents ? "Hide the team's comings and goings" : "Show the team's comings and goings", hint: "e", run: () => toggle("showEvents") },
      { id: "copy", label: "Copy the last reply", hint: "y", run: copyLastReply },
      { id: "theme", label: `Theme: ${state.theme === "auto" ? "dark" : state.theme === "dark" ? "light" : "follow the terminal"}`, hint: "L", run: cycleTheme },
      { id: "motion", label: state.motion ? "Reduce motion" : "Let things move", hint: "m", run: () => toggle("motion") },
      { id: "mouse", label: state.mouse ? "Leave the mouse to the terminal (select text)" : "Take the mouse (clicks, wheel)", hint: "M", run: () => toggle("mouse") },
      { id: "help", label: "Keys and help", hint: "?", run: () => (state.help = true) },
      { id: "quit", label: "Close cos-tui (the chief of staff goes on)", hint: "q", run: quit },
    );
    return list;
  };

  function toggle(k: "showSteps" | "showEvents" | "motion" | "mouse") {
    state[k] = !state[k];
    persist();
    if (k === "motion") {
      wisp = createWisp(3, { still: !state.motion });
      bigWisp = createWisp(6, { still: !state.motion });
      toast(state.motion ? "Motion on." : "Reduced motion: nothing moves.");
    }
    if (k === "mouse") toast(state.mouse ? "Mouse taken: click and scroll. Shift-drag selects text." : "Mouse left to the terminal: drag selects text; the wheel scrolls the focused part.");
    redraw();
  }

  function openSearch() {
    state.search.open = true;
    state.tab = "chat";
    focus("search");
    redraw();
  }

  // ── Drawing ──────────────────────────────────────────────────────────────────────────────────────────────────────

  function ensureLook(frame: Frame): NonNullable<typeof look> {
    const p = paletteFor(state.theme, frame.background);
    const key = `${p.bg}${p.dark}${p.raised}`;
    const gen = frame.styles.generation();
    if (!look || look.key !== key || look.gen !== gen) {
      const theme = themeOf(p);
      look = { key, ink: createInk(frame.styles, p), md: createMarkdown(frame.styles, theme, { tables: { border: "open" } }), retone: createRetone(frame.styles, p), p, gen };
      cache.clear();
    } else {
      look.ink = createInk(frame.styles, p);
    }
    return look;
  }

  const put = (frame: Frame, x: number, y: number, s: string, style: number, clip?: Rect) => text(frame, x, y, s, style, clip);
  const fit = (s: string, w: number) => (w <= 0 ? "" : truncate(s, w));
  const rightText = (frame: Frame, xEnd: number, y: number, s: string, style: number) => {
    const w = widthOf(s);
    put(frame, xEnd - w, y, s, style);
    return xEnd - w;
  };
  const spin = (t: number) => (state.motion ? Math.floor(t / SPIN_MS) : null);

  /** "working" with a soft light passing over it, or still when motion is off. */
  function shimmer(frame: Frame, x: number, y: number, word: string, k: Ink, t: number) {
    if (!state.motion) return put(frame, x, y, word, k.accentBold);
    const at = ((t / 1400) % 1) * (word.length + 6) - 3;
    let cx = x;
    for (let i = 0; i < word.length; i++) {
      const near = Math.max(0, 1 - Math.abs(i - at) / 3);
      const c = mix(k.p.accent, k.p.strong, Math.round(near * 4) / 4);
      cx = put(frame, cx, y, word[i], k.tone(c, k.p.bg, { bold: true }));
    }
    return cx;
  }

  function cosState(k: Ink, t: number): { words: string; style: number; working: boolean } {
    const c = snap.cos;
    const live = snap.agents.filter(isLive).length;
    const team = live ? ` · ${live} at work` : "";
    switch (c.status) {
      case "working":
        return { words: `working ${stopwatch(t - c.since)}`, style: k.accent, working: true };
      case "ready":
      case "background":
        return { words: `ready${team}`, style: k.dim, working: false };
      case "prompt":
        return { words: "waiting on a choice in its terminal", style: k.warnBold, working: false };
      case "not-claude":
        return { words: "its terminal isn't running Claude", style: k.bad, working: false };
      case "missing":
        return { words: "no chief of staff terminal", style: k.bad, working: false };
      default:
        return { words: snap.conn.state === "error" ? "can't be read" : "connecting…", style: k.faint, working: false };
    }
  }

  /** The wisp, at (x, y), in its mood's colour: each cell one block glyph on the ground. */
  function drawWisp(frame: Frame, x: number, y: number, w: ReturnType<typeof createWisp>, k: Ink, t: number) {
    const art = w.art(t - started);
    const styles = new Map<string, number>();
    for (let r = 0; r < art.rows; r++) {
      for (let c = 0; c < art.columns; c++) {
        const cell = art.cells[r][c];
        if (cell.ch === " " && !cell.inverse) continue;
        const key = `${cell.fg}|${cell.inverse ? 1 : 0}`;
        let st = styles.get(key);
        if (st === undefined) {
          const fg = moodColor(k.p, cell.fg);
          st = cell.inverse ? k.on(fg, k.p.bg) : k.tone(fg);
          styles.set(key, st);
        }
        put(frame, x + c, y + r, cell.ch, st);
      }
    }
  }

  /** The right of the top row: what waits for you, the clock in the viewer's zone (named when it may not be theirs), live or demo. */
  function drawTopRight(frame: Frame, L: Layout, k: Ink, t: number, y: number, xMin: number): number {
    const r = L.top;
    let end = r.x + r.columns;
    const readOnly = source.target.startsWith("nowhere");
    const modeChip = snap.mode === "demo" ? " DEMO " : snap.conn.state === "error" ? " LIVE · offline " : readOnly ? " LIVE · read-only " : " LIVE ";
    end = rightText(frame, end, y, modeChip, snap.mode === "demo" ? k.raisedDim : snap.conn.state === "error" ? k.on(k.p.badBg, k.p.bad, { bold: true }) : k.on(k.p.raised, k.p.ok, { bold: true }));
    if (L.mode !== "narrow") {
      const z = zoneKeeper.get();
      const label = z.viewer ? clock(t, z.name) : `${clock(t, z.name)} ${shortZone(t, z.name)}`;
      end = rightText(frame, end - 2, y, label, k.faint);
    }
    if (L.mode === "mid" && snap.box.known && !boxInRail(L)) {
      const free = `${gb(snap.box.memAvailable)} free`;
      const cpu = snap.box.cpu.length ? `cpu ${Math.round(snap.box.cpu[snap.box.cpu.length - 1] * 100)}%` : "";
      const words = `${free}${cpu ? ` · ${cpu}` : ""}`;
      if (end - 3 - widthOf(words) > xMin + 30) end = rightText(frame, end - 3, y, words, k.faint);
    }
    hit.askBadge = null;
    if (questions.length && L.mode !== "narrow") {
      const label = ` ▲ ${questions.length} waiting for you `;
      const x0 = end - 3 - widthOf(label);
      if (x0 > xMin + 24) {
        rightText(frame, end - 3, y, label, k.warnBandLabel);
        hit.askBadge = { y, x0, x1: end - 3 };
        end = x0;
      }
    }
    return end;
  }

  /**
   * The top: the wisp at the left, and beside it the name, then how the chief of staff is (working, at rest, waiting
   * on a choice, lost) on the row under it; at the right what waits for you, the clock, live or demo. Without room
   * for the wisp (a short window), one row as before, a ◆ for the wisp.
   */
  function drawTop(frame: Frame, L: Layout, k: Ink, t: number) {
    const r = L.top;
    const narrow = L.mode === "narrow";
    if (L.wisp && showWisp) drawWisp(frame, L.wisp.x, L.wisp.y, wisp, k, t);
    let x = r.x;
    const y = r.y;
    if (!L.wisp || !showWisp) x = put(frame, x, y, "◆ ", k.strong);
    x = put(frame, x, y, narrow ? "CoS" : "Chief of Staff", k.strong);
    if (snap.cos.name && snap.cos.name !== "Chief of Staff" && !narrow) x = put(frame, x, y, ` (${snap.cos.name})`, k.faint);
    x += 2;
    const end = drawTopRight(frame, L, k, t, y, x);
    // the state: beside the name on one row, under it on two
    const two = r.rows >= 2;
    const sy = two ? y + 1 : y;
    const sx = two ? r.x : x;
    const room = (two ? r.x + r.columns : end) - sx - 2;
    if (room <= 6) return;
    const s = cosState(k, t);
    let ex = sx;
    if (s.working) {
      ex = shimmer(frame, sx, sy, "working", k, t);
      // (on two rows its time is in the line above the composer, with its latest step)
      if (!two) ex = put(frame, ex, sy, fit(` ${stopwatch(t - snap.cos.since)}`, room - 7), k.accent);
    } else if (snap.cos.status === "prompt") {
      ex = put(frame, sx, sy, fit(` ${s.words} `, room), k.warnBandLabel);
    } else ex = put(frame, sx, sy, fit(s.words, room), s.style);
    if (two) {
      // then what else is true of it: its agents, what waits for you, why it worries
      const live = snap.agents.filter(isLive).length;
      const more = [
        s.working && live ? `${live} agent${live === 1 ? "" : "s"} at work` : "",
        questions.length ? `${questions.length} question${questions.length === 1 ? "" : "s"} for you` : "",
        mood.mood === "worried" && s.working ? mood.why : "",
      ].filter(Boolean);
      if (more.length) put(frame, ex, sy, fit(` · ${more.join(" · ")}`, r.x + r.columns - ex), k.faint);
    }
  }

  function drawTabs(frame: Frame, L: Layout, k: Ink) {
    if (!L.tabs) return;
    const r = L.tabs;
    const live = snap.agents.filter(isLive).length;
    const tabs: [Tab, string, string][] = [
      ["chat", "Chat", ""],
      ["team", "Team", live ? ` ${live}` : ""],
      ["asks", "Asks", questions.length ? ` ${questions.length}` : ""],
    ];
    hit.tabs = [];
    let x = r.x;
    for (const [id, label, count] of tabs) {
      const on = state.tab === id;
      const x0 = x;
      const st = on ? k.raisedStrong : k.dim;
      x = put(frame, x, r.y, ` ${label}`, st);
      if (count) x = put(frame, x, r.y, count, id === "asks" ? (on ? k.on(k.p.raised, k.p.warn, { bold: true }) : k.warnBold) : on ? k.raisedDim : k.faint);
      x = put(frame, x, r.y, " ", st);
      hit.tabs.push({ x0, x1: x, tab: id });
      x += 1;
    }
    fill(frame.cells, { x: r.x, y: r.y + 1, columns: r.columns, rows: 1 }, k.bg);
    for (let i = 0; i < r.columns; i++) put(frame, r.x + i, r.y + 1, "─", k.hair);
  }

  function drawFooter(frame: Frame, L: Layout, k: Ink, t: number) {
    const r = L.footer;
    fill(frame.cells, r, k.bg);
    let right = "";
    let rightStyle = k.faint;
    if (snap.mode === "live") {
      if (snap.conn.state === "error") {
        right = snap.conn.message ?? "the admin can't be reached";
        rightStyle = k.bad;
      } else if (snap.conn.at && L.mode !== "narrow") right = `read ${ago(t - snap.conn.at)}`;
    }
    if (state.toast && state.toast.until > t) {
      const tone = state.toast.tone === "bad" ? k.bad : state.toast.tone === "warn" ? k.warn : k.ok;
      put(frame, r.x, r.y, fit(state.toast.text, r.columns), tone);
      return;
    }
    const narrow = L.mode === "narrow";
    // a phone has no row under the composer: what happened to a message shows here
    if (narrow && state.composerNote) {
      const n = state.composerNote;
      put(frame, r.x, r.y, fit(n.text, r.columns), n.tone === "bad" ? k.bad : n.tone === "warn" ? k.warn : k.ok);
      return;
    }
    // which part has the keyboard, in words (not by colour alone), then its keys
    const part = PART_NAMES[state.focus] ?? "";
    let x = r.x;
    if (part && !narrow) x = put(frame, x, r.y, ` ${part} `, k.on(k.p.accent, k.p.bg, { bold: true })) + 2;
    const left = (narrow ? NARROW_HINTS : HINTS)[state.focus === "team" && state.open ? "story" : state.focus] ?? HINTS.chat;
    const rw = right ? Math.min(widthOf(right), Math.floor(r.columns / 2)) : 0;
    put(frame, x, r.y, fit(left, r.x + r.columns - x - rw - 2), k.faint);
    if (right) rightText(frame, r.x + r.columns, r.y, fit(right, rw), rightStyle);
  }

  /** The conversation's rows in their part of the column, with the scroll bar, the search's marks and the "new" pill. */
  function drawConversation(frame: Frame, L: Layout, area: Rect, k: Ink, focused: boolean, lk: NonNullable<typeof look>, t: number) {
    const body = L.body;
    const gutter = body.gutter;
    const ctx = {
      width: body.columns,
      styles: frame.styles,
      ink: k,
      md: lk.md,
      retone: lk.retone,
      showSteps: state.showSteps,
      showEvents: state.showEvents,
      gutter: gutter > 0,
      now: t,
      zone: zoneKeeper.get().name,
      open: state.opened,
      agents: snap.agents,
      look: lk.key,
    };
    // nothing said yet: the wisp and a word, not a list of the team's comings and goings (the rail has those)
    const { rows } = snap.turns.length ? conversationRows(snap.turns, snap.agents, ctx, cache) : { rows: [] as Row[] };
    lastRows = rows;
    let view = { ...area };
    if (state.search.open) view = { ...area, y: area.y + 1, rows: Math.max(1, area.rows - 1) };
    const total = rows.length;
    const max = Math.max(0, total - view.rows);
    if (state.stuck) state.offset = max;
    state.offset = Math.max(0, Math.min(max, state.offset));
    const off = state.offset;
    // a conversation shorter than its room sits on the composer, as a chat does
    const room = view.rows;
    if (total < view.rows) view = { ...view, y: view.y + view.rows - total, rows: total };
    lastView = { rows: room, total, y: view.y };
    const found = matches();
    const current = found[state.search.at];
    if (!total) {
      // an empty conversation: the wisp, larger, over what's missing
      const msg = snap.missing.conversation ?? (snap.mode === "live" ? "Nothing said yet. Write below; it goes to the chief of staff." : "");
      const lines = wrap(msg, Math.max(10, Math.min(body.columns, 60)));
      const big = wispFit(bigWisp.rows).columns;
      const h = (showWisp && room >= 12 ? bigWisp.rows + 2 : 0) + lines.length;
      const top = area.y + Math.max(0, Math.floor((room - h) / 2));
      if (showWisp && room >= 12) drawWisp(frame, body.x + Math.floor((body.columns - big) / 2), top, bigWisp, k, t);
      const ly = top + (showWisp && room >= 12 ? bigWisp.rows + 2 : 0);
      for (const [i, line] of lines.entries()) put(frame, body.x + Math.max(0, Math.floor((body.columns - widthOf(line)) / 2)), ly + i, line, k.faint);
    }
    // the note `o` opens: the lowest one in sight that has something to open
    state.notePick = null;
    for (let i = Math.min(view.rows, total - off) - 1; i >= 0; i--) {
      const row = rows[off + i];
      if (row.opens) {
        state.notePick = row.opens;
        break;
      }
    }
    for (let i = 0; i < view.rows && off + i < total; i++) {
      const row = rows[off + i];
      const y = view.y + i;
      if (row.fill) fill(frame.cells, { x: body.x, y, columns: body.columns, rows: 1 }, row.fill === "owner" ? k.raised : k.code);
      if (row.bar !== null) put(frame, body.x, y, "▎", row.bar);
      if (row.gutter && gutter) put(frame, body.x - gutter, y, row.gutter.text, row.gutter.style);
      let x = body.x + row.x;
      const clip = { x: body.x, y, columns: body.columns, rows: 1 };
      for (const s of row.spans) x = put(frame, x, y, s.text, s.style, clip);
      // the note `o` opens, while the conversation has the keyboard: a mark in the margin and the key
      if (focused && row.opens && row.opens === state.notePick) {
        put(frame, body.x, y, "▶", k.accentBold);
        const hint = state.opened.has(row.opens) ? " o closes " : " o opens ";
        if (x + widthOf(hint) + 1 < body.x + body.columns) rightText(frame, body.x + body.columns, y, hint, k.on(k.p.raised, k.p.accent, { bold: true }));
      }
      if (state.search.query) {
        for (const m of found) {
          if (m.row !== off + i) continue;
          const st = m === current ? k.matchNow : k.match;
          const sx = body.x + row.x + m.col;
          const textAt = row.plain;
          // the matched text again, in the match style
          let col = 0;
          let idx = 0;
          while (idx < textAt.length && col < m.col) col += widthOf(textAt[idx++]);
          let seg = "";
          let w = 0;
          while (idx < textAt.length && w < m.len) {
            seg += textAt[idx];
            w += widthOf(textAt[idx++]);
          }
          put(frame, sx, y, seg, st, clip);
        }
      }
    }
    // the scroll bar: a thumb only, beside the column
    if (total > view.rows) {
      const bx = body.x + body.columns + 1;
      const size = Math.max(1, Math.round((view.rows * view.rows) / total));
      const pos = Math.round(((view.rows - size) * off) / Math.max(1, max));
      // a filled cell, not a glyph: a terminal with a taller line leaves gaps between glyphs
      const thumb = k.on(focused ? k.p.accent : k.p.hair, k.p.text);
      fill(frame.cells, { x: bx, y: view.y + pos, columns: 1, rows: size }, thumb);
    }
    // new since you scrolled up
    if (!state.stuck && state.seenTotal && total > state.seenTotal) {
      const fresh = snap.turns.slice(state.seenTurns).filter((x) => x.role !== "owner").length;
      const pill = fresh ? ` ↓ ${fresh} new below · end ` : " ↓ new below · end ";
      rightText(frame, body.x + body.columns, view.y + view.rows - 1, pill, k.on(k.p.accent, k.p.bg, { bold: true }));
    }
    if (state.search.open) drawSearch(frame, { x: body.x, y: area.y, columns: body.columns, rows: 1 }, k, found.length);
  }

  function drawSearch(frame: Frame, r: Rect, k: Ink, count: number) {
    fill(frame.cells, r, k.raised);
    put(frame, r.x, r.y, " / ", k.raisedAccent);
    const info = state.search.query ? (count ? ` ${state.search.at + 1} of ${count} ` : " no match ") : "";
    const iw = widthOf(info);
    Input.Root(
      frame,
      {
        id: "search",
        label: "Search the conversation",
        value: state.search.query,
        placeholder: "search the conversation",
        tabIndex: -1,
        theme: themeOf(look!.p),
        style: { fg: look!.p.strong, bg: look!.p.raised },
        onFocus: () => focused("search"),
        onValueChange: (v) => {
          state.search.query = clean(v).replace(/\n/g, " ");
          state.search.at = -1;
          jumpMatch(1);
        },
        onSubmit: () => jumpMatch(1),
        onKey: (key) => {
          if (isEscape(key)) {
            closeSearch();
            return true;
          }
          if (matchesShortcut(key, "shift+enter") || matchesShortcut(key, "up")) {
            jumpMatch(-1);
            return true;
          }
          if (matchesShortcut(key, "down")) {
            jumpMatch(1);
            return true;
          }
          return false;
        },
      },
      (root) => Input.Field(root, { x: r.x + 3, y: r.y, columns: Math.max(4, r.columns - 3 - iw), rows: 1 }),
    );
    if (info) rightText(frame, r.x + r.columns, r.y, info, k.raisedDim);
  }

  function closeSearch() {
    state.search = { open: false, query: "", at: 0 };
    focus("chat");
    redraw();
  }

  /** The band that says the chief of staff is blocked on a choice in its terminal: what it asks, and where to answer. */
  function promptBand(frame: Frame, x: number, y: number, w: number, k: Ink, lines: string[]) {
    for (let i = 0; i < lines.length; i++) {
      fill(frame.cells, { x, y: y + i, columns: w, rows: 1 }, k.warnBand);
      put(frame, x, y + i, "▌", k.warnBandLabel);
      const l = lines[i];
      const st = i === 0 ? k.warnBandLabel : i === lines.length - 1 ? k.warnBandFaint : k.warnBand;
      put(frame, x + 2, y + i, fit(l, w - 3), st);
    }
  }

  function promptLinesFor(w: number, mode: Layout["mode"]): string[] {
    if (snap.cos.status !== "prompt") return [];
    const room = mode === "narrow" ? 3 : mode === "mid" ? 5 : 8;
    let shown = snap.cos.prompt ?? [];
    // short of room, the options not picked go first (they are its standard ones), then the lines at the end
    if (shown.length > room) shown = shown.filter((l) => !/^\s+\d+\.\s/.test(l));
    shown = shown.slice(0, room);
    const head = mode === "wide" ? "IT'S WAITING ON A CHOICE IN ITS TERMINAL · sending from here is paused" : "WAITING ON A CHOICE IN ITS TERMINAL";
    return [head, ...shown, mode === "narrow" ? "Answer it in its terminal." : "Answer it there (the admin's Chief of Staff window)."].map((l) => truncate(l, Math.max(4, w - 3)));
  }

  /** The choice's band in `n` rows: its heading, its first lines, and where to answer it while there's a row for it. */
  function cutPrompt(lines: string[], n: number): string[] {
    if (n >= lines.length) return lines;
    if (n <= 2) return [lines[0], lines[lines.length - 1]].slice(0, n);
    return [...lines.slice(0, n - 1), lines[lines.length - 1]];
  }


  /**
   * The questions that wait, pinned above the composer: its own part, so Tab reaches it. Oldest first (the newest are
   * in the conversation just above), as many as its rows hold and how many more; the picked one kept in sight. In one
   * row: one question (the picked one) and how many more.
   */
  function drawAsks(frame: Frame, r: Rect, k: Ink, focused: boolean, compact: boolean) {
    hit.asks = [];
    if (!questions.length || r.rows < 1) return;
    const n = questions.length;
    state.askPick = Math.max(0, Math.min(n - 1, state.askPick));
    fill(frame.cells, r, k.warnBand);
    for (let i = 0; i < r.rows; i++) put(frame, r.x, r.y + i, "▌", k.warnBandLabel);
    const chip = k.on(k.p.warn, k.p.warnBg, { bold: true });
    if (r.rows === 1) {
      const i = focused ? state.askPick : 0;
      const more = n > 1 ? `+${n - 1} more` : "";
      let x = focused ? put(frame, r.x + 1, r.y, ` ${i + 1} `, chip) + 1 : put(frame, r.x + 2, r.y, `${i + 1}`, k.warnBandLabel) + 2;
      const end = r.x + r.columns - 1 - (more ? widthOf(more) + 2 : 0);
      x = put(frame, x, r.y, fit(questions[i].text, end - x), focused ? k.on(mix(k.p.warnBg, k.p.warn, 0.2), k.p.strong, { bold: true }) : k.warnBand);
      if (more) rightText(frame, r.x + r.columns - 1, r.y, more, k.warnBandFaint);
      hit.asks.push({ y: r.y, x0: r.x, x1: r.x + r.columns, q: i });
      return;
    }
    const head = `WAITING FOR YOU · ${n}`;
    // focused: the heading as a chip, so which part has the keyboard shows without colour
    let x = focused ? put(frame, r.x + 1, r.y, ` ${head} `, chip) : put(frame, r.x + 2, r.y, head, k.warnBandLabel);
    const hidden = n - Math.min(n, r.rows - 1);
    const how = focused ? "↵ answer · x dismiss" : n > 1 ? `alt+1…${Math.min(9, n)} answer · tab here` : "alt+1 answer · tab here";
    const keys = compact ? (hidden ? `+${hidden} in Asks` : "alt+1 answer") : hidden ? `+${hidden} more · ${how}` : how;
    // the whole hint, or the count alone where it doesn't fit
    const space = r.columns - (x - r.x) - 4;
    const said = widthOf(keys) <= space ? keys : hidden && widthOf(`+${hidden} more`) <= space ? `+${hidden} more` : hidden ? `+${hidden}` : "";
    if (said) rightText(frame, r.x + r.columns - 1, r.y, said, k.warnBandFaint);
    const room = r.rows - 1;
    const shown = Math.min(n, room);
    // keep the picked one in sight
    const first = Math.max(0, Math.min(n - shown, state.askPick - shown + 1));
    for (let j = 0; j < shown; j++) {
      const i = first + j;
      const y = r.y + 1 + j;
      const picked = focused && i === state.askPick;
      if (picked) fill(frame.cells, { x: r.x + 1, y, columns: r.columns - 1, rows: 1 }, k.warnBandPick);
      const base = picked ? k.warnBandPick : k.warnBand;
      // the picked one's number as a chip: its place in the same columns
      if (picked) x = put(frame, r.x + 1, y, ` ${i + 1} `, chip) - 1;
      else x = put(frame, r.x + 2, y, `${i + 1}`, k.warnBandLabel);
      put(frame, x + 2, y, fit(questions[i].text, r.columns - (x - r.x) - 3), picked ? k.on(mix(k.p.warnBg, k.p.warn, 0.2), k.p.strong, { bold: true }) : base);
      hit.asks.push({ y, x0: r.x, x1: r.x + r.columns, q: i });
    }
  }

  /** The Asks tab on a phone: every question, whole, as many as the rows hold (the picked one in sight), and how many more. */
  function drawAsksFull(frame: Frame, r: Rect, k: Ink, focused: boolean) {
    hit.asks = [];
    if (!questions.length) {
      put(frame, r.x, r.y, "Nothing waits for you.", k.faint);
      return;
    }
    const n = questions.length;
    state.askPick = Math.max(0, Math.min(n - 1, state.askPick));
    put(frame, r.x, r.y, fit(`WAITING FOR YOU · ${n}`, r.columns), k.warnBold);
    const lines = questions.map((q) => wrap(q.text, Math.max(8, r.columns - 4)));
    // the rows between the heading (and a blank row) and the hint at the foot; each question takes its lines and a gap
    const rows = Math.max(1, r.rows - 3);
    const need = (from: number, to: number) => lines.slice(from, to + 1).reduce((a, l) => a + l.length + 1, -1);
    let first = 0;
    while (first < state.askPick && need(first, state.askPick) > rows) first++;
    let y = r.y + 2;
    let last = first - 1;
    for (let i = first; i < n; i++) {
      const left = r.y + 2 + rows - y;
      if (left <= 0) break;
      const picked = focused && i === state.askPick;
      const ls = lines[i].slice(0, left);
      for (const [j, l] of ls.entries()) {
        if (picked) fill(frame.cells, { x: r.x, y, columns: r.columns, rows: 1 }, k.pick);
        if (j === 0) put(frame, r.x, y, `${i + 1}`, k.warnBold);
        put(frame, r.x + 3, y, j === ls.length - 1 && ls.length < lines[i].length ? fit(`${l} …`, r.columns - 3) : l, picked ? k.pick : k.text);
        hit.asks.push({ y, x0: r.x, x1: r.x + r.columns, q: i });
        y++;
      }
      last = i;
      y++;
    }
    const hidden = n - (last - first + 1);
    const hint = hidden ? `+${hidden} more · ↑↓ · ↵ answer · x dismiss` : "↵ answer · x dismiss";
    put(frame, r.x, r.y + r.rows - 1, fit(hint, r.columns), hidden ? k.warn : k.faint);
  }

  /** Under the conversation while the chief of staff works: since when, and its latest step. */
  function drawWorking(frame: Frame, x: number, y: number, w: number, k: Ink, t: number) {
    const s = snap.cos;
    const last = [...snap.turns].reverse().find((tt) => tt.role === "cos" || tt.role === "owner");
    let latest = "thinking";
    if (last?.role === "cos") {
      const steps = [...last.parts].reverse().find((p) => p.kind === "steps");
      if (last.streaming) latest = "writing its reply";
      else if (steps?.kind === "steps" && steps.steps.length) {
        const st = steps.steps[steps.steps.length - 1];
        latest = `${st.tool} · ${st.text}`;
      }
    }
    const frameNo = spin(t);
    const mark = frameNo === null ? "◆" : "◆◇"[Math.floor(frameNo / 2) % 2];
    let cx = put(frame, x, y, `${mark} `, k.accentBold);
    cx = shimmer(frame, cx, y, "working", k, t);
    cx = put(frame, cx, y, ` ${stopwatch(t - s.since)}`, k.accent);
    put(frame, cx, y, fit(` · ${latest}`, w - (cx - x)), k.faint);
  }

  /** The composer's hint row: what Enter does, or what just happened. */
  function drawComposerHint(frame: Frame, x: number, y: number, w: number, k: Ink) {
    const note = state.composerNote;
    if (note) {
      put(frame, x, y, fit(note.text, w), note.tone === "bad" ? k.bad : note.tone === "warn" ? k.warn : k.ok);
      return;
    }
    if (!source.multiline && state.draft.includes("\n")) {
      put(frame, x, y, fit("Its line breaks will be sent as spaces (the admin's route types one line).", w), k.warn);
      return;
    }
    if (state.focus !== "composer") {
      // nothing to say under a composer that doesn't have the keyboard
      return;
    }
    const left = "↵ send · alt+↵ or \\↵ new line · ↑ previous";
    put(frame, x, y, fit(left, w), k.faint);
    const target = source.target.startsWith("nowhere") ? "read-only: nothing is sent" : `to ${snap.mode === "demo" ? "the demo" : snap.cos.name || "the chief of staff"}`;
    if (w - widthOf(left) > widthOf(target) + 4) rightText(frame, x + w, y, target, k.faint);
  }

  // ── The rail: the team, the finished, tickets, the box ───────────────────────────────────────────────────────────

  type Line = { spans: Span[]; agent?: string; right?: Span; fillStyle?: number };

  /** A part's heading: a quiet label and a rule; focused, the label is a chip (shape, not colour alone). */
  function heading(label: string, right: string, w: number, k: Ink, focused: boolean): Line {
    const shown = focused ? ` ${label} ` : label;
    const used = widthOf(shown) + widthOf(right) + 2;
    return {
      spans: [
        { text: shown, style: focused ? k.on(k.p.accent, k.p.bg, { bold: true }) : k.on(k.p.bg, k.p.faint, { bold: true }) },
        { text: ` ${"─".repeat(Math.max(1, w - used))} `, style: k.hair },
        { text: right, style: k.faint },
      ],
    };
  }

  function teamLines(w: number, k: Ink, t: number, mode: Layout["mode"], focused = false): { lines: Line[]; picks: string[] } {
    const lines: Line[] = [];
    const picks: string[] = [];
    const frameNo = spin(t);
    const live = liveTree(snap.agents);
    const done = finished(snap.agents);
    const head = (label: string, right: string, lit = false): Line => heading(label, right, w, k, lit);
    lines.push(head("TEAM", live.length ? `${live.length} at work` : "nobody at work", focused));
    const cs = cosState(k, t);
    lines.push({ spans: [{ text: "◆ ", style: k.strong }, { text: "chief of staff", style: k.strong }], right: { text: cs.working ? "working" : snap.cos.status === "prompt" ? "waiting on you" : "", style: cs.working ? k.accent : k.warnBold } });
    if (snap.missing.team && !live.length) lines.push({ spans: [{ text: fit(snap.missing.team, w), style: k.faint }] });
    for (const tl of live) {
      const a = tl.agent;
      picks.push(a.id);
      const quiet = a.state === "quiet";
      const dur = a.startedAt ? duration(t - a.startedAt) : "";
      const right = quiet ? { text: `quiet ${duration(t - (a.lastAt ?? t))}`, style: k.warn } : { text: dur, style: k.faint };
      lines.push({
        agent: a.id,
        spans: [
          { text: tl.lead, style: k.tree },
          { text: agentMark(a, frameNo === null ? null : frameNo + a.id.length), style: k.family(a.family, a.state) },
          { text: " ", style: k.text },
          { text: a.name, style: k.text },
        ],
        right,
      });
      const doing = a.doing ?? (a.role === "advisor" ? "thinking it over" : "at work");
      lines.push({ agent: a.id, spans: [{ text: tl.under, style: k.tree }, { text: doing, style: k.dim }] });
    }
    if (done.length) {
      lines.push({ spans: [] });
      lines.push(head("FINISHED", `${done.length}`));
      // the latest few; the rest on f. The one picked stays in sight.
      const few = mode === "wide" ? 6 : 4;
      const pickedAt = done.findIndex((a) => a.id === state.pick);
      const shown = state.allFinished ? done : done.slice(0, Math.max(few, pickedAt + 1));
      for (const a of shown) {
        picks.push(a.id);
        // (no glow on a fresh one: a lit row reads as the pick; "just now" says it)
        const when = a.lastAt ? ago(t - a.lastAt) : "";
        const ended = a.state === "failed" ? "failed" : a.state === "stopped" ? `stopped ${when}` : when;
        lines.push({
          agent: a.id,
          spans: [
            { text: agentMark(a, null), style: a.state === "failed" ? k.bad : k.family(a.family, a.state) },
            { text: " ", style: k.text },
            { text: a.name, style: a.state === "failed" ? k.text : k.dim },
          ],
          right: { text: ended, style: a.state === "failed" ? k.bad : k.faint },
        });
        if (mode === "wide" && a.doing) lines.push({ agent: a.id, spans: [{ text: "  ", style: k.faint }, { text: a.doing, style: k.faint }] });
      }
      if (done.length > shown.length) lines.push({ spans: [{ text: `+ ${done.length - shown.length} earlier · f shows them`, style: k.faint }] });
      else if (state.allFinished && done.length > few) lines.push({ spans: [{ text: "f shows only the latest", style: k.faint }] });
    }
    return { lines, picks };
  }

  function drawLine(frame: Frame, x: number, y: number, w: number, line: Line, k: Ink, picked: boolean, first = picked) {
    const bgStyle = picked ? k.pick : line.fillStyle;
    if (bgStyle !== undefined) fill(frame.cells, { x, y, columns: w, rows: 1 }, bgStyle);
    // the pick, in the margin left of the list: a mark, not only a tint
    if (picked && first) put(frame, Math.max(0, x - 2), y, "▶", k.accentBold);
    const rw = line.right ? widthOf(line.right.text) : 0;
    const clip = { x, y, columns: Math.max(0, w - (rw ? rw + 1 : 0)), rows: 1 };
    let cx = x;
    for (let i = 0; i < line.spans.length; i++) {
      const s = line.spans[i];
      const last = i === line.spans.length - 1;
      const room = clip.x + clip.columns - cx;
      const t = last ? fit(s.text, room) : s.text;
      cx = put(frame, cx, y, t, picked ? restyle(k, s.style) : line.fillStyle !== undefined ? onFill(k, s.style, line.fillStyle) : s.style, clip);
    }
    if (line.right) rightText(frame, x + w, y, line.right.text, picked ? restyle(k, line.right.style) : line.fillStyle !== undefined ? onFill(k, line.right.style, line.fillStyle) : line.right.style);
  }

  /** A style with the pick's background. */
  function restyle(k: Ink, id: number) {
    return onFill(k, id, k.pick);
  }
  function onFill(k: Ink, id: number, fillId: number) {
    const styles = frameRef!.styles;
    const fg = styles.foregrounds[id] ?? -1;
    const bg = styles.backgrounds[fillId] ?? -1;
    const attrs = styles.attributes[id] ?? 0;
    const hex = (v: number) => `#${(v & 0xffffff).toString(16).padStart(6, "0")}` as `#${string}`;
    return styles.style({ fg: fg === -1 ? k.p.text : fg >= 0x1000000 ? hex(fg) : fg, bg: bg === -1 ? k.p.bg : bg >= 0x1000000 ? hex(bg) : bg, bold: (attrs & 1) !== 0 });
  }

  function drawTeam(frame: Frame, r: Rect, k: Ink, focused: boolean, t: number, mode: Layout["mode"]) {
    if (state.open) return drawStory(frame, r, k, t);
    const { lines, picks } = teamLines(r.columns, k, t, mode, focused);
    // the pick stays on its agent as the list changes; gone, on the one now in its place
    state.pick = keepPick(picks, state.pick, before.team);
    before.team = picks;
    // keep the picked agent in sight
    const firstRow = lines.findIndex((l) => l.agent === state.pick);
    let lastRow = firstRow;
    while (lastRow + 1 < lines.length && lines[lastRow + 1].agent === state.pick) lastRow++;
    if (focused && firstRow >= 0) {
      if (firstRow < state.teamOffset) state.teamOffset = Math.max(0, firstRow - 1);
      if (lastRow >= state.teamOffset + r.rows) state.teamOffset = lastRow - r.rows + 1;
    }
    state.teamOffset = Math.max(0, Math.min(Math.max(0, lines.length - r.rows), state.teamOffset));
    for (let i = 0; i < r.rows && state.teamOffset + i < lines.length; i++) {
      const line = lines[state.teamOffset + i];
      const picked = focused && !!line.agent && line.agent === state.pick;
      drawLine(frame, r.x, r.y + i, r.columns, line, k, picked, picked && lines[state.teamOffset + i - 1]?.agent !== line.agent);
    }
    if (lines.length > r.rows + state.teamOffset) rightText(frame, r.x + r.columns, r.y + r.rows - 1, ` ↓ ${lines.length - r.rows - state.teamOffset} more `, k.raisedDim);
  }

  function drawStory(frame: Frame, r: Rect, k: Ink, t: number) {
    const a = snap.agents.find((x) => x.id === state.open);
    if (!a) {
      state.open = null;
      return;
    }
    const s = state.story;
    const w = r.columns;
    const out: Line[] = [];
    const add = (text: string, style: number, indent = 0) => {
      for (const l of wrap(text, Math.max(8, w - indent))) out.push({ spans: [{ text: " ".repeat(indent), style }, { text: l, style }] });
    };
    const label = (l: string, right = "") => out.push({ spans: [{ text: l, style: k.on(k.p.bg, k.p.faint, { bold: true }) }], right: right ? { text: right, style: k.faint } : undefined });
    const titleLines = wrap(a.name, Math.max(8, w - 4));
    titleLines.forEach((l, i) =>
      out.push({
        spans: [
          { text: i === 0 ? agentMark(a, spin(t)) : " ", style: a.state === "failed" ? k.bad : k.family(a.family, a.state) },
          { text: ` ${l}`, style: k.strong },
        ],
        right: i === 0 ? { text: "esc", style: k.faint } : undefined,
      }),
    );
    const live = isLive(a);
    const dur = live && a.startedAt ? duration(t - a.startedAt) : duration(a.durationMs);
    const st = a.state === "running" ? `running ${dur}` : a.state === "quiet" ? `quiet for ${duration(t - (a.lastAt ?? t))}` : `${a.state} after ${dur}`;
    add([whoOf(a), st, a.toolCalls ? `${a.toolCalls} calls` : "", a.context ? `context ${tokens(a.context)}` : ""].filter(Boolean).join(" · "), k.faint);
    if (a.parent) {
      const p = snap.agents.find((x) => x.id === a.parent);
      if (p) add(`started by: ${p.name}`, k.faint);
    }
    out.push({ spans: [] });
    if (!s) add(state.storyFor === a.id ? "Reading its story…" : "", k.faint);
    else {
      if (s.lines.length) {
        label("ITS STORY");
        s.lines.forEach((l, i) => {
          const lines = wrap(l, Math.max(8, w - 3));
          lines.forEach((ll, j) => out.push({ spans: [{ text: j === 0 ? `${i + 1}`.padEnd(3) : "   ", style: k.faint }, { text: ll, style: k.text }] }));
        });
        out.push({ spans: [] });
      }
      if (s.now) {
        label("NOW");
        add(s.now, k.accent, 0);
        out.push({ spans: [] });
      }
      if (s.report) {
        label("ITS REPORT");
        const lk = look!;
        for (const line of lk.md.lines(s.report, Math.max(10, w))) out.push({ spans: line.map((sp) => ({ text: sp.text, style: lk.retone(sp.style) })) });
        out.push({ spans: [] });
      } else if (a.state === "done" && a.doing) {
        label("ITS REPORT");
        add(a.doing, k.text);
        out.push({ spans: [] });
      }
      if (s.steps.length) {
        label("LATEST STEPS");
        for (const st2 of s.steps.slice(-6)) add(`· ${st2}`, k.faint);
        out.push({ spans: [] });
      }
      if (s.brief) {
        label("ITS BRIEF", state.showBrief ? "b to fold" : "b to read");
        if (state.showBrief) add(s.brief, k.dim);
        else add(truncate(s.brief.replace(/\s+/g, " "), Math.max(8, w * 2 - 4)), k.faint);
        out.push({ spans: [] });
      }
      if (s.note) add(s.note, k.faint);
    }
    state.storyOffset = Math.max(0, Math.min(Math.max(0, out.length - r.rows), state.storyOffset));
    for (let i = 0; i < r.rows && state.storyOffset + i < out.length; i++) drawLine(frame, r.x, r.y + i, w, out[state.storyOffset + i], k, false);
    if (out.length > r.rows + state.storyOffset) rightText(frame, r.x + w, r.y + r.rows - 1, ` ↓ ${out.length - r.rows - state.storyOffset} more `, k.raisedDim);
  }

  /** The tickets in progress: a heading, then one a row; focused, the picked one marked. */
  function drawTickets(frame: Frame, r: Rect, k: Ink, focused: boolean) {
    const tk = snap.tickets;
    let y = r.y;
    const right = tk.known ? `${tk.inProgress.length} in progress · ${tk.open} to do` : "";
    drawLine(frame, r.x, y, r.columns, heading("TICKETS", right, r.columns, k, focused), k, false);
    y++;
    if (!tk.known) {
      put(frame, r.x, y, fit(snap.missing.tickets ?? "Tickets can't be read.", r.columns), k.faint);
      return;
    }
    const ids = tk.inProgress.map((t) => t.id);
    state.ticketPick = keepPick(ids, state.ticketPick, before.tickets);
    before.tickets = ids;
    for (const t of tk.inProgress.slice(0, r.rows - 1)) {
      const picked = focused && t.id === state.ticketPick;
      const right = r.columns >= 44 ? t.project : "";
      const rw = right ? Math.min(widthOf(right), 16) + 2 : 0;
      if (picked) {
        fill(frame.cells, { x: r.x, y, columns: r.columns, rows: 1 }, k.pick);
        put(frame, Math.max(0, r.x - 2), y, "▶", k.accentBold);
      }
      const on = (st: number) => (picked ? restyle(k, st) : st);
      const cx = put(frame, r.x, y, `#${t.id} `, on(k.dim));
      put(frame, cx, y, fit(t.title, r.x + r.columns - cx - rw), on(k.text));
      if (right) rightText(frame, r.x + r.columns, y, fit(right, 16), on(k.faint));
      y++;
    }
  }

  /** Starts a message about a ticket in the composer. */
  function aboutTicket(t: Ticket) {
    const prefix = `About #${t.id} (${t.project}: ${t.title}): `;
    setDraft(state.draft.trim() ? `${prefix}${state.draft}` : prefix);
    state.composerNote = { text: `Writing about #${t.id}: type and press Enter.`, tone: "warn" };
    focus("composer");
    redraw();
  }

  /**
   * The box: CPU, memory and disk, a row each, in columns that stay put: the name, the share, the graph or bar, what
   * it leaves in words. In the text's quiet colours; yellow from 75 %, red from 90 %.
   */
  function drawBox(frame: Frame, r: Rect, k: Ink) {
    const b = snap.box;
    drawLine(frame, r.x, r.y, r.columns, heading("BOX", b.known && b.cores ? `${b.cores} cores` : "", r.columns, k, false), k, false);
    if (!b.known) {
      put(frame, r.x, r.y + 1, snap.missing.box ?? "Not read yet.", k.faint);
      return;
    }
    const { rows, columns: c } = boxRows(b, r.columns);
    const levelFg = (level: "ok" | "warn" | "bad" | null, quiet: string) => (level === "bad" ? k.p.bad : level === "warn" ? k.p.warn : quiet);
    rows.forEach((row, i) => {
      const y = r.y + 1 + i;
      if (y >= r.y + r.rows) return;
      let x = put(frame, r.x, y, row.label.padEnd(c.label), k.faint);
      x = put(frame, x, y, pct(row.share), row.level === "ok" ? k.dim : k.tone(levelFg(row.level, k.p.dim), k.p.bg, { bold: true }));
      x += 2;
      if (row.graph) {
        for (const cell of row.graph) x = put(frame, x, y, cell.ch, cell.level === null ? k.hair : k.tone(levelFg(cell.level, k.p.dim)));
      } else if (c.meter > 0) {
        const used = barCells(row.share, c.meter);
        x = put(frame, x, y, "━".repeat(used), k.tone(levelFg(row.level, k.p.dim)));
        x = put(frame, x, y, "─".repeat(c.meter - used), k.hair);
      }
      if (c.words) rightText(frame, r.x + r.columns, y, row.words, row.level === "ok" ? k.faint : k.tone(levelFg(row.level, k.p.dim)));
    });
  }

  // ── Overlays ────────────────────────────────────────────────────────────────────────────────────────────────────

  const HELP: [string, string][] = [
    ["Anywhere", ""],
    ["tab / shift+tab", "composer, questions, conversation, team, tickets (the part's name is at the bottom left)"],
    ["ctrl+k", "commands: answer, open an agent, search, theme"],
    ["alt+1…9", "answer that question: the composer starts it"],
    ["pgup / pgdn", "scroll the conversation"],
    ["ctrl+c", "clear the composer; again to close cos-tui"],
    ["In the composer", ""],
    ["enter", "send it to the chief of staff's terminal (only then does anything leave)"],
    [":q, q, quit, exit", "alone: offers to close cos-tui instead of sending it"],
    ["/exit, /clear, /compact…", "asks first: they would end or wipe its session"],
    ["alt+enter, ctrl+j, \\ enter", "a new line; shift+enter too where the terminal tells it from enter (not xterm.js)"],
    ["↑ / ↓ at the edges", "what you sent before"],
    ["esc", "out of the composer"],
    ["Elsewhere", ""],
    ["↑↓ j k, home end", "scroll / pick"],
    ["enter or i", "write"],
    ["o", "open or close the marked note (an agent's report, a task's result)"],
    ["/  n  N", "search the conversation, next, previous"],
    ["1…9 / a", "answer that question / the first one (x in the questions: dismiss)"],
    ["t / e / f", "tool steps / the team's comings and goings / all finished"],
    ["y", "copy the last reply"],
    ["L / m / M", "theme (follow, dark, light) / motion / mouse"],
    ["? / q", "this / close cos-tui (the chief of staff goes on)"],
  ];


  function drawHelp(frame: Frame, k: Ink) {
    const w = Math.min(84, frame.rect.columns - 2);
    // narrow: each key over what it does; the list scrolls
    const stacked = w < 64;
    type HelpLine = { text: string; style: number; x: number };
    const lines: HelpLine[] = [];
    const inner = w - 4;
    const keyW = Math.min(26, Math.floor(inner * 0.38));
    const head = k.on(k.p.overlay, k.p.faint, { bold: true });
    for (const [key, what] of HELP) {
      if (!what) {
        if (lines.length) lines.push({ text: "", style: k.overlay, x: 0 });
        lines.push({ text: key.toUpperCase(), style: head, x: 0 });
      } else if (stacked) {
        lines.push({ text: key, style: k.overlayAccent, x: 0 });
        for (const l of wrap(what, inner - 2)) lines.push({ text: l, style: k.overlay, x: 2 });
      } else {
        lines.push({ text: fit(key, keyW - 1), style: k.overlayAccent, x: 0 });
        lines[lines.length - 1].text += " ".repeat(Math.max(0, keyW - widthOf(lines[lines.length - 1].text)));
        const parts = wrap(what, inner - keyW);
        lines[lines.length - 1] = { ...lines[lines.length - 1] };
        const keyLine = lines.pop()!;
        parts.forEach((l, n) => {
          if (n === 0) {
            lines.push(keyLine);
            lines.push({ text: l, style: k.overlay, x: -1 });
          } else lines.push({ text: l, style: k.overlay, x: keyW });
        });
      }
    }
    const rowsOf = lines.filter((l) => l.x !== -1).length;
    const h = Math.min(rowsOf + 4, frame.rect.rows - 2);
    const box = center(frame.rect, w, h);
    Dialog.Root(
      frame,
      {
        id: "help",
        label: "Keys",
        open: state.help,
        title: " Keys ",
        theme: themeOf(k.p),
        onOpenChange: (o) => {
          state.help = o;
          state.helpOffset = 0;
        },
        keys: (key) => {
          const d = matchesShortcut(key, "down") || matchesShortcut(key, "j") ? 1 : matchesShortcut(key, "up") || matchesShortcut(key, "k") ? -1 : matchesShortcut(key, "pagedown") || matchesShortcut(key, "space") ? 10 : matchesShortcut(key, "pageup") ? -10 : 0;
          if (!d) return false;
          state.helpOffset = Math.max(0, state.helpOffset + d);
          redraw();
          return true;
        },
      },
      (root) =>
        Dialog.Content(root, box, (content) => {
          const r = content.rect;
          fill(frame.cells, r, k.overlay);
          const body = r.rows - 2;
          const max = Math.max(0, rowsOf - body);
          state.helpOffset = Math.min(state.helpOffset, max);
          let row = -1;
          for (const l of lines) {
            if (l.x !== -1) row++;
            const y = r.y + row - state.helpOffset;
            if (y < r.y || y >= r.y + body) continue;
            if (l.x === -1) put(frame, r.x + 1 + keyW, y, fit(l.text, r.columns - keyW - 2), l.style);
            else put(frame, r.x + 1 + l.x, y, fit(l.text, r.columns - 2 - l.x), l.style);
          }
          const foot = `${source.mode === "demo" ? "Demo: made-up data; nothing leaves this terminal." : `Live: messages go to ${source.target}.`} esc closes.`;
          put(frame, r.x + 1, r.y + r.rows - 1, fit(max ? `↑↓ more · ${foot}` : foot, r.columns - 2), k.overlayFaint);
        }),
    );
  }

  /**
   * The question before a held-back message goes: a word that means "close" (close this app, the default), or a
   * command that would end or wipe the chief of staff's session (don't send, the default; or, for /exit and /quit,
   * close this app). Sending it after all is a key of its own, never Enter.
   */
  function drawConfirm(frame: Frame, k: Ink) {
    const c = state.confirm!;
    const closeFirst = c.kind === "leave" || c.close;
    const title = c.kind === "leave" ? " Close cos-tui? " : ` Send ${c.command} to the chief of staff? `;
    const said =
      c.kind === "leave"
        ? [`“${truncate(c.text.trim(), 20)}” would go to the chief of staff as a message.`, "Closing this app leaves the chief of staff at work."]
        : [`${c.command} ${c.does}.`, closeFirst ? "To close this app, the chief of staff going on, press Enter." : "It isn't sent unless you say so."];
    const choices: [string, string][] = closeFirst
      ? [
          ["↵", "close cos-tui"],
          [c.kind === "leave" ? "s" : "y", c.kind === "leave" ? `send “${truncate(c.text.trim(), 12)}” after all` : `send ${c.command}`],
          ["esc", "keep editing"],
        ]
      : [
          ["↵ / esc", "don't send, keep editing"],
          ["y", `send ${c.command} after all`],
        ];
    const w = Math.min(70, frame.rect.columns - 2);
    const inner = w - 4;
    const lines = said.flatMap((l) => wrap(l, inner));
    const h = Math.min(frame.rect.rows - 2, lines.length + choices.length + 4);
    const box = center(frame.rect, w, h);
    Dialog.Root(
      frame,
      {
        id: "confirm",
        label: title.trim(),
        open: true,
        title,
        theme: themeOf(k.p),
        onOpenChange: (o) => {
          if (!o) resolveConfirm("edit");
        },
        keys: (key) => {
          if (matchesShortcut(key, "enter") && key.alone !== false) {
            resolveConfirm(closeFirst ? "close" : "edit");
            return true;
          }
          if (key.name === "char" && !key.ctrl && !key.alt && key.text === (c.kind === "leave" ? "s" : "y")) {
            resolveConfirm("send");
            return true;
          }
          if (isEscape(key)) {
            resolveConfirm("edit");
            return true;
          }
          // nothing else gets past it: a key typed on doesn't land in the composer
          return true;
        },
      },
      (root) =>
        Dialog.Content(root, box, (content) => {
          const r = content.rect;
          fill(frame.cells, r, k.overlay);
          let y = r.y;
          for (const l of lines) put(frame, r.x + 1, y++, fit(l, r.columns - 2), k.overlay);
          y++;
          const keyW = Math.max(...choices.map(([key]) => widthOf(key))) + 2;
          choices.forEach(([key, what], i) => {
            if (y >= r.y + r.rows) return;
            put(frame, r.x + 1, y, key, i === 0 ? k.on(k.p.overlay, k.p.accent, { bold: true }) : k.overlayAccent);
            put(frame, r.x + 1 + keyW, y, fit(what, r.columns - keyW - 2), i === 0 ? k.on(k.p.overlay, k.p.strong, { bold: true }) : k.overlay);
            y++;
          });
        }),
    );
  }

  function drawPalette(frame: Frame, k: Ink) {
    const all = commands();
    const q = state.paletteQuery.toLowerCase();
    const list = q ? all.filter((c) => q.split(/\s+/).every((w) => c.label.toLowerCase().includes(w))) : all;
    state.paletteAt = Math.max(0, Math.min(list.length - 1, state.paletteAt));
    const w = Math.min(76, frame.rect.columns - 2);
    const h = Math.min(18, frame.rect.rows - 2);
    const box = { x: Math.floor((frame.rect.columns - w) / 2), y: Math.max(1, Math.floor(frame.rect.rows / 6)), columns: w, rows: h };
    Dialog.Root(
      frame,
      {
        id: "palette",
        label: "Commands",
        open: state.palette,
        title: " Commands ",
        theme: themeOf(k.p),
        onOpenChange: (o) => {
          state.palette = o;
          if (!o) state.paletteQuery = "";
        },
        keys: (key) => {
          if (matchesShortcut(key, "down") || matchesShortcut(key, "ctrl+n")) {
            state.paletteAt = Math.min(list.length - 1, state.paletteAt + 1);
            redraw();
            return true;
          }
          if (matchesShortcut(key, "up") || matchesShortcut(key, "ctrl+p")) {
            state.paletteAt = Math.max(0, state.paletteAt - 1);
            redraw();
            return true;
          }
          if (matchesShortcut(key, "enter") && key.alone !== false) {
            const c = list[state.paletteAt];
            state.palette = false;
            state.paletteQuery = "";
            c?.run();
            redraw();
            return true;
          }
          return false;
        },
      },
      (root) =>
        Dialog.Content(root, box, (content) => {
          const r = content.rect;
          fill(frame.cells, r, k.overlay);
          put(frame, r.x + 1, r.y, "›", k.overlayAccent);
          Input.Root(
            frame,
            {
              id: "palette-q",
              label: "Command",
              value: state.paletteQuery,
              placeholder: "type to find a command",
              theme: themeOf(k.p),
              style: { fg: k.p.strong, bg: k.p.overlay },
              onValueChange: (v) => {
                state.paletteQuery = v;
                state.paletteAt = 0;
              },
            },
            (root2) => Input.Field(root2, { x: r.x + 3, y: r.y, columns: r.columns - 4, rows: 1 }),
          );
          const rows = r.rows - 2;
          const first = Math.max(0, Math.min(list.length - rows, state.paletteAt - rows + 1));
          for (let i = 0; i < rows && first + i < list.length; i++) {
            const c = list[first + i];
            const y = r.y + 2 + i;
            const on = first + i === state.paletteAt;
            if (on) fill(frame.cells, { x: r.x, y, columns: r.columns, rows: 1 }, k.overlayPick);
            // a hint only where it leaves the label room
            const hint = c.hint && (widthOf(c.hint) <= 3 || r.columns >= 60) ? c.hint : "";
            const hw = hint ? widthOf(hint) + 2 : 0;
            put(frame, r.x + 1, y, fit(c.label, r.columns - 3 - hw), on ? k.overlayPick : k.overlay);
            if (hint) rightText(frame, r.x + r.columns - 1, y, hint, on ? k.overlayPickAccent : k.overlayFaint);
          }
          if (!list.length) put(frame, r.x + 1, r.y + 2, "No command matches.", k.overlayFaint);
        }),
    );
  }

  // ── The frame ───────────────────────────────────────────────────────────────────────────────────────────────────

  function noticeChanges(t: number) {
    // the wisp's mood: the chief of staff's, read again each frame (cheap); "stuck" counts from the last change
    const last = snap.turns[snap.turns.length - 1];
    const key = `${snap.turns.length}|${last?.id ?? ""}|${last?.rev ?? 0}|${snap.cos.status}`;
    if (key !== lastChange.key) lastChange = { key, at: t };
    mood = chiefMood({
      status: snap.cos.status,
      conn: snap.conn.state,
      waiting: questions.length,
      streaming: snap.turns.some((x) => x.streaming),
      quietMs: t - lastChange.at,
      upMs: t - started,
    });
    wisp.set(mood.mood, t - started);
    bigWisp.set(mood.mood, t - started);
    const alert = `${questions.map((q) => q.id).join(",")}|${snap.cos.status === "prompt" ? "prompt" : ""}`;
    if (alert !== state.lastAlert) {
      const more = questions.some((q) => !state.lastAlert.includes(q.id)) || (snap.cos.status === "prompt" && !state.lastAlert.endsWith("prompt"));
      if (state.lastAlert !== "" && more && cfg.bell) cfg.write?.("\x07");
      state.lastAlert = alert;
      const n = questions.length + (snap.cos.status === "prompt" ? 1 : 0);
      cfg.write?.(`\x1b]2;${n ? `▲ ${n} waiting · ` : ""}Chief of Staff\x07`);
    }
  }

  function schedule(animating: boolean, wispAt: number) {
    if (cfg.timers === false || state.quitting) return;
    if (timer) clearTimeout(timer);
    // a frame for what moves, else one a second for the clocks; sooner when the wisp next changes
    const t = now();
    let wait = animating && state.motion ? 120 : 1000 - (t % 1000) + 5;
    if (Number.isFinite(wispAt)) wait = Math.min(wait, Math.max(20, wispAt - t));
    timer = setTimeout(redraw, wait);
  }

  /**
   * The questions that wait, worked out again when the conversation changed (what it asked, what was answered there;
   * kept, and saved for the next run), when one was answered or dismissed here, or a minute on (those asked in passing
   * go after a day).
   */
  function workOutQuestions(t: number) {
    const turns = snap.turns;
    // its last message is finished once it is no longer at work (or waiting on a choice in the middle of one)
    const done = !["working", "prompt", "unknown"].includes(snap.cos.status);
    let revs = 0;
    for (const x of turns) revs = (revs + x.rev) | 0;
    const sig = `${turns.length}|${turns[0]?.id ?? ""}|${turns[turns.length - 1]?.id ?? ""}|${revs}|${done}`;
    if (sig !== askSig) {
      askSig = sig;
      const next = trackQuestions(turns, state.kept, { done });
      if (next !== state.kept) {
        state.kept = next;
        askVersion++;
        if (cfg.questionsKey) persist();
      }
    }
    const memo = `${askSig}|${askVersion}|${Math.floor(t / 60_000)}`;
    if (memo !== askMemo) {
      askMemo = memo;
      questions = openQuestions(turns, state.settled, t, state.kept, { done });
    }
  }

  function view(frame: Frame) {
    frameRef = frame;
    const t = now();
    snap = source.snapshot();
    workOutQuestions(t);
    // the question picked stays picked as others come and go
    const askIds = questions.map((q) => q.id);
    state.askId = keepPick(askIds, state.askId ?? before.asks[state.askPick] ?? null, before.asks);
    state.askPick = Math.max(0, state.askId === null ? 0 : askIds.indexOf(state.askId));
    before.asks = askIds;
    noticeChanges(t);
    // the browser's zone, read again now and then (the admin sets it on the terminal's tmux session)
    void zoneKeeper.refresh?.(t).then((changed) => {
      if (changed) {
        cache.clear();
        redraw();
      }
    });
    // "auto" follows the terminal's background: asking for the surface is what makes tui ask the terminal
    if (state.theme === "auto") surfaceOf(frame.theme, frame.tint);
    const lk = ensureLook(frame);
    const k = lk.ink;
    frame.mouse = state.mouse;
    fill(frame.cells, frame.rect, k.bg);
    const L = layoutFor(frame.rect.columns, frame.rect.rows);
    const narrow = L.mode === "narrow";
    if (!narrow && state.tab !== "chat") state.tab = "chat";
    const body = L.body;
    const main = L.main;
    const theme = themeOf(k.p);

    // the composer first, so it takes the focus; the rest of the column is laid out from its height
    // on a phone the composer takes the whole width; elsewhere the reading column's
    const cx0 = narrow ? main.x : body.x;
    const cw = narrow ? main.columns : body.columns;
    const fieldCols = Math.max(8, cw - 4);
    let composerTop = 0;
    let animating = false;
    // an open story is read again while it is open: the live one is summarised at most once a minute anyway
    if (state.open && t - state.storyAt > (snap.mode === "live" ? 20_000 : 5000)) loadStory();
    Textarea.Root(
      frame,
      {
        id: "composer",
        label: "Message to the chief of staff",
        value: state.draft,
        // drawn here instead, to look as unfocused as it is
        placeholder: "",
        submitShortcut: "enter",
        tabIndex: 0,
        theme,
        style: { fg: k.p.strong, bg: k.p.raised },
        onFocus: () => focused("composer"),
        onValueChange: (v) => {
          state.draft = v;
          if (state.composerNote?.tone !== "warn" || !v.startsWith("About “")) state.composerNote = null;
        },
        onSubmit: (v, key) => {
          // only a real Enter from the keyboard sends: never the program, never an agent
          if (key === null) return;
          // a line ending in \ goes on to the next, as in Claude Code: the new line that works in every terminal
          // (Shift+Enter arrives as Enter in one without the kitty keyboard protocol, the admin's xterm.js among them)
          if (v.endsWith("\\")) {
            setDraft(`${v.slice(0, -1)}\n`);
            redraw();
            return;
          }
          void submit(v);
        },
        onKey: (key) => historyKey(key),
      },
      (root) => {
        composerApi = root.api;
        const textRows = Math.max(1, Math.min(narrow ? 3 : 8, root.api.rows(fieldCols)));
        const pad = narrow ? 0 : 1;
        const hintRows = narrow ? 0 : 1;
        const stripRows = textRows + pad * 2;
        composerTop = main.y + main.rows - hintRows - stripRows;
        const strip = { x: cx0, y: composerTop, columns: cw, rows: stripRows };
        const focused = state.focus === "composer";
        // focused: the raised strip, an accent bar down its left and the cursor; else a quieter strip, no cursor
        fill(frame.cells, strip, focused ? k.raised : k.on(mix(k.p.bg, k.p.raised, 0.5), k.p.text));
        if (focused) for (let i = 0; i < stripRows; i++) put(frame, cx0, composerTop + i, "▌", k.tone(k.p.accent, mix(k.p.bg, k.p.raised, 0.5)));
        put(frame, cx0 + 1, composerTop + pad, snap.cos.status === "prompt" ? "‖" : "›", focused ? k.raisedAccent : k.on(mix(k.p.bg, k.p.raised, 0.5), k.p.faint));
        Textarea.Field(root, { x: cx0 + 3, y: composerTop + pad, columns: fieldCols, rows: textRows });
        if (!state.draft) {
          const ph =
            snap.cos.status === "prompt"
              ? "Sending is paused: it's waiting on a choice in its terminal"
              : focused
                ? narrow
                  ? "Message the chief of staff"
                  : "Message the chief of staff…"
                : narrow
                  ? "i to write"
                  : "Press i or ↵ to write to the chief of staff";
          put(frame, cx0 + 3, composerTop + pad, fit(ph, fieldCols), focused ? k.on(k.p.raised, k.p.faint) : k.on(mix(k.p.bg, k.p.raised, 0.5), k.p.faint));
        }
        if (!narrow) drawComposerHint(frame, body.x, composerTop + stripRows, body.columns, k);
      },
    );
    // above the composer, each with a blank row under it: a choice it waits on, the questions, "working"; short of
    // rows, the questions keep at least one (stackFor)
    const pLines = promptLinesFor(body.columns, L.mode);
    const onTeam = narrow && state.tab === "team";
    const showAsksCard = questions.length > 0 && (!narrow || state.tab !== "asks");
    const room = composerTop - main.y;
    // as many as a third of the room holds (a quarter on a phone; one row over a phone's team), the rest counted
    const askCap = onTeam ? 0 : Math.max(1, Math.min(9, Math.floor(room / (narrow ? 4 : 3)) - 1));
    const working = snap.cos.status === "working" && (!narrow || state.tab === "chat");
    const stack = stackFor(room, { prompt: pLines.length, asks: showAsksCard ? 1 + Math.min(questions.length, askCap) : 0, working }, narrow ? 3 : 4);
    let stackTop = composerTop;
    if (stack.prompt) {
      stackTop -= stack.prompt + 1;
      promptBand(frame, body.x, stackTop, body.columns, k, cutPrompt(pLines, stack.prompt));
    }
    const asksRect = { x: body.x, y: Math.max(main.y, stackTop - stack.asks - 1), columns: body.columns, rows: stack.asks };
    if (stack.asks) stackTop = asksRect.y;
    if (stack.working) {
      stackTop -= 2;
      drawWorking(frame, body.x, stackTop, body.columns, k, t);
      animating = true;
    }
    const convo = { x: main.x, y: main.y, columns: main.columns, rows: Math.max(stack.convo ? 1 : 0, stackTop - 1 - main.y) };

    // the parts that take the focus, in Tab order: the questions, the conversation, the team, the tickets; Tab passes
    // over a part with nothing in it
    const hasTickets = !!L.rail && railExtras(L) > 0 && snap.tickets.known && snap.tickets.inProgress.length > 0;
    const ix = tabIndexes({
      asks: questions.length > 0,
      chat: snap.turns.length > 0 || narrow,
      team: snap.agents.length > 0 || narrow,
      tickets: hasTickets,
    });
    if (showAsksCard || (narrow && state.tab === "asks")) {
      const full = narrow && state.tab === "asks";
      const r = full ? { x: main.x, y: main.y, columns: main.columns, rows: Math.max(1, (stack.prompt ? composerTop - stack.prompt - 1 : composerTop) - main.y - 1) } : asksRect;
      Pane.Root(
        frame,
        {
          id: "asks",
          label: "Questions waiting for you",
          tabIndex: ix.asks,
          onFocus: () => focused("asks"),
          onKey: (key) => asksKey(key),
          onMouse: (key) => clickAsk(key),
          draw: (_rect, focused) => (full ? drawAsksFull(frame, r, k, focused) : drawAsks(frame, r, k, focused, narrow)),
        },
        (root) => Pane.View(root, r),
      );
    }
    const chatRect = narrow && state.tab !== "chat" ? { ...convo, rows: 0, columns: 0 } : convo;
    Pane.Root(
      frame,
      {
        id: "chat",
        label: "Conversation",
        tabIndex: ix.chat,
        onFocus: () => {
          if (narrow) state.tab = "chat";
          focused("chat");
        },
        onKey: (key) => chatKey(key),
        onWheel: (key) => {
          scrollBy(key.mouse?.action === "scroll-up" ? -3 : 3);
          return true;
        },
        onMouse: (key) => clickChat(key),
        draw: (_rect, focused) => {
          if (chatRect.rows > 0) drawConversation(frame, L, convo, k, focused, lk, t);
        },
      },
      (root) => Pane.View(root, chatRect),
    );
    const teamRect = L.rail ? (L.mode === "wide" ? { ...L.rail, rows: Math.max(4, L.rail.rows - (railExtras(L) + 1)) } : { ...L.rail, rows: Math.max(4, L.rail.rows - railExtras(L)) }) : state.tab === "team" ? { x: main.x, y: main.y, columns: main.columns, rows: Math.max(1, stackTop - main.y - 1) } : { x: main.x, y: main.y, columns: 0, rows: 0 };
    Pane.Root(
      frame,
      {
        id: "team",
        label: "Team",
        tabIndex: ix.team,
        onFocus: () => {
          if (narrow) state.tab = "team";
          focused("team");
        },
        onKey: (key) => teamKey(key),
        onWheel: (key) => {
          const d = key.mouse?.action === "scroll-up" ? -3 : 3;
          if (state.open) state.storyOffset = Math.max(0, state.storyOffset + d);
          else state.teamOffset = Math.max(0, state.teamOffset + d);
          redraw();
          return true;
        },
        onMouse: (key, rect) => clickTeam(key, rect, k, t, L.mode),
        draw: (rect, focused) => {
          if (rect.rows > 0 && rect.columns > 0) drawTeam(frame, rect, k, focused, t, L.mode);
        },
      },
      (root) => Pane.View(root, teamRect),
    );
    if (snap.agents.some((a) => a.state === "running")) animating = true;

    // the rail's lower part: tickets (a part Tab reaches), and the box on a wide screen
    if (L.rail) {
      const extras = railExtras(L);
      if (extras) {
        const y = L.rail.y + L.rail.rows - extras;
        const tkRows = Math.min(1 + Math.max(1, snap.tickets.inProgress.length), L.mode === "wide" ? 6 : 4);
        const tkRect = { x: L.rail.x, y, columns: L.rail.columns, rows: tkRows };
        Pane.Root(
          frame,
          {
            id: "tickets",
            label: "Tickets in progress",
            tabIndex: ix.tickets,
            onFocus: () => focused("tickets"),
            onKey: (key) => ticketsKey(key),
            onMouse: (key) => clickTicket(key, tkRect),
            draw: (_rect, focused) => drawTickets(frame, tkRect, k, focused),
          },
          (root) => Pane.View(root, tkRect),
        );
        if (boxInRail(L)) drawBox(frame, { x: L.rail.x, y: y + tkRows + 1, columns: L.rail.columns, rows: boxHeight() }, k);
      }
    }
    // a part that lost what it had (the questions answered, the tickets done) gives the keyboard back to the composer
    if ((state.focus === "asks" && ix.asks < 0 && !(narrow && state.tab === "asks")) || (state.focus === "tickets" && ix.tickets < 0)) {
      pendingFocus = "composer";
      state.focus = "composer";
    }

    drawTop(frame, L, k, t);
    drawTabs(frame, L, k);
    drawFooter(frame, L, k, t);
    if (state.help) drawHelp(frame, k);
    if (state.palette) drawPalette(frame, k);
    if (state.confirm) drawConfirm(frame, k);
    if (state.toast && state.toast.until <= t) state.toast = null;
    if (pendingFocus && frame.focus(pendingFocus)) pendingFocus = "";
    if (snap.turns.some((x) => x.streaming)) animating = true;
    // the wisp moves on its own clock: drawn again when its cells change, not every frame (and when that is, found
    // again only once that moment has come, or its mood changed)
    let wispAt = Infinity;
    if (showWisp && (L.wisp || !snap.turns.length)) {
      const key = `${wisp.mood}|${snap.turns.length ? 1 : 0}|${state.motion ? 1 : 0}`;
      if (key !== wispNext.key || t >= wispNext.at) wispNext = { key, at: started + Math.min(wisp.next(t - started), snap.turns.length ? Infinity : bigWisp.next(t - started)) };
      wispAt = wispNext.at;
    }
    schedule(animating, wispAt);
  }

  /** The box's rows: its heading, CPU, memory, and the disk where it's known. */
  const boxHeight = () => 1 + 2 + (snap.box.disk ? 1 : 0);

  /** Whether the box has its block at the foot of the rail: on a wide screen, and a mid one with the rows for it. */
  const boxInRail = (L: Layout) => !!L.rail && (L.mode === "wide" || L.rail.rows >= 26);

  /** The rows the rail keeps for tickets (and the box) under the team. */
  function railExtras(L: Layout): number {
    if (!L.rail) return 0;
    const tkRows = Math.min(1 + Math.max(1, snap.tickets.inProgress.length), L.mode === "wide" ? 6 : 4);
    if (boxInRail(L)) return tkRows + 1 + boxHeight();
    return L.rail.rows >= 22 ? tkRows : 0;
  }

  // ── Keys ────────────────────────────────────────────────────────────────────────────────────────────────────────

  let historyAt = -1;
  let historyDraft = "";
  function historyKey(key: Key): boolean {
    if (key.ctrl || key.alt || key.shift || key.alone === false) return false;
    if (key.name === "up" && state.history.length) {
      if (historyAt === -1) {
        historyDraft = state.draft;
        historyAt = state.history.length;
      }
      if (historyAt === 0) return true;
      historyAt--;
      setDraft(state.history[historyAt]);
      redraw();
      return true;
    }
    if (key.name === "down" && historyAt !== -1) {
      historyAt++;
      if (historyAt >= state.history.length) {
        historyAt = -1;
        setDraft(historyDraft);
      } else setDraft(state.history[historyAt]);
      redraw();
      return true;
    }
    return false;
  }

  function asksKey(key: Key): boolean {
    const n = questions.length;
    if (matchesShortcut(key, "up") || matchesShortcut(key, "k")) state.askPick = Math.max(0, state.askPick - 1);
    else if (matchesShortcut(key, "down") || matchesShortcut(key, "j")) state.askPick = Math.min(n - 1, state.askPick + 1);
    else if ((matchesShortcut(key, "enter") || matchesShortcut(key, "space")) && key.alone !== false) answer(state.askPick);
    else if (matchesShortcut(key, "x") || matchesShortcut(key, "delete")) dismiss(state.askPick);
    else return false;
    state.askId = questions[state.askPick]?.id ?? null;
    redraw();
    return true;
  }

  function clickAsk(key: Key): boolean {
    if (key.mouse?.action !== "press") return false;
    const h = hit.asks.find((a) => a.y === key.mouse!.y);
    if (h) {
      state.askPick = h.q;
      answer(h.q);
      return true;
    }
    return false;
  }

  function chatKey(key: Key): boolean {
    const page = Math.max(1, lastView.rows - 2);
    if (matchesShortcut(key, "up") || matchesShortcut(key, "k")) scrollBy(-1);
    else if (matchesShortcut(key, "down") || matchesShortcut(key, "j")) scrollBy(1);
    else if (matchesShortcut(key, "pageup") || matchesShortcut(key, "shift+space") || matchesShortcut(key, "b")) scrollBy(-page);
    else if (matchesShortcut(key, "pagedown") || matchesShortcut(key, "space")) scrollBy(page);
    else if (matchesShortcut(key, "home") || matchesShortcut(key, "g")) scrollBy(-lastView.total);
    else if (matchesShortcut(key, "end") || matchesShortcut(key, "shift+g") || (key.name === "char" && key.text === "G")) toEnd();
    else if ((matchesShortcut(key, "enter") && key.alone !== false) || matchesShortcut(key, "i") || matchesShortcut(key, "c")) focus("composer");
    else if (matchesShortcut(key, "o") && state.notePick) toggleNote(state.notePick);
    else if (key.name === "char" && key.text === "n" && state.search.query) jumpMatch(1);
    else if (key.name === "char" && key.text === "N" && state.search.query) jumpMatch(-1);
    else return false;
    return true;
  }

  /** Opens a note in the conversation (a hand-back's report, a task's result, a message), or closes it. */
  function toggleNote(id: string) {
    if (state.opened.has(id)) state.opened.delete(id);
    else state.opened.add(id);
    redraw();
  }

  function clickChat(key: Key): boolean {
    if (key.mouse?.action !== "press") return false;
    const row = lastRows[state.offset + key.mouse.y - lastView.y];
    if (row?.kind === "steps") {
      toggle("showSteps");
      return true;
    }
    if (row?.opens) {
      toggleNote(row.opens);
      return true;
    }
    return false;
  }

  function ticketsKey(key: Key): boolean {
    const list = snap.tickets.inProgress;
    const i = list.findIndex((t) => t.id === state.ticketPick);
    if (matchesShortcut(key, "up") || matchesShortcut(key, "k")) state.ticketPick = list[Math.max(0, i - 1)]?.id ?? null;
    else if (matchesShortcut(key, "down") || matchesShortcut(key, "j")) state.ticketPick = list[Math.min(list.length - 1, i + 1)]?.id ?? null;
    else if ((matchesShortcut(key, "enter") || matchesShortcut(key, "space")) && key.alone !== false) {
      const t = list[Math.max(0, i)];
      if (t) aboutTicket(t);
      return true;
    } else return false;
    redraw();
    return true;
  }

  function clickTicket(key: Key, r: Rect): boolean {
    if (key.mouse?.action !== "press") return false;
    const t = snap.tickets.inProgress[key.mouse.y - r.y - 1];
    if (t) {
      state.ticketPick = t.id;
      aboutTicket(t);
    }
    return true;
  }

  function teamKey(key: Key): boolean {
    if (state.open) {
      if (isEscape(key) || matchesShortcut(key, "left") || matchesShortcut(key, "backspace")) {
        state.open = null;
        state.story = null;
        state.storyFor = null;
      } else if (matchesShortcut(key, "up") || matchesShortcut(key, "k")) state.storyOffset = Math.max(0, state.storyOffset - 1);
      else if (matchesShortcut(key, "down") || matchesShortcut(key, "j")) state.storyOffset++;
      else if (matchesShortcut(key, "pageup")) state.storyOffset = Math.max(0, state.storyOffset - 10);
      else if (matchesShortcut(key, "pagedown") || matchesShortcut(key, "space")) state.storyOffset += 10;
      else if (matchesShortcut(key, "b")) state.showBrief = !state.showBrief;
      else return false;
      redraw();
      return true;
    }
    const { picks } = teamLines(40, look!.ink, now(), "mid");
    const i = state.pick ? picks.indexOf(state.pick) : -1;
    if (matchesShortcut(key, "up") || matchesShortcut(key, "k")) state.pick = picks[Math.max(0, i - 1)] ?? null;
    else if (matchesShortcut(key, "down") || matchesShortcut(key, "j")) state.pick = picks[Math.min(picks.length - 1, i + 1)] ?? null;
    else if (matchesShortcut(key, "home")) state.pick = picks[0] ?? null;
    else if (matchesShortcut(key, "end")) state.pick = picks[picks.length - 1] ?? null;
    else if (matchesShortcut(key, "f")) state.allFinished = !state.allFinished;
    else if (((matchesShortcut(key, "enter") || matchesShortcut(key, "space")) && key.alone !== false) || matchesShortcut(key, "right")) {
      if (state.pick) openAgent(state.pick);
    } else return false;
    redraw();
    return true;
  }

  function clickTeam(key: Key, rect: Rect, k: Ink, t: number, mode: Layout["mode"]): boolean {
    if (key.mouse?.action !== "press") return false;
    if (state.open) {
      if (key.mouse.y === rect.y) {
        state.open = null;
        redraw();
      }
      return true;
    }
    const { lines } = teamLines(rect.columns, k, t, mode);
    const line = lines[state.teamOffset + key.mouse.y - rect.y];
    if (line?.agent) openAgent(line.agent);
    return true;
  }

  function keys(key: Key, frame: Frame): boolean {
    frameRef = frame;
    if (key.name === "mouse") {
      const m = key.mouse;
      if (m?.action === "press") {
        const tab = hit.tabs.find((h) => m.y === (L0().tabs?.y ?? -1) && m.x >= h.x0 && m.x < h.x1);
        if (tab) {
          state.tab = tab.tab;
          focus(tab.tab === "chat" ? "chat" : tab.tab === "team" ? "team" : "asks");
          redraw();
          return true;
        }
        if (hit.askBadge && m.y === hit.askBadge.y && m.x >= hit.askBadge.x0 && m.x < hit.askBadge.x1) {
          focus("asks");
          redraw();
          return true;
        }
        const ask = hit.asks.find((h) => h.y === m.y && m.x >= h.x0 && m.x < h.x1);
        if (ask) {
          answer(ask.q);
          return true;
        }
      }
      return false;
    }
    const composing = state.focus === "composer" || state.focus === "search" || state.focus === "palette";
    if (matchesShortcut(key, "ctrl+c")) {
      if (state.draft && state.focus === "composer") {
        setDraft("");
        state.composerNote = null;
        redraw();
        return true;
      }
      quit();
      return true;
    }
    if (matchesShortcut(key, "ctrl+k")) {
      state.palette = true;
      state.paletteQuery = "";
      state.paletteAt = 0;
      redraw();
      return true;
    }
    if (matchesShortcut(key, "f1")) {
      state.help = true;
      redraw();
      return true;
    }
    if (key.alt && key.name === "char" && /^[1-9]$/.test(key.text)) {
      answer(Number(key.text) - 1);
      return true;
    }
    if (matchesShortcut(key, "pageup") || matchesShortcut(key, "pagedown")) {
      const page = Math.max(1, lastView.rows - 2);
      scrollBy(matchesShortcut(key, "pageup") ? -page : page);
      return true;
    }
    if (isEscape(key)) {
      if (state.search.open) closeSearch();
      else if (state.open) {
        state.open = null;
        state.story = null;
        state.storyFor = null;
      } else if (state.focus === "composer") focus(L0().mode === "narrow" && state.tab !== "chat" ? (state.tab === "team" ? "team" : "asks") : "chat");
      else focus("composer");
      redraw();
      return true;
    }
    if (composing || key.name !== "char" || key.ctrl || key.alt) return false;
    if (key.alone === false) return false;
    switch (key.text) {
      case "?":
        state.help = true;
        break;
      case "/":
        openSearch();
        break;
      case "q":
        quit();
        break;
      case "t":
        toggle("showSteps");
        break;
      case "e":
        toggle("showEvents");
        break;
      case "f":
        state.allFinished = !state.allFinished;
        break;
      case "y":
        copyLastReply();
        break;
      case "L":
        cycleTheme();
        break;
      case "m":
        toggle("motion");
        break;
      case "M":
        toggle("mouse");
        break;
      case "a":
        answer(0);
        break;
      case "[":
      case "]": {
        const order: Tab[] = ["chat", "team", "asks"];
        state.tab = order[(order.indexOf(state.tab) + (key.text === "]" ? 1 : 2)) % 3];
        focus(state.tab === "chat" ? "chat" : state.tab);
        break;
      }
      default:
        if (/^[1-9]$/.test(key.text)) {
          answer(Number(key.text) - 1);
          break;
        }
        return false;
    }
    redraw();
    return true;
  }

  const L0 = () => layoutFor(frameRef?.rect.columns ?? 100, frameRef?.rect.rows ?? 30);

  return {
    view,
    keys,
    state,
    get questions() {
      return questions;
    },
    /** Connects the running app (runApp's or createTestApp's) and starts the source. */
    attach(a: { redraw(): void; focus?(id: string): boolean }) {
      app = a;
      source.start(() => {
        redraw();
      });
    },
    stop,
  };
}

// `sp cockpit <terminal>`: a narrow pane at the right of an agent's terminal (opened from the admin's terminal
// window, or sp's Agents tab) that says what the agent is on and what it costs the box: its ticket and claim, model
// and effort, tokens, the review of its last push, and everything it started, with the keys to calm that down.

import { type AppOptions, type Frame, type Key, matchesShortcut, runApp, text, truncate, widthOf, wrap } from "tui";

import { agentWork, claimText, fmtBytes, fmtTokens, isClaude, modelEffort, paneState, type Proc, projectOf, reach, reviewText, shortCmd, targetsOf } from "./core.ts";
import {
  type Action,
  act,
  capture,
  createSampler,
  delegation,
  panes,
  paneRoots,
  reviewOf,
  type Ticket,
  tickets,
  tokensOf,
} from "./sys.ts";
import { focusOn, freshPick, listMove, moveTo, Pane, type RowPick, settle } from "./focus.ts";
import { type Ask, ASK_NO, calm, coreStyle, drawAsk, drawTable, DIM, graph, GREEN, hints, meter, note, type Note, RED, type Row, THEME, YELLOW } from "./ui.ts";

/** Everything the cockpit shows. */
export type CockpitData = {
  terminal: string;
  /** Whether its terminal is open. */
  open: boolean;
  state: "working" | "asking" | "idle";
  ticket: Ticket | null;
  /** Its other tickets not done. */
  more: number;
  claim: string;
  model: string | null;
  effort: string | null;
  tokens: number | null;
  review: string;
  /** The terminal's own process: Claude, in an agent's. */
  agent: Proc | null;
  /** Whether it's Claude (else a shell, or what was started in it). */
  claude: boolean;
  /** Everything it started, busiest first. */
  work: Proc[];
  /** What it started, its CPU over the last readings (share of one core). */
  history: number[];
  cores: number;
};

export const emptyCockpit = (terminal: string): CockpitData => ({
  terminal,
  open: false,
  state: "idle",
  ticket: null,
  more: 0,
  claim: "",
  model: null,
  effort: null,
  tokens: null,
  review: "",
  agent: null,
  claude: false,
  work: [],
  history: [],
  cores: 1,
});

/** The picked process (on its process as the list is read again), a question and what had the focus before it. */
type View = { pick: RowPick; ask: (Ask & { back: string }) | null; note: Note | null };

const STATE_STYLE = { working: YELLOW, asking: RED, idle: GREEN } as const;
const STATE_WORD = { working: "● working", asking: "● asking you", idle: "● idle" } as const;

/** The cockpit as a tui app over `get()` (its data now), acting through `doIt`. */
export function cockpitApp(get: () => CockpitData, doIt: (a: Action) => Promise<string>, quit: () => void, redraw: () => void): AppOptions {
  const v: View = { pick: freshPick(), ask: null, note: null };
  let fr: Frame | null = null;
  const rows = () => {
    const d = get();
    return d.agent ? [d.agent, ...d.work] : d.work;
  };
  /** The row picked now, on its process (or the nearest when it's gone). */
  const sel = (list = rows()) => (v.pick = settle(v.pick, list.map((p) => `${p.pid}:${p.startTicks}`))).index;
  /** Asks first: the question takes the focus, on its safe answer, and gives it back after. */
  const ask = (a: Ask) => {
    v.ask = { ...a, back: fr?.focused ?? "" };
    if (fr) focusOn(fr, ASK_NO);
    return true;
  };
  function answer(yes: boolean) {
    const a = v.ask;
    if (!a) return;
    v.ask = null;
    if (fr) focusOn(fr, a.back);
    if (yes) {
      v.note = note("…", 60_000);
      sayLater(a.run());
    }
  }
  const sayLater = (p: Promise<string>) =>
    void p.then(
      (t) => ((v.note = note(t)), redraw()),
      (e: Error) => ((v.note = note(`failed: ${e.message}`)), redraw()),
    );
  const isAgent = (p: Proc) => get().agent?.pid === p.pid;
  /** Pids as targets, from the reading they were picked in. */
  const tg = (pids: number[]) => targetsOf(new Map(rows().map((x) => [x.pid, x])), pids);
  const all = () => get().work.map((p) => p.pid);

  function view(frame: Frame) {
    fr = frame;
    const d = get();
    const r = frame.rect;
    const w = r.columns;
    let y = r.y;
    // who, and what it's doing
    text(frame, r.x, y, truncate(`◆ ${d.terminal}`, w - 14, "…"), frame.theme.heading);
    const st = !d.open ? "○ closed" : d.claude ? STATE_WORD[d.state] : `○ ${d.agent?.comm ?? "shell"}`;
    text(frame, r.x + w - widthOf(st), y, st, d.open && d.claude ? STATE_STYLE[d.state] : DIM);
    y++;
    // its ticket
    if (d.ticket) {
      const lines = wrap(`#${d.ticket.id} ${d.ticket.title}`, w);
      for (const l of lines.slice(0, 2)) text(frame, r.x, y++, lines.length > 2 && l === lines[1] ? truncate(`${l} ${lines[2]}`, w, "…") : l, frame.theme.selected);
      if (lines.length === 1) y++;
      text(frame, r.x, y++, truncate(`${d.ticket.project} · ${d.ticket.status.replace("_", " ")} · ${d.claim}${d.more ? ` · +${d.more} more` : ""}`, w, "…"), DIM);
    } else {
      text(frame, r.x, y++, "no ticket claimed", DIM);
      y += 2;
    }
    // how it runs
    const how = d.claude ? `${d.model ?? "default model"} · ${d.effort ? `${d.effort} effort` : "default effort"}` : "no Claude in it";
    text(frame, r.x, y, truncate(how, w - 10, "…"), d.claude ? {} : DIM);
    if (d.tokens !== null) {
      const t = `${fmtTokens(d.tokens)} tok`;
      text(frame, r.x + w - widthOf(t), y, t, DIM);
    }
    y++;
    text(frame, r.x, y++, truncate(`review: ${d.review}`, w, "…"), /blocked/.test(d.review) ? RED : DIM);
    text(frame, r.x, y++, "─".repeat(w), DIM);
    // what it costs
    const cpu = d.work.reduce((n, p) => n + p.cpu, 0) + (d.agent?.cpu ?? 0);
    const rss = d.work.reduce((n, p) => n + p.rss, 0) + (d.agent?.rss ?? 0);
    const box = cpu / (d.cores * 100);
    meter(frame, r.x, y++, w, "CPU", box, `${Math.round(cpu)}% · ${Math.round(box * 100)}% of box`, coreStyle(box * 100 * 1.1));
    // its CPU over the last readings, each column in the meter's colour for what it was then (quiet while it's low)
    const level = (c: number) => (c / Math.max(1, d.cores)) * 1.1;
    graph(frame, { x: r.x + 4, y: y++, columns: w - 4, rows: 1 }, d.history, Math.max(100, ...d.history), (c) => (level(c) >= 30 ? coreStyle(level(c)) : calm(0)));
    const niced = d.work.filter((p) => p.nice > 0).length;
    const paused = d.work.filter((p) => p.state === "T").length;
    text(
      frame,
      r.x,
      y++,
      truncate(`MEM ${fmtBytes(rss)} · ${d.work.length} started${niced ? ` · ${niced} niced` : ""}${paused ? ` · ${paused} paused` : ""}`, w, "…"),
      paused ? YELLOW : {},
    );
    text(frame, r.x, y++, "─".repeat(w), DIM);
    // the processes
    const list = rows();
    const at = sel(list);
    const table: Row[] = list.map((p) => ({
      cells: [
        String(p.pid),
        { text: String(Math.round(p.cpu)), style: coreStyle(p.cpu) },
        fmtBytes(p.rss),
        { text: String(p.nice), style: p.nice > 0 ? DIM : {} },
        { text: p.state, style: p.state === "T" ? YELLOW : p.state === "R" ? GREEN : {} },
        isAgent(p) ? (d.claude ? "Claude (agent)" : `${p.comm} (terminal)`) : shortCmd(p.cmd),
      ],
      style: isAgent(p) ? DIM : undefined,
    }));
    const foot = 3;
    // the list, the part with the keys: its header the title (the edge while it has the focus), its gutter the first
    // column
    const area = { x: r.x + 1, y, columns: w - 1, rows: Math.max(2, r.y + r.rows - y - foot) };
    Pane.Root(frame, { id: "procs", label: "Processes", keys: listKeys }, (root) =>
      Pane.Body(root, area, (b) => {
        v.pick.offset = drawTable(
          frame,
          area,
          [
            { label: "PID", width: 6, align: "right" },
            { label: "CPU", width: 4, align: "right" },
            { label: "MEM", width: 5, align: "right" },
            { label: "NI", width: 3, align: "right" },
            { label: "S", width: 1 },
            { label: "COMMAND" },
          ],
          table,
          list.length ? at : -1,
          v.pick.offset,
          b.focused ? "focused" : "idle",
        );
      }),
    );
    if (!list.length) text(frame, area.x, y + 1, d.open ? "nothing running" : "its terminal is closed", DIM);
    const ny = r.y + r.rows - 3;
    if (v.note && v.note.until > Date.now()) text(frame, r.x, ny, truncate(v.note.text, w, "…"), v.note.bad ? RED : GREEN);
    else if (list[at] && !isAgent(list[at])) text(frame, r.x, ny, truncate(list[at].cmd, w, "…"), DIM);
    if (v.ask) {
      // the question's keys, while it holds the focus
      hints(frame, r, r.y + r.rows - 2, [
        ["y", v.ask.verb?.toLowerCase() ?? "do it"],
        ["n", "cancel"],
      ]);
      hints(frame, r, r.y + r.rows - 1, [
        ["←→", "choose"],
        ["↵", "answer"],
      ]);
      drawAsk(frame, v.ask, answer);
      return;
    }
    hints(frame, r, r.y + r.rows - 2, [
      ["n", "nice"],
      ["p", "pause"],
      ["k", "stop"],
      ["↑↓", "pick"],
    ]);
    hints(frame, r, r.y + r.rows - 1, [
      ["N P K", "the same, all of it"],
      ["q", "close"],
    ]);
  }

  /** The list's keys, while it has the focus: the moves, then the actions. */
  function listKeys(key: Key): boolean {
    const list = rows();
    const to = listMove(key, sel(list), list.length);
    if (to !== null) {
      v.pick = moveTo(v.pick, v.pick.keys, to);
      return true;
    }
    return act(key, list);
  }

  /** What isn't a move: on the picked process, or on all it started; q (or Escape) closes the pane. */
  function act(key: Key, list = rows()): boolean {
    const p = list[sel(list)];
    if (matchesShortcut(key, "q") || key.name === "escape") {
      quit();
      return true;
    }
    if (key.name !== "char" || !key.alone) return false;
    const procs = new Map(list.map((x) => [x.pid, x]));
    const tree = (x: Proc) => reach(procs, x.pid, { under: isAgent(x) });
    switch (key.text) {
      case "n": {
        if (!p) return true;
        if (isAgent(p)) return say("The terminal's own process stays as it is: N nices everything it started.");
        const nice = p.nice < 19 ? 19 : 0;
        sayLater(doIt({ kind: "nice", targets: tg(tree(p)), nice }));
        return true;
      }
      case "N": {
        const pids = all();
        if (!pids.length) return say("It hasn't started anything.");
        const nice = get().work.every((x) => x.nice >= 19) ? 0 : 19;
        sayLater(doIt({ kind: "nice", targets: tg(pids), nice }));
        return true;
      }
      case "p": {
        if (!p) return true;
        if (isAgent(p)) return say("Pausing it would freeze the terminal: P pauses what it started.");
        sayLater(doIt({ kind: "signal", targets: tg(tree(p)), signal: p.state === "T" ? "SIGCONT" : "SIGSTOP" }));
        return true;
      }
      case "P": {
        const pids = all();
        if (!pids.length) return say("It hasn't started anything.");
        const paused = get().work.some((x) => x.state === "T");
        sayLater(doIt({ kind: "signal", targets: tg(pids), signal: paused ? "SIGCONT" : "SIGSTOP" }));
        return true;
      }
      case "k": {
        if (!p) return true;
        if (isAgent(p)) return say("To stop it, close its terminal in the admin.");
        const pids = tree(p);
        return ask({
          title: "Stop this?",
          lines: [truncate(p.cmd, 60, "…"), `${pids.length} process${pids.length === 1 ? "" : "es"}: SIGTERM, then SIGKILL after 3 s.`],
          verb: "Stop",
          run: () => doIt({ kind: "terminate", targets: tg(pids) }),
        });
      }
      case "K": {
        const pids = all();
        if (!pids.length) return say("It hasn't started anything.");
        return ask({
          title: "Stop everything it started?",
          lines: [`${pids.length} process${pids.length === 1 ? "" : "es"} under ${get().terminal}; ${get().claude ? "Claude" : "the terminal"} itself stays.`, "SIGTERM, then SIGKILL after 3 s."],
          verb: "Stop all",
          run: () => doIt({ kind: "terminate", targets: tg(pids) }),
        });
      }
    }
    return false;
  }

  function say(t: string) {
    v.note = note(t);
    return true;
  }

  // what the list didn't take (with nothing in it, say): the same actions
  return { view, keys: (key) => act(key), theme: THEME };
}

/** The real cockpit: reads the box every 2 s (the slower parts less often) and draws. */
export async function runCockpit(terminal: string) {
  let session = `admin-${terminal}`;
  const sampler = createSampler();
  let data = emptyCockpit(terminal);
  let slow = { at: 0, ticket: null as Ticket | null, more: 0, delegation: null as string | null, review: "", tokens: null as number | null };
  let pane = { at: 0, text: "" };

  const app = runApp({
    ...cockpitApp(
      () => data,
      (a) => act(a),
      () => app.stop(),
      () => app.redraw(),
    ),
  });

  async function refresh() {
    const all = await panes();
    // Its terminal renamed since it started (made the Chief of Staff, say): its own pane says what it's called now.
    const own = all.find((p) => p.id === process.env.TMUX_PANE);
    if (own && own.session !== session) {
      session = own.session;
      terminal = own.terminal;
      slow.at = 0;
      pane.at = 0;
    }
    const main = all.find((p) => p.session === session && p.main);
    const snap = sampler.sample(paneRoots(all));
    const now = Date.now();
    if (!main) {
      data = { ...emptyCockpit(terminal), cores: snap.cores, ticket: slow.ticket, claim: slow.ticket ? claimText(slow.ticket, false, now) : "" };
      app.redraw();
      return;
    }
    if (now - pane.at > 4000) pane = { at: now, text: await capture(session, 300) };
    const project = projectOf(main.cwd) ?? "";
    if (now - slow.at > 15_000) {
      const mine = await tickets(terminal);
      const ticket = mine.find((t) => t.status === "in_progress") ?? mine[0] ?? null;
      const rv = reviewOf(ticket?.project ?? project);
      slow = {
        at: now,
        ticket,
        more: Math.max(0, mine.length - 1),
        delegation: ticket ? await delegation(ticket.id) : null,
        review: reviewText(rv.last, rv.live, now),
        tokens: tokensOf(session),
      };
    }
    // Claude (the pane's process, or a shell's child), and what it started; the shell it runs in is neither
    const aw = agentWork(snap.procs, main.pid);
    const agent = aw.agent;
    const work = aw.work.map((pid) => snap.procs.get(pid)!).sort((a, b) => b.cpu - a.cpu || b.rss - a.rss);
    const me = modelEffort(agent ? sampler.argvOf(agent.pid, agent.startTicks) : [], pane.text, slow.delegation);
    const cpu = work.reduce((n, p) => n + p.cpu, 0) + (agent?.cpu ?? 0);
    data = {
      terminal,
      open: true,
      state: paneState(pane.text.split("\n").slice(-40).join("\n")),
      ticket: slow.ticket,
      more: slow.more,
      claim: slow.ticket ? claimText(slow.ticket, true, now) : "",
      model: me.model,
      effort: me.effort,
      tokens: slow.tokens,
      review: slow.review,
      agent,
      claude: !!agent && isClaude(agent),
      work,
      history: [...data.history, cpu].slice(-120),
      cores: snap.cores,
    };
    app.redraw();
  }

  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    refresh()
      .catch(() => {})
      .finally(() => (busy = false));
  };
  tick();
  const timer = setInterval(tick, 2000);
  await app.done();
  clearInterval(timer);
}

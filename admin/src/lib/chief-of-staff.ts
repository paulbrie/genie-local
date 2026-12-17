// The Chief of Staff: the one terminal (at most) the owner runs as the Claude session that delegates to the other
// agents. It comes first wherever terminals are listed to pick from (listTerminals' order, so the sidebar, ⌘K, the
// Terminals page, the phone's switcher, the extension's picker; and where a list is sorted again: Home's Terminals
// widget, a ticket's Delegate to), and the sidebar gives it a row of its own (chief-of-staff-row.tsx). Recognised by a
// mark on its tmux session (CHIEF_OPTION, set and taken off from a terminal's right-click: setChiefOfStaff in
// task-delegate.ts, by chiefPlan), which tmux keeps with the session through a rename; with no mark anywhere, the
// terminal named "Chief of Staff" is it, unless it was taken off. Made it, a terminal is renamed "Chief of Staff" (and
// gets its own name back when it stops being it). It takes tickets whatever it's doing (delegateRule,
// delegate-options.ts). Pure, so chief-of-staff.test.ts runs it directly.

/** What it's called, on its row and in the menus. */
export const CHIEF_TITLE = "Chief of Staff";

/**
 * The tmux user option on its session: "1", it is the one; "0", it was taken off (so the one named "Chief of Staff"
 * isn't, either); unset on every other.
 */
export const CHIEF_OPTION = "@spiridus-chief";

/** A session as far as this goes: its name (without the admin- prefix) and its CHIEF_OPTION ("" or null: unset). */
export type ChiefMarked = { name: string; mark?: string | null };

/** The name it's known by with no mark anywhere: "Chief of Staff" in any case, its words apart by spaces, - or _. */
export function isChiefName(name: string): boolean {
  return /^chief[\s_-]+of[\s_-]+staff$/i.test(name.trim());
}

/**
 * The Chief of Staff among `sessions` (oldest first, as listTerminals sorts them), by name, or null: the one marked
 * (the oldest, should two be: chiefPlan keeps it to one), else the first named so that wasn't taken off.
 */
export function chiefOf(sessions: readonly ChiefMarked[]): string | null {
  const marked = sessions.find((s) => s.mark === "1");
  if (marked) return marked.name;
  return sessions.find((s) => isChiefName(s.name) && s.mark !== "0")?.name ?? null;
}

/**
 * The tmux user option keeping the name a terminal had before it became the Chief of Staff and took CHIEF_TITLE as its
 * own (chiefPlan), so that it gets it back when it stops being it; unset on every other.
 */
export const CHIEF_WAS_OPTION = "@spiridus-chief-was";

/** What a terminal that loses the name CHIEF_TITLE is called when the name it had before isn't known (or is taken). */
export const FORMER_TITLE = `former ${CHIEF_TITLE}`;

/** `base` if no terminal has it, else `base 2`, `base 3`…: the first free one (64 characters at most, as a name). */
export function freeName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  const stem = base.slice(0, 60).trimEnd();
  for (let i = 2; ; i++) if (!taken.has(`${stem} ${i}`)) return `${stem} ${i}`;
}

/** A session as setting or removing the Chief of Staff sees it: also the name it had before (CHIEF_WAS_OPTION). */
export type ChiefSession = ChiefMarked & { was?: string | null };

/**
 * One step of it, run in order: a rename (the terminal's tickets go with it: task-delegate.ts renameAgent), or one of
 * the session's options set ("1", "0", a name) or unset (null). A step names the session as it's called when it runs.
 */
export type ChiefStep =
  | { rename: string; to: string }
  | { session: string; option: typeof CHIEF_OPTION | typeof CHIEF_WAS_OPTION; value: string | null };

/**
 * Making `name` the Chief of Staff (`on`) or taking it off, as steps (setChiefOfStaff in task-delegate.ts runs them).
 * On: the terminal called CHIEF_TITLE, if another one is (the one before, or one taken off that kept the name), gets
 * the name it had before back, or a free one, first, and its tickets go with it; then every other mark goes and this
 * one gets it (never two at once); then it keeps its own name (CHIEF_WAS_OPTION) and takes CHIEF_TITLE, with its
 * tickets. Marked before it's renamed: a rename refused leaves it the Chief of Staff under its own name. Off: "0" on
 * it, which keeps it off under any name (an unmarked "Chief of Staff" would count as it); then, still called
 * CHIEF_TITLE, it gets the name it had before back if that's free, else keeps the one it has.
 */
export function chiefPlan(sessions: readonly ChiefSession[], name: string, on: boolean): ChiefStep[] {
  const taken = new Set(sessions.map((s) => s.name));
  const me = sessions.find((s) => s.name === name);
  const steps: ChiefStep[] = [];
  if (!on) {
    steps.push({ session: name, option: CHIEF_OPTION, value: "0" });
    let now = name;
    if (me?.was && name === CHIEF_TITLE && !taken.has(me.was)) {
      steps.push({ rename: name, to: me.was });
      now = me.was;
    }
    if (me?.was) steps.push({ session: now, option: CHIEF_WAS_OPTION, value: null });
    return steps;
  }
  const holder = name === CHIEF_TITLE ? undefined : sessions.find((s) => s.name === CHIEF_TITLE);
  let holderNow = "";
  if (holder) {
    holderNow = freeName(holder.was && holder.was !== CHIEF_TITLE ? holder.was : FORMER_TITLE, taken);
    steps.push({ rename: CHIEF_TITLE, to: holderNow });
    if (holder.was) steps.push({ session: holderNow, option: CHIEF_WAS_OPTION, value: null });
  }
  for (const s of sessions) {
    if (s.name === name || s.mark !== "1") continue;
    const now = s === holder ? holderNow : s.name;
    steps.push({ session: now, option: CHIEF_OPTION, value: null });
    if (s.was && s !== holder) steps.push({ session: now, option: CHIEF_WAS_OPTION, value: null });
  }
  steps.push({ session: name, option: CHIEF_OPTION, value: "1" });
  if (name !== CHIEF_TITLE) {
    steps.push({ session: name, option: CHIEF_WAS_OPTION, value: name });
    steps.push({ rename: name, to: CHIEF_TITLE });
  }
  return steps;
}

/** The Chief of Staff first, the rest after it in the order given (a sort made before stays). */
export function chiefFirst<T>(list: readonly T[], isChief: (item: T) => boolean): T[] {
  const i = list.findIndex(isChief);
  return i <= 0 ? [...list] : [list[i], ...list.slice(0, i), ...list.slice(i + 1)];
}

/**
 * The sidebar's Terminals: the Chief of Staff on its own row whatever it's doing (at a bare shell too), then the
 * others at work (not idle at a shell prompt), in the order given.
 */
export function sidebarTerminals<T extends { status: string; chief?: boolean }>(
  list: readonly T[],
): { chief: T | null; others: T[] } {
  const chief = list.find((t) => t.chief) ?? null;
  return { chief, others: list.filter((t) => t !== chief && t.status !== "idle") };
}

/** How many of its agents the sidebar's group shows; the rest are counted on its last row. */
export const TEAM_SHOWN = 6;

/** An agent of its session, as GET /api/claude/team sends it (AgentSummary, agent-team-core.ts), as far as this goes. */
export type TeamMember = {
  id: string;
  title: string;
  role: string;
  state: string;
  startedAt: string | null;
};

/**
 * The sidebar's group under the Chief of Staff: its agents at work (running, or quiet mid-task: the Agents overlay's
 * live ones), running first, advisors before workers, then in the order they started; at most `cap` of them, the
 * others in `more`, and those that ended (done, failed, stopped) counted in `finished`. Its subagents are all it has:
 * no terminal of its own is recorded as started by it or holding a ticket it delegated.
 */
export function chiefTeam<T extends TeamMember>(
  agents: readonly T[],
  cap = TEAM_SHOWN,
): { shown: T[]; more: number; finished: number; live: number } {
  const rank = (a: T) => (a.state === "running" ? 0 : 1) * 2 + (a.role === "advisor" ? 0 : 1);
  const live = agents
    .filter((a) => a.state === "running" || a.state === "quiet")
    .sort((a, b) => rank(a) - rank(b) || (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || a.id.localeCompare(b.id));
  return { shown: live.slice(0, cap), more: Math.max(0, live.length - cap), finished: agents.length - live.length, live: live.length };
}

/** How many agents its pane's footer says run in the background ("2 agents, 1 shell" → 2), 0 when it says none. */
export function footerAgents(background: string | null | undefined): number {
  const m = background?.match(/\b(\d+) (?:local |background )?agents?\b/);
  return m ? Number(m[1]) : 0;
}

/** The short name of an agent's model family ("Opus"), or null for another model. */
export function familyLabel(family: string | null | undefined): string | null {
  return family === "fable" ? "Fable" : family === "opus" ? "Opus" : family === "sonnet" ? "Sonnet" : family === "haiku" ? "Haiku" : null;
}

/**
 * The words under its name in the sidebar: what it's doing, and what it has running in the background ("2 agents",
 * "1 shell"), as the pane's footer counts them.
 */
export function chiefState(status: string, background?: string | null): string {
  const doing =
    status === "claude-input"
      ? "waiting for you"
      : status === "claude-working"
        ? "working"
        : status === "claude-background"
          ? "in the background"
          : status === "claude-idle"
            ? "ready"
            : status === "busy"
              ? "running a command"
              : "at a shell prompt";
  // ("work": something running the footer didn't count)
  return background && background !== "work" ? `${doing} · ${background}` : doing;
}

// The team as the rail shows it: the agents at work as a tree under the chief of staff (who started whom), the
// advisors first, then the rest as they started; and those that finished, the latest first. Pure, so team.test.ts
// runs it directly.

import type { Agent } from "./model.ts";

export const isLive = (a: Pick<Agent, "state">) => a.state === "running" || a.state === "quiet";

export type TeamLine = {
  agent: Agent;
  depth: number;
  /** the tree's lines before its mark on its first row: "│ ├─" */
  lead: string;
  /** before its second row (what it's doing): the lines carried down */
  under: string;
};

const order = (a: Agent, b: Agent) =>
  (a.role === "advisor" ? 0 : 1) - (b.role === "advisor" ? 0 : 1) || (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id);

/** The agents at work as a tree, in drawing order. A helper whose parent isn't at work hangs under the chief of staff. */
export function liveTree(agents: readonly Agent[]): TeamLine[] {
  const live = agents.filter(isLive);
  const ids = new Set(live.map((a) => a.id));
  const kids = new Map<string | null, Agent[]>();
  for (const a of live) {
    const p = a.parent && ids.has(a.parent) && a.parent !== a.id ? a.parent : null;
    kids.set(p, [...(kids.get(p) ?? []), a]);
  }
  for (const list of kids.values()) list.sort(order);
  const out: TeamLine[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, carried: string, depth: number) => {
    const list = kids.get(parent) ?? [];
    list.forEach((a, i) => {
      if (seen.has(a.id)) return;
      seen.add(a.id);
      const last = i === list.length - 1;
      const hasKids = (kids.get(a.id) ?? []).some((k) => !seen.has(k.id));
      out.push({ agent: a, depth, lead: `${carried}${last ? "└─" : "├─"}`, under: `${carried}${last ? "  " : "│ "}${hasKids ? "│ " : "  "}` });
      walk(a.id, `${carried}${last ? "  " : "│ "}`, depth + 1);
    });
  };
  walk(null, "", 0);
  // (a loop of parents leaves some unreached: under the chief of staff, then)
  for (const a of live) if (!seen.has(a.id)) out.push({ agent: a, depth: 0, lead: "└─", under: "    " });
  return out;
}

/** Those that finished, failed or stopped, the latest first. */
export function finished(agents: readonly Agent[]): Agent[] {
  return agents.filter((a) => !isLive(a)).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

/** The mark of an agent: its role's shape, how it is. `frame` turns a running one's. */
export function agentMark(a: Pick<Agent, "role" | "state">, frame: number | null): string {
  if (a.state === "done") return "✓";
  if (a.state === "failed") return "✕";
  if (a.state === "stopped") return "■";
  if (a.state === "quiet") return a.role === "advisor" ? "◇" : "◌";
  if (frame === null) return a.role === "advisor" ? "◆" : "●";
  return a.role === "advisor" ? "◆◈◇◈"[frame % 4] : "◐◓◑◒"[frame % 4];
}

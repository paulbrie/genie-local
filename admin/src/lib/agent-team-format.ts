/**
 * Small pure helpers for an agent's labels and numbers (the sidebar's agents under the Chief of Staff row, a staffer's
 * details): labels told apart, durations and token counts. Safe for the browser (the transcript side is
 * agent-team-core.ts, server-only). The star layout that once drew them as a constellation went with the Agents overlay.
 */

/** a node's label shows about this much of its title: two titles with the same first characters read alike */
export const LOOKALIKE = 40;

/**
 * The nodes' labels, told apart where their titles read alike (two briefs that open the same way): the title's first
 * two words, then from the word before the one where it parts from the others ("Goal: we … set B (the pumping…");
 * one the same word for word as another, its place among them by start ("#2 Goal: …"). The others: their titles.
 */
export function distinctLabels(items: { title: string; startedAt: string | null }[]): string[] {
  const key = (t: string) => t.slice(0, LOOKALIKE).toLowerCase();
  const words = items.map((a) => a.title.split(/\s+/).filter(Boolean));
  const same = (i: number, j: number, k: number) => words[i][k].toLowerCase() === words[j][k]?.toLowerCase();
  return items.map((a, i) => {
    const alike = items.flatMap((b, j) => (j !== i && key(b.title) === key(a.title) ? [j] : []));
    if (!alike.length) return a.title;
    let common = 0;
    for (const j of alike) {
      let k = 0;
      while (k < words[i].length && same(i, j, k)) k++;
      common = Math.max(common, k);
    }
    if (common >= words[i].length) {
      const started = (j: number) => Date.parse(items[j].startedAt ?? "") || 0;
      const twins = [i, ...alike.filter((j) => words[j].length === words[i].length && words[i].every((_, k) => same(i, j, k)))];
      twins.sort((x, y) => started(x) - started(y) || x - y);
      return `#${twins.indexOf(i) + 1} ${a.title}`;
    }
    const from = common - 1;
    return from <= 2 ? a.title : `${words[i].slice(0, 2).join(" ")} … ${words[i].slice(from).join(" ")}`;
  });
}

/** "45s", "4m 12s", "1h 03m", "2d 4h". */
export function formatDuration(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "980", "12.3k", "1.2M". */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n || 0)));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

// Pure (tested): a review finding as a ticket in the project's Tasks. A finding is known by its file and title (its line
// moves as code does), so the same one found again on a later push goes to the ticket already open for it.

import type { Finding } from "./core.mjs";

/** What a finding is known by: its file and title, as 8 hex digits (FNV-1a). */
export function findingKey(f: Pick<Finding, "file" | "title">): string {
  const s = `${f.file.trim()}\n${f.title.trim().toLowerCase().replace(/\s+/g, " ")}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** The line a finding's ticket ends with, which is how it's found again. */
export const ticketMarker = (resultId: string, key: string) => `(From Spiridush's review before push ${resultId}, finding ${key}.)`;

const MARKER_RE = /\(From Spiridush's review before push [\w-]+, finding ([0-9a-f]{8})\.\)/g;

/** The findings a ticket's description is for (their keys). */
export function markerKeys(description: string | null | undefined): string[] {
  return [...(description ?? "").matchAll(MARKER_RE)].map((m) => m[1]);
}

/** The review a finding came from, as much of it as the ticket says. */
export type ReviewOf = { id: string; at: string; repo: string; branch: string; head: string; commits: string[] };

/** A finding's ticket: its title and what it says. */
export function findingTicket(r: ReviewOf, f: Finding): { title: string; description: string } {
  const when = r.at.replace("T", " ").slice(0, 16) + " UTC";
  const n = r.commits.length;
  const where = `${f.file}${f.line ? `:${f.line}` : ""}`;
  const lines = [
    `The review before push found this in a push of \`${r.branch}\` (${n} commit${n === 1 ? "" : "s"}, head ${r.head.slice(0, 8)}), ${when}. Severity: ${f.severity}.`,
    "",
    `**\`${where}\`** in \`${r.repo}\``,
    "",
    f.detail.trim(),
  ];
  if (n) {
    lines.push("", "Commits reviewed:", ...r.commits.slice(0, 10).map((c) => `- ${c.split("\n")[0]}`));
    if (n > 10) lines.push(`- and ${n - 10} more`);
  }
  lines.push("", ticketMarker(r.id, findingKey(f)));
  return { title: `Review (${f.severity}): ${f.title}`.slice(0, 200), description: lines.join("\n") };
}

// Pure (tested): a bug report or an idea from someone using the admin, as the Genie tracker issue it becomes and the
// notice the project's admins get (src/app/api/feedback/route.ts sends both through src/lib/genie-mcp.ts).

export const FEEDBACK_KINDS = ["bug", "idea"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_TITLE_MAX = 140;
export const FEEDBACK_BODY_MAX = 5000;

/** What the report carries besides the person's words: who, where, on what. */
export type FeedbackContext = {
  /** The person's email, or null for the shared admin login. */
  who: string | null;
  /** The admin page it was sent from (its address). */
  page: string | null;
  /** This server, as people know it (its public origin, or host). */
  server: string | null;
  /** The commit the running admin was built from. */
  build: string | null;
  /** The browser, in words. */
  browser: string | null;
  /** The window, e.g. "1440×900". */
  screen: string | null;
  when: Date;
};

const KIND_WORD: Record<FeedbackKind, string> = { bug: "Bug", idea: "Idea" };

/**
 * The tracker issue: a title marked with the kind, the person's words first, then the context as a list. A bug goes on
 * the active board (todo); an idea to the backlog, as the tracker's own guidance has it.
 */
export function feedbackIssue(kind: FeedbackKind, title: string, body: string, ctx: FeedbackContext): { title: string; description: string; status: "todo" | "backlog" } {
  const t = title.trim().replace(/\s+/g, " ").slice(0, FEEDBACK_TITLE_MAX);
  const lines = [
    `**From:** ${ctx.who ?? "the shared admin login"}`,
    `**Server:** ${ctx.server ?? "unknown"}`,
    ctx.page ? `**Page:** ${ctx.page}` : null,
    `**Admin build:** ${ctx.build ?? "unknown"}`,
    ctx.browser ? `**Browser:** ${ctx.browser}${ctx.screen ? ` (${ctx.screen})` : ""}` : null,
    `**Sent:** ${ctx.when.toISOString()}`,
  ].filter((l): l is string => l !== null);
  const words = body.trim().slice(0, FEEDBACK_BODY_MAX);
  return {
    title: `[${KIND_WORD[kind]}] ${t}`,
    description: `${words || "(no details given)"}\n\n---\n_Reported from the Spiridush admin._\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`,
    status: kind === "bug" ? "todo" : "backlog",
  };
}

/** The issue's ref in the tracker's answer ("TER-42"), if it names one. */
export function refOf(answer: string): string | null {
  return /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/.exec(answer)?.[1] ?? null;
}

/** The notice for the admins: an email's subject and body, and the chat line (both say the same). */
export function feedbackNotice(kind: FeedbackKind, title: string, body: string, ctx: FeedbackContext, ref: string | null): { subject: string; body: string; chat: string } {
  const what = kind === "bug" ? "A bug report" : "An idea";
  const who = ctx.who ?? "the shared admin login";
  const where = ctx.server ?? "a Spiridush server";
  const head = `${what} from ${who} on ${where}${ref ? `, filed as ${ref}` : ""}: ${title.trim()}`;
  const words = body.trim() ? `\n\n${body.trim().slice(0, 1500)}${body.trim().length > 1500 ? "…" : ""}` : "";
  return {
    subject: `[Spiridush ${KIND_WORD[kind].toLowerCase()}] ${title.trim().slice(0, 100)}`,
    body: `${head}${words}${ctx.page ? `\n\nPage: ${ctx.page}` : ""}\nAdmin build: ${ctx.build ?? "unknown"}\n`,
    chat: `${head}${words}`,
  };
}

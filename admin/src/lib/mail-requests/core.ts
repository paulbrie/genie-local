// Requests to this server by email: the rules, pure (core.test.ts). The server's mailbox lives in the Genie manager
// (genie-mail); the admin reads it with mail_inbox (poller.ts) and decides here, for each mail, who sent it, what
// right they have by email, on which project, and what would happen. While Settings → Email says "only log", every
// decision is only logged ("would create a request on shop"); once it says "create requests and answer", mail
// received from then on is acted on (act-core.ts, work.ts). See AGENTS.md "Requests by email".
//
// Who sent a mail is only ever the manager's own sender check: `verdict.verified === true` with code "verified",
// and the address it checked, `verdict.from`. Never the From header's address, its display name, Reply-To or Cc.

import { z } from "zod";

// ─── Rights ─────────────────────────────────────────────────────────────────

/** A right by email, null meaning off: `ticket` makes a request, `delegate` also starts work (after a code). */
export const MAIL_ROLES = ["ticket", "delegate"] as const;
export type MailRole = (typeof MAIL_ROLES)[number];

export const MAIL_ROLE_LABELS: Record<MailRole | "off", string> = {
  off: "Off",
  ticket: "Can ask",
  delegate: "Can ask and start work",
};

export const MAIL_ROLE_HELP: Record<MailRole | "off", string> = {
  off: "Their mail is ignored.",
  ticket: "Their mail becomes a request on the project. Nothing starts until you start it.",
  delegate:
    "Will also start an agent, after they reply with a code we send them; not yet: for now it's the same as Can ask. An agent works on this server with wide access: give this only to people you'd let use the server.",
};

/** Why a portal person can't be given "Can ask and start work" yet (the owner's decision, 2026-12-17). */
export const DELEGATE_ADMINS_ONLY =
  "Starting work by email is for this server's users (Settings → Users) only, for now: an agent works on this server with wide access.";

/** The most a portal person gets by email for now, whatever is stored: requests, never starting work. */
export const PORTAL_MAIL_MAX: MailRole = "ticket";

/** The warning beside the address field: the right goes to whoever reads that mailbox. */
export const ADDRESS_WARNING = "Whoever owns this address gets the right. Check it letter by letter.";

const rank = (r: MailRole | null) => (r === null ? 0 : MAIL_ROLES.indexOf(r) + 1);
const lower = (a: MailRole | null, b: MailRole | null): MailRole | null => (rank(a) <= rank(b) ? a : b);

export function parseMailRole(v: unknown): MailRole | null {
  return typeof v === "string" && (MAIL_ROLES as readonly string[]).includes(v) ? (v as MailRole) : null;
}

/** The portal role a mail right is weighed against ("read" = "Can look": nothing by email). */
const PORTAL_AS_MAIL: Record<string, MailRole | null> = { read: null, ticket: "ticket", delegate: "delegate" };

/**
 * A portal person's right by email: the lower of their email right and their portal role, so lowering one lowers
 * both; none once their access ended; never more than PORTAL_MAIL_MAX for now.
 */
export function portalMailRight(p: { mailRole: string | null; role: string; revoked: boolean }): MailRole | null {
  if (p.revoked) return null;
  return lower(lower(parseMailRole(p.mailRole), PORTAL_AS_MAIL[p.role] ?? null), PORTAL_MAIL_MAX);
}

/** An admin user's right by email: their own, on every project; none while disabled. */
export function adminMailRight(a: { mailRole: string | null; enabled: boolean }): MailRole | null {
  return a.enabled ? parseMailRole(a.mailRole) : null;
}

// ─── Addresses ──────────────────────────────────────────────────────────────

const ADDRESS_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A plain address, lowercase, or null for anything else (a name, two addresses, spaces, quotes, an IP literal). */
export function normalizeAddress(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const a = s.trim().toLowerCase();
  if (a.length > 254 || !ADDRESS_RE.test(a)) return null;
  return a.split("@")[0].length <= 64 ? a : null;
}

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);

/** Whether `address` is on `domain` or under it. */
export function onDomain(address: string, domain: string): boolean {
  const d = domainOf(address);
  return d === domain || d.endsWith(`.${domain}`);
}

/** A slug that can be an address tag as it is (lowercase letters, digits, dot, dash, underscore). */
export function tagOf(slug: string): string | null {
  const t = slug.toLowerCase();
  return /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(t) && !t.includes("..") ? t : null;
}

/** The project's address: the server's with +slug (`paul-2+shop@spiridu.sh`); null when the slug can't be a tag. */
export function projectAddress(mailbox: string, slug: string): string | null {
  const box = normalizeAddress(mailbox);
  const tag = tagOf(slug);
  if (!box || !tag) return null;
  const at = box.lastIndexOf("@");
  return `${box.slice(0, at)}+${tag}${box.slice(at)}`;
}

/** An address split against the server's mailbox: whether it is the mailbox (+tag aside), and its tag. */
export function addressTag(address: string | null | undefined, mailbox: string): { ours: boolean; tag: string | null } {
  const a = normalizeAddress(address);
  const box = normalizeAddress(mailbox);
  if (!a || !box) return { ours: false, tag: null };
  const at = a.lastIndexOf("@");
  const local = a.slice(0, at);
  const plus = local.indexOf("+");
  const base = plus < 0 ? local : local.slice(0, plus);
  if (`${base}${a.slice(at)}` !== box) return { ours: false, tag: null };
  return { ours: true, tag: plus < 0 ? null : local.slice(plus + 1) || null };
}

/**
 * The project tag the mail names: the envelope's (the address this copy came to) and the one in its To or Cc must be
 * the same, and the only one there. `mismatch` when they name different ones, or To/Cc names several: never guessed.
 */
export function agreedTag(m: { envelope_to: string | null; to: MailAddress[]; cc: MailAddress[] }, mailbox: string): { tag: string | null; mismatch: boolean } {
  const env = addressTag(m.envelope_to, mailbox);
  const named = new Set<string>();
  for (const a of [...m.to, ...m.cc]) {
    const t = addressTag(a.address, mailbox);
    if (t.ours && t.tag) named.add(t.tag);
  }
  if (!env.tag) return { tag: null, mismatch: named.size > 0 };
  if (named.size === 1 && named.has(env.tag)) return { tag: env.tag, mismatch: false };
  return { tag: null, mismatch: true };
}

// ─── What the manager sends ─────────────────────────────────────────────────

const str = (max: number) => z.string().max(max);
const AddressSchema = z.object({ address: str(400), name: str(400).optional().default("") });
export type MailAddress = z.infer<typeof AddressSchema>;

/** The sender check as the manager stored it: only what the admin reads, each field checked. */
const VerdictSchema = z.object({
  verified: z.boolean(),
  code: str(40),
  reason: str(1000).optional().default(""),
  domain: str(255).nullable().optional().default(null),
  automatic: z.boolean().optional().default(false),
  from: str(400).nullable().optional().default(null),
});
export type Verdict = z.infer<typeof VerdictSchema>;

const AttachmentSchema = z.object({
  filename: str(1000).optional().default(""),
  content_type: str(200).optional().default(""),
  size: z.number().nonnegative().optional().default(0),
  stored: z.boolean().optional().default(false),
  inline: z.boolean().optional().default(false),
});

const MessageSchema = z.object({
  id: z.string().min(1).max(100),
  thread_id: str(100).nullable().optional().default(null),
  message_id: str(998).nullable().optional().default(null),
  received_at: str(64),
  ready_at: str(64).nullable().optional().default(null),
  from: AddressSchema.nullable().optional().default(null),
  envelope_to: str(400).nullable().optional().default(null),
  to: z.array(AddressSchema).max(500).optional().default([]),
  cc: z.array(AddressSchema).max(500).optional().default([]),
  subject: str(10_000).optional().default(""),
  text: str(100_000).optional().default(""),
  text_truncated: z.boolean().optional().default(false),
  html_only: z.boolean().optional().default(false),
  verdict: z.unknown().optional(),
  attachments: z.array(AttachmentSchema).max(200).optional().default([]),
});

export type InboxMessage = Omit<z.infer<typeof MessageSchema>, "verdict"> & { verdict: Verdict | null; receivedAt: Date };

export type InboxPage = {
  mailbox: string;
  messages: InboxMessage[];
  /** Messages that couldn't be read: their id when it could be, to log them as such. */
  unreadable: { id: string | null }[];
  next: string;
  more: boolean;
};

const CURSOR_RE = /^[\x21-\x7e]{1,200}$/;

/** One mail_inbox answer (its structuredContent), each message checked alone; null when the answer itself isn't one. */
export function parseInboxPage(structured: unknown): InboxPage | null {
  if (!structured || typeof structured !== "object" || Array.isArray(structured)) return null;
  const s = structured as Record<string, unknown>;
  const mailbox = normalizeAddress(s.mailbox);
  if (!mailbox || typeof s.next !== "string" || !CURSOR_RE.test(s.next) || !Array.isArray(s.messages)) return null;
  if (s.messages.length > 200) return null;
  const messages: InboxMessage[] = [];
  const unreadable: { id: string | null }[] = [];
  for (const raw of s.messages) {
    const m = MessageSchema.safeParse(raw);
    const receivedAt = m.success ? new Date(m.data.received_at) : null;
    if (!m.success || !receivedAt || Number.isNaN(receivedAt.getTime())) {
      const id = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : null;
      unreadable.push({ id: typeof id === "string" && id.length > 0 && id.length <= 100 ? id : null });
      continue;
    }
    const v = m.data.verdict == null ? null : VerdictSchema.safeParse(m.data.verdict);
    messages.push({ ...m.data, verdict: v && v.success ? v.data : null, receivedAt });
  }
  return { mailbox, messages, unreadable, next: s.next, more: s.more === true };
}

// ─── Text ───────────────────────────────────────────────────────────────────

/** Characters that hide or reorder text, and controls (a newline aside, in `cleanText`). */
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|[\u{e0000}-\u{e007f}]/gu;

/** One clean line of at most `max` characters: controls and hidden characters gone, whitespace folded. */
export function cleanLine(s: string, max: number): string {
  const t = s.replace(/[\r\n\t]+/g, " ").replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Text of at most `max` characters, its lines kept, controls and hidden characters gone. */
export function cleanText(s: string, max: number): string {
  const t = s.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(INVISIBLE, "").replace(/\n{4,}/g, "\n\n\n").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** A stranger's subject for the log: runs of 4 or more digits masked (sign-up codes, phone numbers). */
export function maskDigits(s: string): string {
  return s.replace(/\d{4,}/g, "••••");
}

/** The subject as a request title would have it: one clean line, 120 characters. */
export const titleOf = (subject: string) => cleanLine(subject, 120);

const FORWARD_START = /^\s*(?:-{2,}\s*(?:Forwarded message|Mesaj redirecționat|Message transféré|Weitergeleitete Nachricht)\s*-{2,}|Begin forwarded message:|-{2,}\s*Forwarded by)/i;
const ORIGINAL_START = /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i;
const ON_WROTE = /^\s*On\b.{0,300}\bwrote:\s*$/i;
const HEADER_BLOCK = /^\s*(?:From|De|Von):\s.+$/i;
const SENT_LINE = /^\s*(?:Sent|Date|Trimis|Gesendet|Envoyé):\s/i;
const SUBJECT_LINE = /^\s*(?:Subject|Subiect|Betreff|Objet):\s/i;
const FWD_SUBJECT = /^\s*(?:fwd?|tr|wg)\s*:/i;

export type SplitBody = {
  /** What they wrote themselves: before any quote, forward or signature. */
  own: string;
  /** Lines of quoted earlier mail dropped ("> …", "On … wrote:", "Original Message" and what follows). */
  quoted: number;
  /** Forwarded text (others' words), kept apart; null when none was found. */
  forwarded: string | null;
};

/**
 * The mail's text split into their own words, quoted earlier mail (dropped, counted) and forwarded text (kept apart:
 * others' words, information only). A guess: a reply written below the quote, or a forward without the usual line,
 * comes out wrong. A subject starting "Fwd:" counts as forwarded whatever the text.
 */
export function splitBody(text: string, subject = ""): SplitBody {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const own: string[] = [];
  let quoted = 0;
  let forwarded: string | null = null;
  const fwdSubject = FWD_SUBJECT.test(subject);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FORWARD_START.test(line)) {
      forwarded = lines.slice(i + 1).join("\n").trim();
      break;
    }
    // an Outlook header block (From:, then Sent: or Date:, then Subject:), or the line of underscores above it, starts
    // the earlier mail: forwarded when the subject says so, else quoted
    const outlook = HEADER_BLOCK.test(line) && lines.slice(i + 1, i + 5).some((l) => SENT_LINE.test(l)) && lines.slice(i + 1, i + 6).some((l) => SUBJECT_LINE.test(l));
    const rule = /^_{20,}\s*$/.test(line);
    if ((outlook || rule) && fwdSubject) {
      forwarded = lines.slice(rule ? i + 1 : i).join("\n").trim();
      break;
    }
    // "On … wrote:", on one line or folded over two (Gmail folds a long one)
    const folded = /\bwrote:\s*$/i.test(line) && own.length > 0 && /^\s*On\b/i.test(own[own.length - 1]);
    if (ORIGINAL_START.test(line) || ON_WROTE.test(line) || folded || outlook || rule) {
      if (folded) own.pop();
      quoted += lines.slice(i).filter((l) => l.trim()).length;
      break;
    }
    if (line === "-- " || line === "--") break; // their signature
    if (/^\s*>/.test(line)) {
      if (line.replace(/^[\s>]+/, "").trim()) quoted++;
      continue;
    }
    own.push(line);
  }
  const ownText = own.join("\n").trim();
  if (forwarded === null && fwdSubject) forwarded = "";
  return { own: ownText, quoted, forwarded };
}

const REPLY_SUBJECT = /^\s*(?:re|aw|sv|fwd?|tr|wg)\s*:/i;

/**
 * Whether a mail asks for nothing: no words of their own and nothing forwarded, the subject aside only when it is a
 * new one (a reply's "Re: …" is the earlier mail's). A reply holding only the quote and a file is empty: the quote is
 * never taken for the request.
 */
export function isEmptyRequest(body: SplitBody, subject: string): boolean {
  if (body.own.trim() || (body.forwarded ?? "").trim()) return false;
  const s = cleanLine(subject, 200);
  return !s || REPLY_SUBJECT.test(s);
}

// ─── Deciding ───────────────────────────────────────────────────────────────

/** Someone the server knows by an address: a portal person (one project) or an admin user (every project). */
export type Person =
  | { kind: "portal"; id: number; projectId: number; name: string; email: string; role: string; mailRole: string | null; revoked: boolean }
  | { kind: "admin"; id: number; name: string; email: string; mailRole: string | null; enabled: boolean };

/** The log's kinds of sender: no text is kept for the three last. */
export const MAIL_KINDS = ["person", "unproven", "stranger", "automatic", "unreadable"] as const;
export type MailKind = (typeof MAIL_KINDS)[number];
export const STRANGER_KINDS: readonly MailKind[] = ["stranger", "automatic", "unreadable"];

/**
 * What became of a mail (a trial row only says what would have: "would"). Acting adds: working (a step is under way,
 * work.ts), asking (we asked which project, and wait), answered (a question answered), resolved (their answer to our
 * question, which settles the mail it was about), closed (they said never mind), moved (their reply moved the ticket).
 * Step 5 adds waiting_code, starting, started…
 */
export type MailState = "ignored" | "refused" | "held" | "filed" | "commented" | "working" | "asking" | "answered" | "resolved" | "closed" | "moved";

export type MailReason =
  // ignored
  | "stranger"
  | "automatic"
  | "own_domain"
  | "before_on"
  | "too_old"
  | "unreadable"
  // refused
  | "not_proven"
  | "right_off"
  | "access_ended"
  | "read_only"
  | "no_right_on_project"
  | "ambiguous"
  // held
  | "no_project"
  | "unknown_project"
  | "tag_mismatch"
  | "over_limit"
  | "empty"
  // filed, commented
  | "ticket"
  | "ticket_forwarded"
  | "ticket_html_only"
  | "start_code"
  | "comment"
  // working: an answer to the question we asked in its thread (work.ts resolves it against the mail asked about)
  | "answer_to_ask";

/** Limits per person and per server, counted from the log (the design's table). */
export const MAIL_LIMITS = {
  requestsPerHour: 5,
  requestsPerDay: 20,
  commentsPerHour: 20,
  serverPerHour: 30,
  strangersPerDay: 200,
} as const;

/** How long the log keeps a row: strangers 30 days, the rest 180. */
export const KEEP_STRANGERS_DAYS = 30;
export const KEEP_DAYS = 180;
/** Mail received longer ago than this is not acted on, even if read late (the manager's own window). */
export const MAX_AGE_MS = 48 * 3_600_000;

export type ProjectRef = { id: number; slug: string; name?: string | null };

export type DecideContext = {
  mailbox: string;
  /** When reading was switched on: mail received before is never acted on. */
  enabledAt: Date | null;
  now: Date;
  people: Person[];
  /** Projects not archived. */
  projects: ProjectRef[];
  /** The ticket a thread already has (a request made from its first mail), if any. */
  threadTicket: { taskId: number; projectId: number } | null;
  /** The question we asked in this thread ("which project?") and still wait on, if any: the mail it's about, its sender. */
  threadAsk?: { requestId: number; fromAddress: string } | null;
  /** How many requests / comments this sender already has, and the server, in the windows of MAIL_LIMITS. */
  counts: { requestsHour: number; requestsDay: number; commentsHour: number; serverHour: number };
};

export type Decision = {
  kind: MailKind;
  state: MailState;
  reason: MailReason;
  /** The address the log shows: the proven sender's, or what the mail claims (never used to decide). */
  fromAddress: string | null;
  portalUserId: number | null;
  adminUserId: number | null;
  projectId: number | null;
  /** The ticket a comment would go to. */
  taskId: number | null;
  /** The request whose question ("which project?") this mail answers. */
  askId: number | null;
  /** Whether the mail's own words may be kept in the log (a known address only). */
  keepText: boolean;
  /** Extra for the words: the tag the address named, how many projects they may ask on, the limit, the files. */
  note: DecisionNote | null;
};

export type DecisionNote = { tag?: string; projects?: number; limit?: string; files?: number; project?: string; asks?: number };

/** Who the mail is from: proven only by the manager's check, on the address it checked. */
export function senderOf(m: { verdict: Verdict | null }): { proven: true; address: string } | { proven: false; claimed: string | null } {
  const v = m.verdict;
  const checked = normalizeAddress(v?.from ?? null);
  if (v && v.verified === true && v.code === "verified" && checked) return { proven: true, address: checked };
  return { proven: false, claimed: checked };
}

/** Whether the mail is automatic: the manager's check says so (Auto-Submitted, lists, bounces, auto-replies). */
const isAutomatic = (m: InboxMessage) => m.verdict?.automatic === true || m.verdict?.code === "automatic";

/** The rights an address has, per project (not archived), and why it has none where it has none. */
export function rightsOf(address: string, people: Person[], projects: { id: number }[]) {
  const mine = people.filter((p) => p.email === address);
  const live = new Set(projects.map((p) => p.id));
  const rights = new Map<number, MailRole>();
  const ambiguous = new Set<number>();
  const portalByProject = new Map<number, Person[]>();
  for (const p of mine) {
    if (p.kind !== "portal" || p.revoked || !live.has(p.projectId)) continue;
    portalByProject.set(p.projectId, [...(portalByProject.get(p.projectId) ?? []), p]);
  }
  for (const [projectId, rows] of portalByProject) {
    if (rows.length > 1) {
      ambiguous.add(projectId);
      continue;
    }
    const r = portalMailRight(rows[0] as Extract<Person, { kind: "portal" }>);
    if (r) rights.set(projectId, r);
  }
  const admin = mine.find((p): p is Extract<Person, { kind: "admin" }> => p.kind === "admin");
  const adminRight = admin ? adminMailRight(admin) : null;
  if (adminRight) {
    for (const id of live) {
      const had = rights.get(id) ?? null;
      rights.set(id, rank(adminRight) >= rank(had) ? adminRight : had!);
      ambiguous.delete(id);
    }
  }
  return { mine, rights, ambiguous, admin: admin ?? null, portalByProject };
}

const decision = (d: Partial<Decision> & Pick<Decision, "kind" | "state" | "reason">): Decision => ({
  fromAddress: null,
  portalUserId: null,
  adminUserId: null,
  projectId: null,
  taskId: null,
  askId: null,
  keepText: false,
  note: null,
  ...d,
});

const REPLY_PREFIXES = /^\s*(?:(?:re|aw|sv|fwd?|tr|wg)\s*:\s*)+/i;
const SUBJECT_PROJECT = /^([^:\n]{1,80}?)\s*:/;

/** A project's name as the person may write it: its slug, or its name, any case. */
const namesOf = (p: ProjectRef) => [p.slug.toLowerCase(), (p.name ?? "").replace(/\s+/g, " ").trim().toLowerCase()].filter(Boolean);

/** The one project a word names (a slug or a name, any case, around it spaces), or null when none or several do. */
export function projectNamed(word: string, projects: ProjectRef[]): ProjectRef | null {
  const w = word.replace(/\s+/g, " ").trim().toLowerCase();
  if (!w) return null;
  const hits = projects.filter((p) => namesOf(p).includes(w));
  return new Set(hits.map((h) => h.id)).size === 1 ? hits[0] : null;
}

/**
 * The project a subject starts with, as "<slug>: …" or "<name>: …" (after any Re:/Fwd:): exactly one project's slug
 * or name, else null. Whether the sender may ask on it is the caller's to check.
 */
export function subjectProject(subject: string, projects: ProjectRef[]): ProjectRef | null {
  const s = cleanLine(subject, 300).replace(REPLY_PREFIXES, "");
  const m = SUBJECT_PROJECT.exec(s);
  return m ? projectNamed(m[1], projects) : null;
}

/** A request's title: the subject without the "<project>:" it may start with (that project's), or a few words. */
export function requestTitle(subject: string, project: ProjectRef, who: string): string {
  let s = cleanLine(subject, 300);
  const m = SUBJECT_PROJECT.exec(s.replace(REPLY_PREFIXES, ""));
  if (m && namesOf(project).includes(m[1].replace(/\s+/g, " ").trim().toLowerCase())) s = s.replace(REPLY_PREFIXES, "").slice(m[0].length);
  return titleOf(s) || cleanLine(`A request by email from ${who}`, 120);
}

/**
 * What would become of one mail, in the order the design gives: automatic and our own domain's mail ignored; an
 * unproven sender refused (logged with their text only when the address claimed is someone's here), a stranger
 * ignored; mail from before switching on, or over 48 hours old, ignored; then the person's right, the project (a
 * reply in a ticket's thread, their answer to our "which project?" in its thread, the address's +tag agreed by
 * envelope and To, a subject starting "<project>:" they may ask on, the only project they have; no model here: when
 * none says, "no project", which acting hands to the model, work.ts), the limits, and what their right allows:
 * forwarded text and HTML-only mail never start work.
 */
export function decide(m: InboxMessage, ctx: DecideContext): Decision {
  const sender = senderOf(m);
  const claimed = sender.proven ? sender.address : sender.claimed;
  const shown = claimed ?? normalizeAddress(m.from?.address ?? null);
  const boxDomain = domainOf(ctx.mailbox);

  if (isAutomatic(m)) return decision({ kind: "automatic", state: "ignored", reason: "automatic", fromAddress: shown });
  if (m.verdict?.code === "own_domain" || (shown && onDomain(shown, boxDomain))) return decision({ kind: "automatic", state: "ignored", reason: "own_domain", fromAddress: shown });

  if (!sender.proven) {
    const known = claimed !== null && ctx.people.some((p) => p.email === claimed);
    if (known) return decision({ kind: "unproven", state: "refused", reason: "not_proven", fromAddress: claimed, keepText: true });
    return decision({ kind: "stranger", state: "ignored", reason: "stranger", fromAddress: shown });
  }

  const { mine, rights, ambiguous, admin, portalByProject } = rightsOf(sender.address, ctx.people, ctx.projects);
  if (mine.length === 0) return decision({ kind: "stranger", state: "ignored", reason: "stranger", fromAddress: sender.address });

  const base = { kind: "person" as const, fromAddress: sender.address, keepText: true, adminUserId: admin?.id ?? null };
  // the portal person a row is about: theirs on the project, else their only one
  const portal = mine.filter((p) => p.kind === "portal");
  const who = (projectId: number | null) => {
    const rows = projectId === null ? [] : (portalByProject.get(projectId) ?? []);
    if (rows.length === 1) return rows[0].id;
    return portal.length === 1 && (projectId === null || (portal[0].kind === "portal" && portal[0].projectId === projectId)) ? portal[0].id : null;
  };

  if (ctx.enabledAt && m.receivedAt.getTime() < ctx.enabledAt.getTime()) return decision({ ...base, state: "ignored", reason: "before_on", portalUserId: who(null) });
  if (ctx.now.getTime() - m.receivedAt.getTime() > MAX_AGE_MS) return decision({ ...base, state: "ignored", reason: "too_old", portalUserId: who(null) });

  if (rights.size === 0) {
    const ended = mine.every((p) => (p.kind === "portal" ? p.revoked : !p.enabled));
    const readOnly = !ended && mine.some((p) => p.kind === "portal" && !p.revoked && p.role === "read" && parseMailRole(p.mailRole));
    const reason: MailReason = ambiguous.size > 0 && !ended ? "ambiguous" : ended ? "access_ended" : readOnly ? "read_only" : "right_off";
    const only = portal.length === 1 && portal[0].kind === "portal" ? portal[0].projectId : null;
    const projectId = ambiguous.size === 1 ? [...ambiguous][0] : only;
    return decision({ ...base, state: "refused", reason, projectId, portalUserId: who(projectId) });
  }

  // which project
  let projectId: number | null = null;
  let taskId: number | null = null;
  const t = ctx.threadTicket;
  const ask = ctx.threadAsk ?? null;
  if (t && rights.has(t.projectId)) {
    projectId = t.projectId;
    taskId = t.taskId;
  } else if (ask && ask.fromAddress === sender.address) {
    // their answer to "which project?": about the mail we asked on (work.ts), never a request of its own
    if (isEmptyRequest(splitBody(m.text, m.subject), m.subject)) return decision({ ...base, state: "held", reason: "empty", portalUserId: who(null), note: { files: m.attachments.length } });
    if (ctx.counts.commentsHour >= MAIL_LIMITS.commentsPerHour) return decision({ ...base, state: "held", reason: "over_limit", portalUserId: who(null), note: { limit: `${MAIL_LIMITS.commentsPerHour} replies an hour` } });
    return decision({ ...base, state: "working", reason: "answer_to_ask", askId: ask.requestId, portalUserId: who(null) });
  } else {
    const { tag, mismatch } = agreedTag(m, ctx.mailbox);
    if (mismatch) return decision({ ...base, state: "held", reason: "tag_mismatch", portalUserId: who(null) });
    const bySubject = tag ? null : subjectProject(m.subject, ctx.projects);
    if (tag) {
      const named = ctx.projects.filter((p) => p.slug.toLowerCase() === tag);
      if (named.length !== 1) return decision({ ...base, state: "held", reason: "unknown_project", portalUserId: who(null), note: { tag: cleanLine(tag, 64) } });
      projectId = named[0].id;
      if (ambiguous.has(projectId)) return decision({ ...base, state: "refused", reason: "ambiguous", projectId });
      if (!rights.has(projectId)) return decision({ ...base, state: "refused", reason: "no_right_on_project", projectId, portalUserId: who(projectId) });
    } else if (bySubject && rights.has(bySubject.id)) {
      // "shop: the logo is blurry": a project they may ask on, named first in the subject
      projectId = bySubject.id;
    } else if (rights.size === 1) {
      projectId = [...rights.keys()][0];
    } else {
      return decision({ ...base, state: "held", reason: "no_project", portalUserId: who(null), note: { projects: rights.size } });
    }
  }
  const right = rights.get(projectId)!;
  const on = { ...base, projectId, portalUserId: who(projectId) };

  const body = splitBody(m.text, m.subject);
  if (isEmptyRequest(body, m.subject)) return decision({ ...on, state: "held", reason: "empty", taskId, note: { files: m.attachments.length } });

  const c = ctx.counts;
  if (taskId !== null) {
    if (c.commentsHour >= MAIL_LIMITS.commentsPerHour) return decision({ ...on, state: "held", reason: "over_limit", taskId, note: { limit: `${MAIL_LIMITS.commentsPerHour} comments an hour` } });
    return decision({ ...on, state: "commented", reason: "comment", taskId });
  }
  const limit =
    c.requestsHour >= MAIL_LIMITS.requestsPerHour
      ? `${MAIL_LIMITS.requestsPerHour} requests an hour`
      : c.requestsDay >= MAIL_LIMITS.requestsPerDay
        ? `${MAIL_LIMITS.requestsPerDay} requests a day`
        : c.serverHour >= MAIL_LIMITS.serverPerHour
          ? `${MAIL_LIMITS.serverPerHour} requests an hour for the whole server`
          : null;
  if (limit) return decision({ ...on, state: "held", reason: "over_limit", note: { limit } });

  if (right === "delegate") {
    if (body.forwarded !== null) return decision({ ...on, state: "filed", reason: "ticket_forwarded" });
    if (m.html_only) return decision({ ...on, state: "filed", reason: "ticket_html_only" });
    return decision({ ...on, state: "filed", reason: "start_code" });
  }
  return decision({ ...on, state: "filed", reason: "ticket" });
}

/** The verdict as the log keeps it: what the words need, nothing of the signature. */
export function keptVerdict(v: Verdict | null) {
  if (!v) return null;
  return { verified: v.verified, code: cleanLine(v.code, 40), reason: cleanLine(v.reason, 300), domain: v.domain ? cleanLine(v.domain, 255) : null, automatic: v.automatic };
}

/** Attachments as the log keeps them, for a known address: name, type, size, whether the manager kept the file. */
export function keptAttachments(list: InboxMessage["attachments"]) {
  return list.slice(0, 20).map((a) => ({ filename: cleanLine(a.filename, 120) || "(no name)", type: cleanLine(a.content_type, 80), size: Math.round(a.size), stored: a.stored, inline: a.inline }));
}

/** What the log keeps of a mail, given what was decided: never text, file names or a clear subject for a stranger. */
export function logFields(m: InboxMessage, d: Decision) {
  const body = splitBody(m.text, m.subject);
  const files = m.attachments.length;
  if (!d.keepText) {
    return {
      subject: maskDigits(titleOf(m.subject)),
      text: null,
      details: { files, html_only: m.html_only },
    };
  }
  return {
    subject: titleOf(m.subject),
    text: cleanText(body.own, 5000) || null,
    details: {
      files,
      html_only: m.html_only,
      quoted: body.quoted,
      forwarded: body.forwarded === null ? null : cleanText(body.forwarded, 3000),
      truncated: m.text_truncated,
      attachments: keptAttachments(m.attachments),
      envelope_to: normalizeAddress(m.envelope_to),
    },
  };
}

// ─── Words ──────────────────────────────────────────────────────────────────

export type LogRowView = {
  kind: string;
  state: string;
  reason: string | null;
  trial: boolean;
  fromAddress: string | null;
  who: string | null;
  project: string | null;
  taskId: number | null;
  verdictReason: string | null;
  verdictVerified: boolean;
  note: DecisionNote | null;
  receivedAt: Date | string;
  now?: Date;
};

const ago = (from: Date, now: Date) => {
  const h = Math.round((now.getTime() - from.getTime()) / 3_600_000);
  return h >= 48 ? `${Math.round(h / 24)} days` : `${h} hours`;
};

/** A row still being worked on (work.ts), in words. */
function workingWords(r: LogRowView, on: string): string {
  switch (r.reason) {
    case "ticket":
      return `Creating a request${on}…`;
    case "comment":
      return `Adding a comment${r.taskId ? ` to #${r.taskId}` : ""}${on}…`;
    case "sort":
      return "Reading it: a request, a question, or not clear?";
    case "answer_to_ask":
      return "Reading their answer to which project…";
    case "answer":
      return "Answering their question…";
    default:
      return "Working on it…";
  }
}

/** What the log says a mail did, or why not, in plain words. Trial rows say "would". */
export function describeRow(r: LogRowView): string {
  const who = r.who ?? r.fromAddress ?? "Someone";
  const on = r.project ? ` on ${r.project}` : "";
  const would = r.trial ? "Would " : "";
  const verb = (trial: string, done: string) => (r.trial ? `${would}${trial}` : done);
  const ref = r.taskId ? `#${r.taskId}` : "a request";
  if (r.state === "working") return workingWords(r, on);
  switch (r.reason) {
    case "ticket":
      return verb(`create a request${on}`, `Created ${ref}${on}`);
    case "ticket_sorted":
      return `Created ${ref}${on} (Claude read which project)`;
    case "ticket_answer":
      return `Created ${ref}${on}, once they named the project`;
    case "ticket_chosen":
      return `Created ${ref}${on} (the project chosen here)`;
    case "comment_not_moved":
      return `Added a comment to ${ref}${on}; not moved${r.note?.project ? ` to ${r.note.project}` : ""}: someone was already working on it`;
    case "correction":
      return `Moved ${ref}${r.project ? ` to ${r.project}` : ""}, as their reply asked`;
    case "unclear":
      if (r.state === "asking") return (r.note?.asks ?? 1) > 1 ? "Asked again which project" : "Asked which project";
      return "Held: still not clear which project, after asking twice";
    case "portal_question":
      return "Asked which project: by email they can only make requests";
    case "question":
      return r.state === "resolved" ? "Their answer: a general question" : "Answered a question";
    case "project":
      return `Their answer: ${r.note?.project ?? "a project"}`;
    case "never_mind":
      return r.state === "resolved" ? "Their answer: never mind" : "Closed: they said never mind";
    case "unclear_again":
      return "Their answer wasn't clear: asked again";
    case "unclear_held":
      return "Their answer wasn't clear either: held for you to choose";
    case "still_held":
      return "Their answer wasn't clear: still held for you to choose";
    case "reply_limit":
      return "Held: over the reply limits, so it couldn't ask which project";
    case "reply_failed":
      return "Held: the question back couldn't be sent";
    case "answer_failed":
      return "Held: Claude couldn't put an answer together";
    case "answer_limit":
      return "Held: over the reply limits, so its answer wasn't sent";
    case "answer_unsent":
      return "Held: its answer couldn't be sent";
    case "ticket_gone":
      return `Held: its ticket${r.taskId ? ` #${r.taskId}` : ""} is gone`;
    case "stale":
      return "Held: it waited over 48 hours";
    case "ask_closed":
      return "Not used: the question it answered was settled already";
    case "start_code":
    case "ticket_forwarded":
    case "ticket_html_only":
      // a right to start work gets a request like any other until codes come (step 5): no line speaks of a code or a
      // start, nor of why one wouldn't start
      return verb(`create a request${on}`, `Created ${ref}${on}`);
    case "comment":
      return verb(`add a comment to #${r.taskId}${on}`, `Added a comment to #${r.taskId}${on}`);
    case "answer_to_ask":
      return verb("take it as the answer to the question asked in its thread", "Their answer to which project");
    case "no_project":
      return `Held: no project. Sent to the plain address, and ${who} may ask on ${r.note?.projects ?? "several"} projects`;
    case "unknown_project":
      return `Held: the address names no project here${r.note?.tag ? ` (+${r.note.tag})` : ""}`;
    case "tag_mismatch":
      return "Held: the address it came to and its To line don't name the same project";
    case "over_limit":
      return `Held: over the limit${r.note?.limit ? ` (${r.note.limit})` : ""}`;
    case "empty":
      return `Held: ${emptyNote(r.note?.files ?? 0)}${r.taskId ? ` (a reply on #${r.taskId})` : ""}`;
    case "not_proven":
      return `Refused: not proven to be from ${r.fromAddress ?? "the address it claims"}${r.verdictReason ? ` (${r.verdictReason})` : ""}`;
    case "right_off":
      return `Refused: ${who}'s email right is off`;
    case "access_ended":
      return `Refused: ${who}'s access has ended`;
    case "read_only":
      return `Refused: ${who} can only look, which gives nothing by email`;
    case "no_right_on_project":
      return `Refused: ${who} has no email right${on}`;
    case "ambiguous":
      return `Refused: two people${on} have this address`;
    case "stranger":
      return r.verdictVerified ? "Ignored: not anyone's address here" : `Ignored: a stranger, not proven${r.verdictReason ? ` (${r.verdictReason})` : ""}`;
    case "automatic":
      return "Ignored: automatic mail (an auto-reply, a list or a bounce)";
    case "own_domain":
      return "Ignored: from Genie's own mail domain";
    case "before_on":
      return "Ignored: it came before email requests were switched on";
    case "too_old":
      return `Ignored: too old (${ago(new Date(r.receivedAt), r.now ?? new Date())})`;
    case "unreadable":
      return "Ignored: Genie sent something the admin couldn't read";
    default:
      return `${r.state}${r.reason ? ` (${r.reason})` : ""}`;
  }
}

/** The empty request's words: nothing written, only files. */
export function emptyNote(files: number): string {
  if (!files) return "no text";
  return files === 1 ? "no text, only a file" : `no text, only ${files} files`;
}

/** A file the manager couldn't keep, in plain words: its contents are gone, never promised. */
export const FILE_NOT_KEPT = "the file wasn't kept: Genie had no file storage for it";

/** A file of the log, in words: its name, size, and whether it was kept. */
export function fileWords(a: { filename: string; size: number; stored: boolean; inline: boolean }): string {
  const kb = a.size >= 1_048_576 ? `${(a.size / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(a.size / 1024))} KB`;
  return `${a.filename} (${kb}${a.inline ? ", in the text" : ""})${a.stored ? "" : `: ${FILE_NOT_KEPT}`}`;
}

// ─── The log's filter ───────────────────────────────────────────────────────

export const LOG_FILTERS = ["all", "did", "refused", "strangers"] as const;
export type LogFilter = (typeof LOG_FILTERS)[number];
export const LOG_FILTER_LABELS: Record<LogFilter, string> = { all: "All", did: "Did something", refused: "Refused", strangers: "Strangers" };

export function parseLogFilter(v: unknown): LogFilter {
  return typeof v === "string" && (LOG_FILTERS as readonly string[]).includes(v) ? (v as LogFilter) : "all";
}

/** The states that did something (or would have, in a trial): the log's "Did something". */
export const DID_STATES = ["filed", "commented", "moved", "asking", "answered", "resolved", "closed"] as const;

/** Which rows a filter shows: did = DID_STATES; refused = refused or held. */
export function filterMatches(f: LogFilter, row: { kind: string; state: string }): boolean {
  if (f === "did") return (DID_STATES as readonly string[]).includes(row.state);
  if (f === "refused") return row.state === "refused" || row.state === "held";
  if (f === "strangers") return (STRANGER_KINDS as readonly string[]).includes(row.kind);
  return true;
}

// ─── Errors, in words ───────────────────────────────────────────────────────

export type InboxErrorKind = "not_set_up" | "unknown_tool" | "unauthorized" | "timeout" | "unreachable" | "http" | "refused" | "unreadable" | "database" | "other";

/** The poller's last error as the owner reads it. */
export function errorWords(kind: InboxErrorKind, detail = ""): string {
  const d = cleanLine(detail, 200);
  switch (kind) {
    case "not_set_up":
      return "This server isn't connected to Genie's mail: there is no genie-mail in /opt/project/.mcp.json.";
    case "unknown_tool":
      return "Genie needs an update first: its manager doesn't know mail_inbox yet.";
    case "unauthorized":
      return "Genie refused this server's token.";
    case "timeout":
      return "Genie didn't answer in time.";
    case "unreachable":
      return `Genie couldn't be reached${d ? ` (${d})` : ""}.`;
    case "http":
      return `Genie answered with an error${d ? ` (${d})` : ""}.`;
    case "refused":
      return `Genie's mail refused${d ? `: ${d}` : ""}.`;
    case "unreadable":
      return "Genie's answer couldn't be read.";
    case "database":
      return `The admin's database refused${d ? ` (${d})` : ""}.`;
    default:
      return d || "Something went wrong.";
  }
}

/** How long to wait after `failures` failures in a row: a minute, doubling, at most 15 minutes. */
export function backoffMs(failures: number): number {
  if (failures <= 0) return 60_000;
  return Math.min(15 * 60_000, 60_000 * 2 ** Math.min(failures, 10));
}

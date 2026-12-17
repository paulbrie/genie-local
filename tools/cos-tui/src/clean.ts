// Everything this terminal shows comes from somewhere else: the chief of staff's replies, its agents' words, tickets
// typed by anyone. It is untrusted text. Before it is drawn, `clean` takes out what a terminal would act on (escape
// sequences, control characters, the bidirectional overrides that make text read other than it is) and `redact`
// masks what looks like a credential. Pure, so clean.test.ts runs it directly.

// CSI (ESC [ … final), OSC (ESC ] … BEL or ST), DCS / SOS / PM / APC (ESC P|X|^|_ … ST), and two-byte escapes.
const ESCAPES = [
  /\x1b\[[0-?]*[ -/]*[@-~]/g,
  /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g,
  /\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g,
  /\x1b[ -/]*[0-~]/g,
  // the 8-bit forms: CSI, OSC, DCS, SOS, PM, APC as single C1 bytes
  /\x9b[0-?]*[ -/]*[@-~]/g,
  /[\x9d\x90\x98\x9e\x9f][\s\S]*?(?:\x07|\x9c|$)/g,
];

// C0 controls but tab and newline, DEL, C1 controls, and the bidi embeddings, overrides and isolates (Trojan Source).
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f\x80-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g;

/** Text with everything a terminal would act on taken out: escapes, controls, bidi overrides; tabs as spaces. */
export function clean(text: string): string {
  if (!text) return "";
  let out = text.replace(/\r\n?/g, "\n");
  for (const re of ESCAPES) out = out.replace(re, "");
  return out.replace(CONTROLS, "").replace(/\t/g, "  ");
}

/** One line: cleaned, its whitespace runs (newlines too) as one space, trimmed. */
export function cleanLine(text: string | null | undefined): string {
  return clean(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

// What a credential looks like where it is written: provider prefixes, bearer headers, private keys, JWTs, and a value
// after a name that says what it is. The admin's routes redact their own answers; this is for the text that comes
// through untouched (the conversation's tool calls) and a second line of defence for the rest.
const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key]"],
  [/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, "sk-***"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "gh***"],
  [/\b(xox[abprs]-[A-Za-z0-9-]{10,})/g, "xox***"],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "AKIA***"],
  [/\b(glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,})/g, "***"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[jwt]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 ***"],
  [/\b((?:x-)?api[-_]?key|authorization|cookie|set-cookie)(["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, "$1$2***"],
  [
    /\b([A-Z0-9_]*(?:PASS(?:WORD|WD)?|SECRET|TOKEN|API_?KEY|PRIVATE_KEY|CREDENTIALS?)[A-Z0-9_]*)(\s*[=:]\s*)["']?[^\s"']{3,}["']?/g,
    "$1$2***",
  ],
  [
    /\b(pass(?:word|wd|phrase)?|secret|token|api[ _-]?key|access[ _-]?key|credentials?)(\s*(?:is|was|=|:)\s*)(?=[^\s,;]*[\d!@#$%^&*_+=/\\-])["'`]?[^\s"'`,;]{4,}["'`]?/gi,
    "$1$2***",
  ],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, "$1***@"],
];

/** Text with what looks like a credential masked. */
export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of SECRETS) out = out.replace(re, rep);
  return out;
}

/** Cleaned and redacted: what every text from a source goes through before it is kept. */
export const safe = (text: string | null | undefined): string => redact(clean(text ?? ""));

/** One line of it, cut at `max` characters. */
export function safeLine(text: string | null | undefined, max = 400): string {
  const t = redact(cleanLine(text));
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

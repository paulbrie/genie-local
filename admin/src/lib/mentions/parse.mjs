// @-mentions of files in the admin's message boxes (T-983): the pure parts that need no Node (so the browser can import
// them too), plain JS like core.mjs, which adds the disk (parse.d.mts has the types; core.test.ts the tests).
// What a mention is, how a path is written into text (quoting), which files are never offered or read (the secrets
// rule). core.mjs turns a mention into a file on disk.
//
// The syntax is Claude Code's: `@path/to/file`, ended by white space; a path with a space or a quote-like character is
// written `@"path with space"`. Folders end in a slash (`@src/`). In General (no project) the first segment is a
// project's folder name (`@cluj-twin/viewer/src/main.js`) or the checkout's name (`spiridush-local` unless GENIE_LOCAL_NAME says otherwise: this server's own checkout; `genie-local`, its old name, still means it).

/** an `@` starts a mention at the start of the text or after white space or one of these */
const OPENERS = "([{<,;";
/** what is peeled off the end of an unquoted mention when it is read back out of a sentence */
const TRAILING = /[.,;:!?)\]}>'"`]+$/;

/** a name that is never listed or read: environment files (not .env.example), keys, certificates, credentials, tokens */
const NAME_RULES = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg|asc|token|keychain)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?(\..*)?$/i,
  /credential/i,
  /secret/i,
  /^\.claude\.json(\..*)?$/i,
  /^g?shadow-?$/i,
  /^\.(npmrc|netrc|pgpass|htpasswd|git-credentials|dockercfg|pypirc|s3cfg)$/i,
  /^(service[-_]?account.*|kubeconfig)(\.json|\.ya?ml)?$/i,
  /(^|[._-])tokens?(\.[a-z0-9]+)?$/i,
];
/** a folder whose files are all secret */
const SECRET_FOLDERS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".git", ".password-store"]);

/**
 * True when a path (relative, `/`-separated) must never be offered or read as a mention: a secret file by its name
 * (`.env*` except `.env.example`, `*.pem`, `*.key`, `id_rsa…`, `*credentials*`, `*secret*`, `.npmrc`, `.netrc`, tokens…)
 * or anything under a secret folder (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.git`).
 */
export function isMentionSecret(rel) {
  const segs = String(rel).split("/").filter(Boolean);
  if (!segs.length) return false;
  if (segs.slice(0, -1).some((s) => SECRET_FOLDERS.has(s))) return true;
  const name = segs[segs.length - 1];
  if (SECRET_FOLDERS.has(name)) return true;
  if (/^\.env\.(example)$/i.test(name)) return false;
  return NAME_RULES.some((re) => re.test(name));
}

/** control, hidden and bidi characters (as light-text.ts drops them from a message) and the double quote */
const UNWRITABLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb"]|[\u{e0000}-\u{e007f}]/u;

/** A path can be written as a mention (and read back as one): no control, hidden or bidi characters and no double quotes (they can't be told apart in the text). */
export const isMentionable = (p) => typeof p === "string" && p.length > 0 && p.length <= 400 && !UNWRITABLE.test(p);

/** `@path`, or `@"path with space"` when the path has white space (or starts with a quote); a folder ends with `/` and, quoted, stays open for the next level. */
export function formatMention(p, { open = false } = {}) {
  if (/\s/.test(p)) return open ? `@"${p}` : `@"${p}"`;
  return `@${p}`;
}

/**
 * The mentions in a text, in order: `{ start, end, raw, path }` (raw is the text as typed, `@…` with its quotes).
 * An `@` starts one only at the start, after white space or after an opening bracket (so an e-mail address is not one).
 */
export function parseMentions(text) {
  const out = [];
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "@") continue;
    if (i > 0 && !/\s/.test(s[i - 1]) && !OPENERS.includes(s[i - 1])) continue;
    if (s[i + 1] === '"') {
      const close = s.indexOf('"', i + 2);
      const line = s.indexOf("\n", i + 2);
      if (close > i + 2 && (line < 0 || close < line)) {
        out.push({ start: i, end: close + 1, raw: s.slice(i, close + 1), path: s.slice(i + 2, close) });
        i = close;
      }
      continue;
    }
    let j = i + 1;
    while (j < s.length && !/\s/.test(s[j])) j++;
    const body = s.slice(i + 1, j).replace(TRAILING, "");
    if (!body || body.startsWith("@")) continue;
    out.push({ start: i, end: i + 1 + body.length, raw: s.slice(i, i + 1 + body.length), path: body });
    i = i + body.length;
  }
  return out;
}

/** The distinct mentioned paths of a text, in order of first appearance, at most `max`. */
export function mentionedPaths(text, max = 50) {
  const seen = new Set();
  for (const m of parseMentions(text)) {
    if (seen.size >= max) break;
    seen.add(m.path);
  }
  return [...seen];
}

/**
 * The mention being typed at `caret`: `{ start, end, query, quoted }` (start is the `@`), or null. The query is what
 * follows the `@` up to the caret, with no white space (or, after `@"`, no closing quote and no new line).
 */
export function activeMention(text, caret) {
  const s = String(text ?? "");
  const at = Math.max(0, Math.min(caret, s.length));
  for (let i = at - 1; i >= 0 && at - i <= 300; i--) {
    const c = s[i];
    if (c === "\n") return null;
    if (c === "@") {
      if (i > 0 && !/\s/.test(s[i - 1]) && !OPENERS.includes(s[i - 1])) return null;
      const body = s.slice(i + 1, at);
      const quoted = body.startsWith('"');
      if (quoted) {
        const q = body.slice(1);
        return q.includes('"') ? null : { start: i, end: at, query: q, quoted: true };
      }
      return /\s/.test(body) ? null : { start: i, end: at, query: body, quoted: false };
    }
  }
  return null;
}

/**
 * The text with the active mention replaced by the chosen path, and where the caret goes. A file is followed by a
 * space (ready for the next word); a folder is left open to go on one level down.
 */
export function insertMention(text, tok, chosen, isDir) {
  const s = String(text ?? "");
  const mention = formatMention(chosen, { open: isDir });
  // (the rest of a mention being edited in the middle: kept as it is)
  const tail = s.slice(tok.end);
  const spaced = !isDir && /^[ \t]/.test(tail);
  const glue = isDir || spaced ? "" : " ";
  const next = `${s.slice(0, tok.start)}${mention}${glue}${tail}`;
  return { text: next, caret: Math.min(tok.start + mention.length + glue.length + (spaced ? 1 : 0), next.length) };
}

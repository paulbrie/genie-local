// Pure parts of giving a project with no repository one, from its Git tab (git-import.ts): the URL and branch as typed,
// checked before anything reaches git; the environment git runs with; its progress as it clones; and what a failure
// means, in words. No server-only imports: git-import-core.test.ts runs them directly.

import { authEnv, cleanToken, normalizeRemoteUrl, tokenInUrl } from "@/lib/git-auth-core";

/** A remote as git gets it: https or ssh only, no credentials in it; the token apart, never in the URL. */
export type Remote = {
  /** what git clones, and what origin becomes */
  url: string;
  kind: "https" | "ssh";
  host: string;
  /** an access token for an https host (typed, or taken out of the URL), or null */
  token: string | null;
};

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const SSH_USER = /^[\w.][\w.-]*$/;
// a path on the remote: letters, digits and . _ ~ / - (no option-like start, no spaces, nothing git would read as
// another transport)
const SSH_PATH = /^\/?[\w.~][\w.~/-]*$/;
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;
const SCP = /^([^@/:\s]+)@([^:/\s]+):(.+)$/;

const ONLY = "only https:// and ssh remotes: https://host/owner/repo, git@host:owner/repo.git or ssh://git@host/owner/repo.git";

/**
 * A repository URL as typed into the Git tab (https, ssh as `user@host:path` or `ssh://`, or `owner/repo` for GitHub),
 * with an optional access token, as git will get them. Anything else is refused with the reason: other transports
 * (file://, http://, git://, ext::…), a leading "-" git would read as an option, spaces, a password in an ssh URL.
 * Credentials typed into an https URL are taken out of it: a password (or a GitHub or GitLab token as the user name)
 * becomes the token, unless one is typed apart. With a token the URL is https (an ssh one is turned into its https
 * twin, as the Remote dialog does), since the token goes over https.
 */
export function parseRemote(input: string, tokenInput?: string | null): Remote {
  const raw = input.trim();
  if (!raw) throw new Error("a repository URL is needed");
  if (raw.length > 500) throw new Error("that URL is too long");
  if (/[\s\x00-\x1f\x7f]/.test(raw)) throw new Error("the URL can't contain spaces or line breaks");
  if (raw.startsWith("-")) throw new Error("the URL can't start with '-'");
  if (raw.includes("::")) throw new Error(ONLY);
  const typed = tokenInput?.trim() ? cleanToken(tokenInput) : null;

  let r: Remote;
  const short = raw.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  const scheme = SCHEME.exec(raw)?.[1].toLowerCase();
  if (short && !short[1].startsWith(".")) {
    r = { url: `https://github.com/${short[1]}/${short[2]}.git`, kind: "https", host: "github.com", token: null };
  } else if (scheme === "https") {
    r = parseHttps(raw);
  } else if (scheme === "ssh") {
    r = parseSshUrl(raw);
  } else if (scheme === "http") {
    throw new Error("http:// isn't allowed: use https://");
  } else if (scheme) {
    throw new Error(`${scheme}:// isn't allowed: ${ONLY}`);
  } else {
    r = parseScp(raw);
  }

  const token = typed ?? r.token;
  if (!token) return { ...r, token: null };
  // the token goes over https: the URL as the Remote dialog keeps it (credentials out, .git at the end)
  let url: string;
  try {
    url = normalizeRemoteUrl(r.url);
  } catch (e) {
    if (r.kind === "ssh") throw new Error("an access token works over https: give the repository's https URL");
    throw e;
  }
  return { url, kind: "https", host: new URL(url).hostname, token };
}

function parseHttps(raw: string): Remote {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("not a URL: https://<host>/<owner>/<repo>");
  }
  if (!HOST.test(u.hostname)) throw new Error("that host name isn't one git can reach");
  const user = safeDecode(u.username);
  const pass = safeDecode(u.password);
  const token = pass || (tokenInUrl(raw) ? user : "") || null;
  u.username = "";
  u.password = "";
  u.search = "";
  u.hash = "";
  const p = u.pathname.replace(/\/+$/, "");
  if (!/^\/[^/]/.test(p)) throw new Error("the URL needs the repository's path: https://<host>/<owner>/<repo>");
  u.pathname = p;
  return { url: u.toString(), kind: "https", host: u.hostname, token: token ? cleanToken(token) : null };
}

function parseSshUrl(raw: string): Remote {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("not a URL: ssh://git@<host>/<owner>/<repo>.git");
  }
  if (u.password) throw new Error("an ssh URL can't carry a password: this server's ssh key is used (or give the https URL and a token)");
  if (!HOST.test(u.hostname)) throw new Error("that host name isn't one git can reach");
  const user = safeDecode(u.username);
  if (user && !SSH_USER.test(user)) throw new Error("that ssh user name isn't one git can use");
  if (u.search || u.hash) throw new Error("an ssh URL has no ? or #");
  const p = u.pathname.replace(/\/+$/, "");
  if (!p || p === "/" || !SSH_PATH.test(p)) throw new Error("the URL needs the repository's path: ssh://git@<host>/<owner>/<repo>.git");
  const url = `ssh://${user ? `${user}@` : ""}${u.hostname}${u.port ? `:${u.port}` : ""}${p}`;
  return { url, kind: "ssh", host: u.hostname, token: null };
}

function parseScp(raw: string): Remote {
  const m = SCP.exec(raw);
  if (!m) throw new Error(`not a repository URL: ${ONLY}`);
  const [, user, host, rest] = m;
  if (!SSH_USER.test(user)) throw new Error("that ssh user name isn't one git can use");
  if (!HOST.test(host)) throw new Error("that host name isn't one git can reach");
  const p = rest.replace(/\/+$/, "");
  if (!SSH_PATH.test(p)) throw new Error("the URL needs the repository's path: git@<host>:<owner>/<repo>.git");
  return { url: `${user}@${host}:${p}`, kind: "ssh", host, token: null };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * A branch to clone, as typed: null for the remote's default. Refused: what git's check-ref-format refuses (spaces,
 * ~ ^ : ? * [ \, "..", "@{", a part starting with "." or ending with ".lock", a "/" at either end or doubled, a "."
 * at the end, "@" alone) and a leading "-" (an option).
 */
export function checkBranch(input: string | null | undefined): string | null {
  const b = (input ?? "").trim();
  if (!b) return null;
  const bad = (why: string) => new Error(`not a branch name git takes: ${why}`);
  if (b.length > 200) throw bad("too long");
  if (b.startsWith("-")) throw bad("it can't start with '-'");
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(b)) throw bad("no spaces, and none of ~ ^ : ? * [ \\");
  if (b.includes("..")) throw bad("no '..'");
  if (b.includes("@{") || b === "@") throw bad("no '@{', and not '@' alone");
  if (b.startsWith("/") || b.endsWith("/") || b.includes("//")) throw bad("no '/' at either end, and no '//'");
  if (b.endsWith(".")) throw bad("it can't end with '.'");
  if (b.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) throw bad("no part may start with '.' or end with '.lock'");
  return b;
}

/**
 * The environment of every git command that reaches a remote from here: no prompts of any kind (no terminal, no
 * askpass helper, ssh in batch mode), only https and ssh as transports (the same rule for a redirect or a submodule),
 * no looking above `ceiling` for a repository. With a token: it goes as an auth header to its own host only
 * (`authEnv`, through GIT_CONFIG_* in the environment, never the URL, argv or .git/config), and the box's credential
 * helpers are off, so a wrong token says so rather than another login being tried behind it.
 */
export function remoteGitEnv(remote: Pick<Remote, "url" | "token">, ceiling: string): Record<string, string> {
  const pairs: [string, string][] = [
    ["protocol.allow", "never"],
    ["protocol.https.allow", "always"],
    ["protocol.ssh.allow", "always"],
  ];
  if (remote.token) {
    const a = authEnv(remote.url, remote.token);
    pairs.push(["credential.helper", ""], [a.GIT_CONFIG_KEY_0, a.GIT_CONFIG_VALUE_0]);
  }
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    GIT_CEILING_DIRECTORIES: ceiling,
    GIT_CONFIG_COUNT: String(pairs.length),
  };
  pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

/** `git clone`'s arguments: progress on, no submodules, the branch when asked, the URL and the folder after "--". */
export function cloneArgs(url: string, branch: string | null, dest: string): string[] {
  return ["clone", "--progress", "--no-recurse-submodules", ...(branch ? [`--branch=${branch}`] : []), "--", url, dest];
}

/** Where a clone stands, from the last of git's progress lines. */
export type CloneProgress = {
  /** "Receiving objects", "Resolving deltas", … */
  phase: string;
  /** the phase's own percent, when git says it */
  percent: number | null;
  /** what git adds (the size and speed while receiving) */
  detail: string | null;
  /** the whole clone, roughly: receiving to 80 %, deltas to 95 %, the files to 100 % */
  overall: number;
};

const PHASES: Record<string, [number, number]> = {
  "Enumerating objects": [0, 0],
  "Counting objects": [0, 1],
  "Compressing objects": [1, 2],
  "Receiving objects": [2, 80],
  "Resolving deltas": [80, 95],
  "Updating files": [95, 100],
  "Filtering content": [95, 100],
};

/** git's progress output (lines ended by \r or \n): the last progress line read, or null if there is none yet. */
export function parseCloneProgress(text: string): CloneProgress | null {
  const lines = text.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^(?:remote: )?([A-Z][a-z]+(?: [a-z]+)*):\s+(?:(\d{1,3})% \(\d+\/\d+\)|\d+)(?:, (.*?))?(?:, done\.)?\s*$/.exec(lines[i]);
    if (!m || !PHASES[m[1]]) continue;
    const [from, to] = PHASES[m[1]];
    const percent = m[2] === undefined ? null : Math.min(100, Number(m[2]));
    const done = /, done\.\s*$/.test(lines[i]);
    const p = done ? 100 : (percent ?? 0);
    const detail = m[3] && m[3] !== "done." ? m[3].replace(/, done\.$/, "") : null;
    return { phase: m[1], percent, detail, overall: Math.round(from + ((to - from) * p) / 100) };
  }
  return null;
}

/** `text` with every secret in it masked (a token git might have echoed, whatever the path). */
export function scrub(text: string, secrets: (string | null | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join("***");
  // and any user:password@ left in a URL
  return out.replace(/(\w+:\/\/)[^/@\s]+@/g, "$1***@");
}

/**
 * What a failed clone (or ls-remote) means, from what git wrote, in plain words. An authentication failure says so,
 * and where to set the credential: the token field (https) or this server's ssh key (ssh).
 */
export function explainGitError(stderr: string, ctx: { host: string; kind: "https" | "ssh"; token: boolean; branch?: string | null }): string {
  const t = stderr;
  const where =
    ctx.kind === "https"
      ? "For a private repository, paste an access token in Access token (GitHub: a fine-grained token with Contents: read; GitLab: read_repository), or use its ssh URL with a key this server has."
      : "Add this server's public ssh key to the repository (a deploy key) or your account, or use its https URL with an access token.";
  if (/Remote branch .* not found|couldn't find remote ref/i.test(t)) return `${ctx.host} has no branch ${ctx.branch ?? "by that name"} in that repository.`;
  if (/Host key verification failed/i.test(t))
    return `This server doesn't know ${ctx.host}'s ssh host key yet, so ssh refused to connect. Check the key and add it from a terminal (ssh-keyscan ${ctx.host} >> ~/.ssh/known_hosts), or use the https URL.`;
  if (/Permission denied \(publickey|Permission denied, please try again/i.test(t)) return `Authentication failed: ${ctx.host} refused this server's ssh key. ${where}`;
  if (/could not read (Username|Password)|terminal prompts disabled/i.test(t))
    return ctx.token
      ? `Authentication failed: ${ctx.host} wants a login the token didn't give. Check the token and that it can read this repository.`
      : `Authentication failed: ${ctx.host} asked for a login (the repository is private, or there is none at that address). ${where}`;
  if (/Authentication failed|Invalid username or (password|token)|HTTP Basic: Access denied|returned error: 40[13]|\b40[13]\b.*(Unauthorized|Forbidden)|access denied|not authorized/i.test(t))
    return ctx.token
      ? `Authentication failed: ${ctx.host} refused the access token. Check it hasn't expired and can read this repository (GitHub: Contents: read; GitLab: read_repository).`
      : `Authentication failed: ${ctx.host} refused. ${where}`;
  if (/Repository not found|repository .* not found|does not appear to be a git repository|returned error: 404|\bnot found\b/i.test(t))
    return ctx.token
      ? `No repository at that address that this token can read (${ctx.host} answers "not found" for a private one it can't see).`
      : `No repository at that address (or it is private: ${ctx.host} answers "not found" to a private one without a login). ${where}`;
  if (/Could not resolve host|Name or service not known|Temporary failure in name resolution/i.test(t)) return `Can't reach ${ctx.host}: the name doesn't resolve.`;
  if (/Connection (timed out|refused)|Failed to connect|Network is unreachable|Operation timed out/i.test(t)) return `Can't reach ${ctx.host}: the connection failed.`;
  if (/SSL certificate problem|server certificate verification failed/i.test(t)) return `${ctx.host}'s https certificate isn't trusted here.`;
  if (/No space left on device/i.test(t)) return "The disk is full.";
  if (/transport '.*' not allowed/i.test(t)) return "The remote sent git elsewhere than https or ssh, which isn't allowed here.";
  const last = t
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l && !parseCloneProgress(l) && !/^Cloning into/.test(l))
    .slice(-2)
    .join(" ");
  return last ? last.slice(0, 300) : "git failed without saying why.";
}

/** A project's folder as the Git tab's empty state sees it. */
export type FolderState = {
  path: string;
  exists: boolean;
  /** the folder, or one of its apps' folders, is a repository of its own (the tab shows the history then) */
  hasRepo: boolean;
  /** nothing in it at all (hidden files count): import needs that */
  empty: boolean;
  /** what's in it, folders with a "/": the first 30, and how many more */
  entries: string[];
  more: number;
  /** a .git git can't use (empty, broken): neither import nor init touches it */
  brokenGit: boolean;
  /** subfolders that are apps (a package.json): one repository at the top would make them one app */
  subApps: string[];
};

/** An import as the Git tab follows it (never the token). */
export type ImportJob = {
  id: string;
  url: string;
  branch: string | null;
  state: "running" | "done" | "failed" | "cancelled";
  progress: CloneProgress | null;
  /** what went wrong, in words */
  error: string | null;
  startedAt: number;
  endedAt: number | null;
  /** after it's in place: the apps the rescan found */
  apps: number | null;
};

/** A folder's entries as the Git tab lists them: folders with a "/", hidden ones too, sorted, the first `max`. */
export function listing(entries: { name: string; dir: boolean }[], max = 30): { entries: string[]; more: number } {
  const names = entries
    .map((e) => (e.dir ? `${e.name}/` : e.name))
    .sort((a, b) => a.localeCompare(b));
  return { entries: names.slice(0, max), more: Math.max(0, names.length - max) };
}

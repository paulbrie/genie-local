import "server-only";

import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { eq, inArray } from "drizzle-orm";

import { db } from "@/db";
import { projects, tasks } from "@/db/schema";
import { cleanEnv } from "@/lib/clean-env.mjs";
import {
  cleanLine,
  currentTerminal,
  JOB_ID_RE,
  parseProbe,
  parseServersConfig,
  type Probe,
  remoteProgram,
  type ServerConf,
  type ServerView,
  serverView,
  SLUG_RE,
  sshArgs,
  sshFailure,
  summaryLine,
} from "@/lib/servers-core";

// A project's work servers for the Servers tab (servers-core.ts has the rules). Read only while someone looks: a
// request asks each server (one ssh round, in parallel) when its last answer is over 15 s old, waits for this round
// at most 2.5 s (6 s while a server has never answered nor failed: the tab's first look), and shows what it has: a
// server slower than that shows its last answer, marked late, its own landing for the next look, so a dead or slow
// server never holds up the others for long. Nothing here writes to a server.

const ROOT = process.env.PROJECTS_ROOT ? process.env.PROJECTS_ROOT.replace(/\/projects\/?$/, "") || "/opt/project" : "/opt/project";
/** Where each project's servers are listed (git-ignored: the addresses are private); the release slots read it too. */
export const MACHINES_DIR = process.env.MACHINES_DIR || join(ROOT, ".machines");
/** The program sent to a server (tools/servers, shared with the agents' command). */
const REMOTE = process.env.SERVERS_REMOTE || join(ROOT, "tools/servers/remote.py");
const FRESH_MS = 15_000;
const WAIT_MS = 2_500;
const FIRST_WAIT_MS = 6_000;
const PROBE_TIMEOUT_MS = 15_000;
const TAIL_TIMEOUT_MS = 12_000;
const OUT_CAP = 2 * 1024 * 1024;
const SEEN_FILE = join(MACHINES_DIR, ".last-seen.json");

type Config = { servers: ServerConf[] } | { error: string };

/** The project's servers, or null when it has none configured. */
export async function readServersConfig(slug: string): Promise<Config | null> {
  if (!SLUG_RE.test(slug)) return null;
  const file = join(MACHINES_DIR, `${slug}.json`);
  let text: string;
  try {
    if ((await stat(file)).size > 256 * 1024) return { error: `${file} is too large` };
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { error: `can't read ${file}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: `${file} isn't JSON` };
  }
  const out = parseServersConfig(raw);
  return "error" in out ? { error: `${file}: ${out.error}` } : out;
}

/** Whether a project has servers configured (the tab shows then); a cheap look for the layout and lists. */
export function hasServers(slug: string): boolean {
  return SLUG_RE.test(slug) && existsSync(join(MACHINES_DIR, `${slug}.json`));
}

/** The projects with servers configured. */
export function projectsWithServers(): Set<string> {
  try {
    return new Set(readdirSync(MACHINES_DIR).filter((f) => f.endsWith(".json") && SLUG_RE.test(f.slice(0, -5))).map((f) => f.slice(0, -5)));
  } catch {
    return new Set();
  }
}

// ── asking a server ─────────────────────────────────────────────────────────

let program: { text: string; at: number } | null = null;
async function remoteSource(): Promise<string> {
  if (program && Date.now() - program.at < 60_000) return program.text;
  program = { text: await readFile(REMOTE, "utf8"), at: Date.now() };
  return program.text;
}

type Answer = { ok: true; stdout: string } | { ok: false; error: string };

/** One ssh round to a server: its program on stdin, the answer bounded, killed at the timeout. */
async function ask(s: ServerConf, request: Record<string, unknown>, timeoutMs: number): Promise<Answer> {
  let source: string;
  try {
    source = await remoteSource();
  } catch {
    return { ok: false, error: `the servers tool is missing (${REMOTE})` };
  }
  return new Promise((resolve) => {
    const child = spawn("ssh", sshArgs(s, homedir()), { env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let outLen = 0;
    let err = "";
    let timedOut = false;
    let over = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      outLen += b.length;
      if (outLen > OUT_CAP) {
        over = true;
        child.kill("SIGKILL");
      } else out.push(b);
    });
    child.stderr.on("data", (b: Buffer) => {
      if (err.length < 16_384) err += b.toString("utf8");
    });
    child.stdin.on("error", () => {});
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, error: "ssh couldn't be started" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (over) return resolve({ ok: false, error: "an answer too large to read" });
      const stdout = Buffer.concat(out).toString("utf8");
      if (code === 0 && stdout.trim()) return resolve({ ok: true, stdout });
      resolve({ ok: false, error: sshFailure(err, code, timedOut, Math.round(timeoutMs / 1000)) });
    });
    child.stdin.end(remoteProgram(source, request));
  });
}

type Slot = {
  key: string;
  probe: Probe | null;
  readAt: number | null;
  error: string | null;
  lastSeen: number | null;
  askedAt: number;
  inflight: Promise<void> | null;
};

const slots = new Map<string, Slot>();
let seen: Record<string, number> | null = null;

async function loadSeen(): Promise<Record<string, number>> {
  if (seen) return seen;
  try {
    const raw = JSON.parse(await readFile(SEEN_FILE, "utf8")) as unknown;
    seen = {};
    if (raw && typeof raw === "object")
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v) && k.length < 200) seen[k] = v;
  } catch {
    seen = {};
  }
  return seen;
}

let seenWrite: Promise<void> = Promise.resolve();
function saveSeen() {
  const data = JSON.stringify(seen ?? {});
  seenWrite = seenWrite
    .then(async () => {
      await mkdir(MACHINES_DIR, { recursive: true });
      const tmp = `${SEEN_FILE}.${process.pid}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, SEEN_FILE);
    })
    .catch(() => {
      /* best effort: "last seen" is then this process's own */
    });
}

function probeInto(slot: Slot, s: ServerConf, id: string) {
  slot.askedAt = Date.now();
  slot.inflight = (async () => {
    const answer = await ask(s, { action: "probe" }, PROBE_TIMEOUT_MS);
    const now = Date.now();
    if (answer.ok) {
      const probe = parseProbe(answer.stdout);
      if (probe) {
        Object.assign(slot, { probe, readAt: now, error: null, lastSeen: now });
        (await loadSeen())[id] = now;
        saveSeen();
      } else slot.error = "gave an answer that couldn't be read";
    } else slot.error = answer.error;
  })().finally(() => {
    slot.inflight = null;
  });
}

export type ServersStatus = {
  summary: string;
  servers: ServerView[];
  /** each recorded agent's terminal now (by job id), for a link: absent when it's closed */
  terminals: Record<string, string>;
  tickets: Record<number, { title: string; status: string; project: string }>;
  checkedAt: number;
};

/** What every server of the project is doing; null when it has none configured. */
export async function serversStatus(slug: string): Promise<ServersStatus | { error: string } | null> {
  const conf = await readServersConfig(slug);
  if (!conf || "error" in conf) return conf;
  const lastSeen = await loadSeen();
  const now = Date.now();
  const mine = conf.servers.map((s) => {
    const id = `${slug}/${s.name}`;
    const key = `${s.host}|${s.port}|${s.user}|${s.key ?? ""}`;
    let slot = slots.get(id);
    if (!slot || slot.key !== key) {
      slot = { key, probe: null, readAt: null, error: null, lastSeen: lastSeen[id] ?? null, askedAt: 0, inflight: null };
      slots.set(id, slot);
    }
    if (!slot.inflight && now - slot.askedAt >= FRESH_MS) probeInto(slot, s, id);
    return { s, slot };
  });
  const waiting = mine.map(({ slot }) => slot.inflight).filter((p): p is Promise<void> => !!p);
  const first = mine.some(({ slot }) => slot.inflight && !slot.probe && !slot.error);
  if (waiting.length) await Promise.race([Promise.allSettled(waiting), new Promise((r) => setTimeout(r, first ? FIRST_WAIT_MS : WAIT_MS))]);

  const servers = mine.map(({ s, slot }) => serverView(s, { ...slot, pending: !!slot.inflight }));
  const [sessions, tickets] = await Promise.all([terminalSessions(), ticketTitles(servers)]);
  const terminals: Record<string, string> = {};
  for (const v of servers)
    for (const j of [...v.jobs, ...v.recent]) {
      const t = j.agent && j.id ? currentTerminal(j.agent, sessions) : null;
      if (t && j.id) terminals[`${v.name}/${j.id}`] = t;
    }
  return { summary: summaryLine(servers), servers, terminals, tickets, checkedAt: Date.now() };
}

/** The admin's terminals now: tmux's session id, creation time and name (as listTerminals reads them). */
function terminalSessions(): Promise<{ id: string; created: number; name: string }[]> {
  return new Promise((resolve) =>
    execFile("tmux", ["list-sessions", "-F", "#{session_id}\t#{session_created}\t#{session_name}"], { env: cleanEnv(), timeout: 3000 }, (err, out) => {
      if (err) return resolve([]);
      resolve(
        String(out)
          .split("\n")
          .map((l) => l.split("\t"))
          .filter((f) => f.length === 3 && f[2].startsWith("admin-"))
          .map(([id, created, name]) => ({ id, created: Number(created) || 0, name: name.slice("admin-".length) })),
      );
    }),
  );
}

/** The tickets the jobs are for: title, status and project, for their links. */
async function ticketTitles(servers: ServerView[]): Promise<ServersStatus["tickets"]> {
  const ids = [...new Set(servers.flatMap((v) => [...v.jobs, ...v.recent]).map((j) => j.ticket).filter((t): t is number => t !== null))].slice(0, 200);
  if (!ids.length) return {};
  try {
    const rows = await db
      .select({ id: tasks.id, title: tasks.title, status: tasks.status, project: projects.slug })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(inArray(tasks.id, ids));
    return Object.fromEntries(rows.map((r) => [r.id, { title: r.title.slice(0, 200), status: r.status, project: r.project }]));
  } catch {
    return {};
  }
}

/** A recorded job's last log lines, read on demand (cleaned and redacted). */
export async function jobLogTail(slug: string, server: string, job: string, lines: number): Promise<{ lines: string[]; missing: boolean } | { error: string; status: number }> {
  if (!JOB_ID_RE.test(job)) return { error: "bad job id", status: 400 };
  const conf = await readServersConfig(slug);
  if (!conf) return { error: "no servers here", status: 404 };
  if ("error" in conf) return { error: conf.error, status: 500 };
  const s = conf.servers.find((x) => x.name === server);
  if (!s) return { error: "no such server", status: 404 };
  const answer = await ask(s, { action: "tail", id: job, lines: Math.max(1, Math.min(200, Math.round(lines))) }, TAIL_TIMEOUT_MS);
  if (!answer.ok) return { error: `${s.name}: ${answer.error}`, status: 502 };
  let raw: unknown;
  try {
    raw = JSON.parse(answer.stdout.trimEnd().split("\n").at(-1) ?? "");
  } catch {
    return { error: `${s.name} gave an answer that couldn't be read`, status: 502 };
  }
  const a = raw as { ok?: unknown; lines?: unknown; missing?: unknown; error?: unknown };
  if (a?.ok !== true || !Array.isArray(a.lines)) return { error: typeof a?.error === "string" ? cleanLine(a.error, 200) : "refused", status: 404 };
  return { lines: a.lines.slice(-200).filter((l): l is string => typeof l === "string").map((l) => cleanLine(l, 500)), missing: a.missing === true };
}

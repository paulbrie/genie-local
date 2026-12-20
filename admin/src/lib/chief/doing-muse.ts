// Asking Muse from the admin, for a working thread's line (doing-run.ts): the repository's own `tools/muse/muse`, run
// as a child process, never the pod itself. The muse tool's gate is the only code that holds the key and the pod's
// address, scans what leaves (secret shapes, the closed projects' names and paths) and keeps the ledger the Usage tab
// reads (`--job chief-doing-<UTC day>`, so these calls are told apart from staff jobs in its `jobs/`); the admin never
// reads its settings' file or its key, only `muse config projects --json` (the allowed projects and whether it can
// call; never the address) and the answer on stdout. The child gets a short environment of its own (none of the
// admin's database URL or keys). doing-muse.test.ts runs it against a stub and against tools/muse/mockpod.py.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { PROJECT_RE } from "./core";
import { DOING, type DoingOutcome, type MuseAccess } from "./doing-core";

/** An environment as read here (process.env, or a test's own). */
export type Env = Readonly<Record<string, string | undefined>>;

/** The muse command: MUSE_BIN (the tests' stub), else the repository's tools/muse/muse. */
export const museBin = (env: Env = process.env) => env.MUSE_BIN || path.join(env.ADMIN_REPO || "/opt/project", "tools", "muse", "muse");

/** The muse tool's settings' file (only whether it exists is asked: it is never read here). */
export const museSettings = (env: Env = process.env) => path.join(env.MUSE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".config", "muse"), "config.toml");

/** CHIEF_DOING: "off" asks nothing, "on" asks; unset, on only where the muse tool is set up (its settings' file exists). */
export function doingOn(env: Env = process.env): boolean {
  const v = (env.CHIEF_DOING ?? "").trim().toLowerCase();
  if (v === "off" || v === "0" || v === "false") return false;
  if (v === "on" || v === "1" || v === "true") return true;
  return existsSync(museSettings(env));
}

/** The daily cap of calls, all threads together: CHIEF_DOING_DAILY (0 asks nothing), else DOING.daily. */
export function dailyCap(env: Env = process.env): number {
  const n = Number(env.CHIEF_DOING_DAILY);
  return env.CHIEF_DOING_DAILY !== undefined && env.CHIEF_DOING_DAILY.trim() !== "" && Number.isSafeInteger(n) && n >= 0 ? n : DOING.daily;
}

/** The child's environment: what the muse tool needs (its folders' overrides only where the tests set them), nothing of the admin's own. */
export function museEnv(env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = { PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin", HOME: env.HOME || os.homedir(), LANG: env.LANG || "C.UTF-8" };
  for (const k of ["USER", "LOGNAME", "TZ", "MUSE_CONFIG_DIR", "MUSE_STATE_DIR", "MUSE_PROJECTS_ROOT", "MUSE_TEST_LOOPBACK", "MUSE_GENIE_LOCAL_ROOT"]) {
    const v = env[k];
    if (v) out[k] = v;
  }
  return out;
}

/** The job the calls count against in muse's ledger: one a UTC day (its budget, `[budget] job_tokens`, a ceiling too). */
export const doingJob = (now: number) => `chief-doing-${new Date(now).toISOString().slice(0, 10).replace(/-/g, "")}`;

type Ran = { code: number | null; out: string; usage: { in: number; out: number } | null; timedOut: boolean; error: string | null };

/**
 * One run of the muse command: the input on stdin, stdout kept (64 KB at most), of stderr only its usage line ("muse:
 * 812 in, 64 out (counted)…": nothing else of it is kept), stopped at the deadline (SIGTERM, then SIGKILL 3 s later).
 */
function run(bin: string, args: string[], input: string, timeoutMs: number, env: Record<string, string>): Promise<Ran> {
  return new Promise((resolve) => {
    let out = "";
    let errTail = "";
    let usage: Ran["usage"] = null;
    let timedOut = false;
    let done = false;
    const child = spawn(bin, args, { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    const finish = (r: Omit<Ran, "out" | "usage" | "timedOut">) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...r, out, usage, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
    }, timeoutMs);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (s: string) => {
      if (out.length < 65_536) out += s.slice(0, 65_536 - out.length);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (s: string) => {
      // (line by line, only the usage line is read; the rest is dropped as it comes)
      const lines = (errTail + s).split("\n");
      errTail = (lines.pop() ?? "").slice(-512);
      for (const l of lines) {
        const m = /^muse: (\d+) in, (\d+) out\b/.exec(l);
        if (m) usage = { in: Number(m[1]), out: Number(m[2]) };
      }
    });
    child.on("error", (e) => finish({ code: null, error: (e as NodeJS.ErrnoException).code ?? "spawn" }));
    child.on("close", (code) => finish({ code, error: null }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export type MuseAnswer =
  | { ok: true; text: string; tokensIn: number | null; tokensOut: number | null }
  | { ok: false; outcome: Exclude<DoingOutcome, "asking" | "ok" | "invalid">; why: string; tokensIn: number | null; tokensOut: number | null };

/** muse ask's exit codes (tools/muse/README.md) in the row's words. */
const EXIT: Record<number, [Exclude<DoingOutcome, "asking" | "ok" | "invalid">, string]> = {
  1: ["failed", "the answer was cut or not taken (exit 1)"],
  2: ["failed", "muse refused the command line (exit 2)"],
  65: ["refused", "the gate refused the thread's text, nothing was sent (exit 65)"],
  69: ["failed", "the pod is down or the answer was dropped (exit 69)"],
  70: ["timeout", "muse's own time limit (exit 70)"],
  75: ["budget", "muse's budget is spent (exit 75)"],
  77: ["failed", "the pod refuses the key (exit 77)"],
  78: ["failed", "muse's settings or key are wrong (exit 78)"],
};

/**
 * One question to Muse: `muse ask --job <job> --max-tokens 16000 -`, the prompt on stdin (never in the command line,
 * which other users of the server could read), the answer on stdout. Room for 16,000 tokens (Muse reasons before it
 * answers; a small cap cuts it off silently): the line is cut here, by the check, never by the cap.
 */
export async function askMuse(prompt: string, o: { job: string; timeoutMs?: number; env?: Env }): Promise<MuseAnswer> {
  const env = o.env ?? process.env;
  const r = await run(museBin(env), ["ask", "--job", o.job, "--max-tokens", String(DOING.maxTokens), "-"], prompt, o.timeoutMs ?? DOING.timeoutMs, museEnv(env));
  const tokens = { tokensIn: r.usage?.in ?? null, tokensOut: r.usage?.out ?? null };
  if (r.timedOut) return { ok: false, outcome: "timeout", why: `no answer in ${Math.round((o.timeoutMs ?? DOING.timeoutMs) / 1000)} s`, ...tokens };
  if (r.error) return { ok: false, outcome: "failed", why: r.error === "ENOENT" ? "the muse command isn't there" : `muse didn't start (${r.error})`, ...tokens };
  if (r.code === 0) return { ok: true, text: r.out, ...tokens };
  const [outcome, why] = EXIT[r.code ?? -1] ?? ["failed", `muse ended with ${r.code === null ? "a signal" : `exit ${r.code}`}`];
  return { ok: false, outcome, why, ...tokens };
}

/**
 * What Muse may be asked about: `muse config projects --json`, `{"projects": [...], "ready": bool}` and nothing else
 * (the muse tool says no more: never the pod's address, the model or the key). Null when it can't be read (no muse
 * command, its answer not that): then nothing is asked.
 */
export async function readMuseAccess(env: Env = process.env, timeoutMs = 15_000): Promise<MuseAccess> {
  const r = await run(museBin(env), ["config", "projects", "--json"], "", timeoutMs, museEnv(env));
  if (r.timedOut || r.error || (r.code !== 0 && r.code !== 78)) return null;
  try {
    const j = JSON.parse(r.out) as unknown;
    if (!j || typeof j !== "object" || Array.isArray(j)) return null;
    const { projects, ready } = j as { projects?: unknown; ready?: unknown };
    if (!Array.isArray(projects) || typeof ready !== "boolean") return null;
    return { projects: projects.filter((p): p is string => typeof p === "string" && PROJECT_RE.test(p)), ready: r.code === 0 && ready };
  } catch {
    return null;
  }
}

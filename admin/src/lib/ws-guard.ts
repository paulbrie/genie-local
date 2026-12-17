import "server-only";

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";

import { cleanEnv } from "@/lib/clean-env.mjs";
import { unshielded } from "@/lib/oom-shield.mjs";
import { scopeArgs, scopeUnit } from "@/lib/run-isolation";
import { RUN_LOG_ROOT, runCapabilities } from "@/lib/runner";
import { HEALTH_PATH } from "@/lib/ws-guard-core.mjs";

/**
 * The WebSocket handshake guard's keeper (the guard itself: server/ws-guard.mjs; why: AGENTS.md, "WebSocket
 * handshakes"). The live admin runs it, apart from itself (its own systemd user scope, else a detached child), so an
 * admin restart or deploy leaves the projects' sockets open; a newer guard takes over from an older one without
 * cutting them. The generated nginx include sends the projects' handshakes to it only while it answers here
 * (wsGuardPort), and falls back to the app when it can't be reached.
 *
 * WS_GUARD_PORT (2999: under the apps' range, so never an app's), WS_GUARD=off for none (the include then routes as
 * before, its Origin rule aside), WS_GUARD_HANDSHAKE_MS / WS_GUARD_SILENT_TTL_MS passed on to it.
 */

export const WS_GUARD_PORT = Number(process.env.WS_GUARD_PORT || 2999);
const OFF = process.env.WS_GUARD === "off";
/** What the guard runs: its script and its core, hashed into its version. */
const GUARD_FILES = ["server/ws-guard.mjs", "src/lib/ws-guard-core.mjs"];
export const WS_GUARD_LOG = path.join(RUN_LOG_ROOT, "spiridus-ws-guard.log");
const GUARD_MEM_MB = 256;

export type GuardHealth = {
  guard: string;
  version: string;
  pid: number;
  started: string;
  port: number;
  handshakeMs: number;
  open: number;
  tunnels: number;
  draining: boolean;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The guard on `port`, as it says itself; null when nothing answers there as one does (within 1.5 s). */
export function probeWsGuard(port = WS_GUARD_PORT): Promise<GuardHealth | null> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: HEALTH_PATH, timeout: 1500, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        body += c;
        if (body.length > 4096) req.destroy();
      });
      res.on("end", () => {
        try {
          const j = JSON.parse(body) as GuardHealth;
          resolve(res.statusCode === 200 && j?.guard === "spiridus-ws-guard" && Number.isInteger(j.pid) ? j : null);
        } catch {
          resolve(null);
        }
      });
      res.on("error", () => resolve(null));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

/**
 * The same, asked up to three times before it's taken for gone: one slow answer on a busy box would otherwise start a
 * second guard beside the first, and write the include and reload nginx twice for nothing.
 */
async function findWsGuard(): Promise<GuardHealth | null> {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(500);
    const h = await probeWsGuard();
    if (h) return h;
  }
  return null;
}

/** This admin's guard: its script's path and version (a hash of its files); null when they aren't here. */
async function guardBuild(): Promise<{ script: string; version: string } | null> {
  const hash = createHash("sha256");
  for (const rel of GUARD_FILES) {
    const text = await fs.readFile(path.join(process.cwd(), rel)).catch(() => null);
    if (!text) return null;
    hash.update(rel).update("\0").update(text);
  }
  return { script: path.join(process.cwd(), GUARD_FILES[0]), version: hash.digest("hex").slice(0, 12) };
}

let known: { at: number; port: number | null } = { at: 0, port: null };

/** The guard's port while one answers (asked at most every 10 s), for the include; null when none, or WS_GUARD=off. */
export async function wsGuardPort(): Promise<number | null> {
  if (OFF) return null;
  if (Date.now() - known.at < 10_000) return known.port;
  const h = await findWsGuard();
  known = { at: Date.now(), port: h ? WS_GUARD_PORT : null };
  return known.port;
}

/**
 * The guard up, of this admin's version: one of another version is replaced (the new one listens beside it and tells
 * it to leave; it goes once its sockets have closed). `changed`: a guard was started.
 */
export async function ensureWsGuard(): Promise<{ ok: boolean; changed: boolean; message: string }> {
  if (OFF) return { ok: false, changed: false, message: "WS_GUARD=off" };
  const build = await guardBuild();
  if (!build) return { ok: false, changed: false, message: `${GUARD_FILES.join(", ")} not found under ${process.cwd()}` };
  const now = await findWsGuard();
  if (now?.version === build.version) return { ok: true, changed: false, message: `guard ${now.version} (pid ${now.pid}) up` };

  await fs.mkdir(RUN_LOG_ROOT, { recursive: true });
  const argv = [process.execPath, build.script];
  const can = await runCapabilities();
  const unit = scopeUnit("ws-guard");
  const [cmd, ...args] = can.scopes ? ["systemd-run", ...scopeArgs(unit, { memMaxMb: GUARD_MEM_MB, cpus: null }, argv)] : unshielded(argv);
  const pass = (k: string) => (process.env[k] ? { [k]: process.env[k] as string } : {});
  const env = cleanEnv(process.env, {
    WS_GUARD_PORT: String(WS_GUARD_PORT),
    WS_GUARD_VERSION: build.version,
    ...(now ? { WS_GUARD_REPLACES: String(now.pid) } : {}),
    ...pass("WS_GUARD_HANDSHAKE_MS"),
    ...pass("WS_GUARD_SILENT_TTL_MS"),
    XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? 0}`,
  });
  await fs.appendFile(
    WS_GUARD_LOG,
    `\n[admin ${new Date().toISOString()}] starting the WebSocket handshake guard ${build.version} on 127.0.0.1:${WS_GUARD_PORT}` +
      `${now ? `, replacing ${now.version} (pid ${now.pid})` : ""}${can.scopes ? `, in ${unit}` : ""}\n`,
  );
  const fd = openSync(WS_GUARD_LOG, "a");
  try {
    const child = spawn(cmd, args, { cwd: RUN_LOG_ROOT, detached: true, stdio: ["ignore", fd, fd], env });
    child.on("error", (e) => void fs.appendFile(WS_GUARD_LOG, `[admin] couldn't start ${cmd}: ${e.message}\n`).catch(() => {}));
    child.unref();
  } finally {
    closeSync(fd);
  }
  // (with two listening for a moment, a probe can land on the old one until it has closed its listener)
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    const h = await probeWsGuard();
    if (h?.version === build.version) {
      known = { at: Date.now(), port: WS_GUARD_PORT };
      return { ok: true, changed: true, message: `guard ${h.version} (pid ${h.pid}) started${now ? `, ${now.version} leaving` : ""}` };
    }
  }
  return { ok: false, changed: true, message: `the guard didn't come up on 127.0.0.1:${WS_GUARD_PORT}: see ${WS_GUARD_LOG}` };
}

/**
 * The live admin's: the guard kept up (at start, then every minute), and the include in line with it: at start (so
 * a deploy brings a new include with it), and whenever the guard comes or goes. `sync` writes the include if it
 * differs from the DB's and nginx takes it (src/lib/nginx.ts syncProjectsConf), saying what it did.
 */
export function startWsGuardKeeper(sync: (why: string) => Promise<string | null>): void {
  let last: number | null | undefined;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await ensureWsGuard();
      if (r.changed || !r.ok) console.log(`[ws-guard] ${r.message}`);
      known.at = 0;
      const port = await wsGuardPort();
      if (port !== last) {
        const said = await sync(last === undefined ? "admin start" : port ? "the guard is up" : "the guard is down");
        if (said) console.log(`[ws-guard] nginx include: ${said}`);
        last = port;
      }
    } catch (e) {
      console.warn(`[ws-guard] ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      busy = false;
    }
  };
  void tick();
  setInterval(() => void tick(), 60_000).unref();
}

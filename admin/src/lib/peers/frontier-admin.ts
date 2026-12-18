// The Frontier page (src/app/frontier; frontier-admin.test.ts): the pool, the certificates, the keys with the
// frontier scope and what they may use, the bridge's switch and battle limit, and its activity, for the server's admin
// only. Every method asks `who` first, which throws unless the request carries the session of an admin of the server
// (index.ts' frontierViewer: the shared login, or a user whose role is admin), so nothing is read or changed for a
// member or anyone else. No
// private key ever leaves the server through here: certificates' states and public certificates only.
//
// Storage: the pool, the switch and the limit stay in the bridge's folder, in inventory.json (atomically written,
// 0600), beside the certificates it names: the bridge reads that file at each request already, it works with no
// migration and across a rollback (an older build reads the same file), and the whole Frontier setup of a server is one
// folder. What belongs to a key (its grant) and the activity are in the database (migration 0045, frontier-store.ts).

import { promises as fs } from "node:fs";
import path from "node:path";

import { expiryOf, PEER_LIMITS } from "./core";
import { agentFor, callWorker, readConfig } from "./frontier";
import {
  battleMinutesInput,
  BATTLE_MINUTES,
  checkFailure,
  configJson,
  FIRST_GRANT,
  frontierOp,
  grantInput,
  parseGrant,
  workerInput,
  workerStatusOf,
  type CheckKind,
  type FrontierConfig,
  type FrontierGrant,
  type WorkerInput,
  type WorkerStatus,
} from "./frontier-core";
import {
  backupStamp,
  CertError,
  certPaths,
  certStates,
  CERT_FILES,
  CERT_KINDS,
  checkReplacement,
  installFiles,
  issueCa,
  issueClient,
  signWorkerRequest,
  type CertKind,
  type CertState,
} from "./frontier-certs";
import { allowedList, type FrontierDbState, type FrontierEventRow, type KeyChange, type NewFrontierKey } from "./frontier-store";
import { PeerError, PeerNotReady, type KeyListing, type PeerKey } from "./store";

/** What the page needs of the database (frontier-store.ts and store.ts, bound to the app's db; a stand-in in tests). */
export type FrontierKeyStore = {
  state(): Promise<FrontierDbState>;
  list(): Promise<KeyListing[]>;
  create(input: NewFrontierKey): Promise<{ key: string; row: PeerKey }>;
  change(id: number, c: KeyChange): Promise<PeerKey | null>;
  events(limit: number): Promise<FrontierEventRow[]>;
};

export type FrontierAdminDeps = {
  /** the admin of the server signed in, by name; throws for anyone else (a member too) */
  who: () => Promise<string>;
  dir: () => string;
  keys: FrontierKeyStore;
  now?: () => Date;
  log?: (line: string) => void;
  /** a worker's check (tests: shorter) */
  checkTimeoutMs?: number;
};

// ─── What the page shows ────────────────────────────────────────────────────

export type WorkerCheck = { name: string; at: string; ok: boolean; httpStatus: number | null; status: WorkerStatus | null; kind: CheckKind | "http" | null; words: string | null };
export type WorkerView = { name: string; address: string; tlsName: string | null; port: number; note: string | null; enabled: boolean; check: WorkerCheck | null };
export type KeyView = {
  id: number;
  name: string;
  note: string | null;
  state: "live" | "paused" | "expired";
  scoped: boolean;
  grant: FrontierGrant;
  /** set on the page or the CLI's way (none: everything, as before 0045) */
  grantSet: boolean;
  allowedFrom: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
};
export type EventView = { id: number; at: string; key: string | null; server: string | null; op: string; status: number | null; code: string | null; ms: number | null };

export type FrontierOverview = {
  /** the bridge's folder (the admin's eyes only) */
  dir: string;
  config: { state: "none" | "error" | "ok"; error: string | null };
  workers: WorkerView[];
  bridge: { enabled: boolean; battleMinutes: number; defaultMinutes: number; problems: string[] };
  certs: CertState[];
  db: (FrontierDbState & { keys: true }) | { keys: false; allowed: false; grants: false; events: false };
  /** live keys with the frontier scope */
  keys: KeyView[];
  /** live keys without it, which may be given it */
  others: { id: number; name: string }[];
  events: EventView[];
  limits: { allowEntries: number; battleMinutes: typeof BATTLE_MINUTES };
};

/** The last check of each worker, by this process (shown until the next one). */
const g = globalThis as unknown as { __frontierChecks?: Map<string, WorkerCheck> };
const lastChecks = () => (g.__frontierChecks ??= new Map());

/** The page's writes, one at a time in this process (the file is replaced whole each time). */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

export type Done<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const keyState = (k: PeerKey, now: Date): KeyView["state"] => (k.expiresAt && k.expiresAt <= now ? "expired" : k.paused ? "paused" : "live");

function keyView(k: PeerKey, now: Date): KeyView {
  return {
    id: k.id,
    name: k.name,
    note: k.note,
    state: keyState(k, now),
    scoped: k.scopes.includes("frontier"),
    grant: parseGrant(k.frontierGrant),
    grantSet: k.frontierGrant !== null && k.frontierGrant !== undefined,
    allowedFrom: k.allowedFrom,
    createdAt: k.createdAt.toISOString(),
    expiresAt: k.expiresAt?.toISOString() ?? null,
    lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
  };
}

/** A new inventory's start: no worker, the certificates where the page puts them, the bridge off. */
export function emptyConfig(dir: string): FrontierConfig {
  return {
    servers: [],
    cert: path.join(dir, CERT_FILES.client.cert),
    key: path.join(dir, CERT_FILES.client.key),
    ca: path.join(dir, CERT_FILES.workersCa.cert),
    version: null,
    bridge: { enabled: false, battleMinutes: BATTLE_MINUTES.default },
  };
}

/** Why the bridge doesn't work as it is (none: it does, once switched on). */
export function bridgeProblems(c: FrontierConfig | null, certs: CertState[]): string[] {
  const out: string[] = [];
  const by = (k: CertKind) => certs.find((s) => s.kind === k)!;
  const client = by("client");
  const ca = by("workersCa");
  if (!c || !c.servers.some((s) => s.enabled)) out.push("No worker is enabled.");
  if (!client.summary) out.push("The bridge has no certificate (Certificates).");
  else if (!client.keyPresent || client.keyMatches === false) out.push("The bridge's certificate has no matching key (Certificates).");
  else if (client.summary.expiry === "expired") out.push("The bridge's certificate has expired (Certificates).");
  if (!ca.summary) out.push("The workers' CA is missing: the bridge can't check the workers (Certificates).");
  else if (ca.summary.expiry === "expired") out.push("The workers' CA has expired (Certificates).");
  return out;
}

export function frontierAdmin(d: FrontierAdminDeps) {
  const now = () => (d.now ?? (() => new Date()))();
  const log = d.log ?? ((line: string) => console.warn(line));

  /** The config as it is, a new one when there's none; an inventory the page can't read is never written over. */
  async function current(): Promise<FrontierConfig | { error: string }> {
    const r = await readConfig(d.dir());
    if (r.state === "none") return emptyConfig(d.dir());
    if (r.state === "error") return { error: `inventory.json can't be read (${r.error}): fix or move it by hand; the page won't write over it.` };
    return r.config;
  }

  async function write(c: FrontierConfig): Promise<void> {
    await installFiles(d.dir(), [{ file: "inventory.json", text: configJson(c) }], now());
  }

  /** Change the config: read, change, write, one at a time. */
  function edit(by: string, what: string, fn: (c: FrontierConfig) => FrontierConfig | { error: string }): Promise<Done> {
    return serial(async () => {
      const c = await current();
      if ("error" in c) return { ok: false as const, error: c.error };
      const next = fn(c);
      if ("error" in next) return { ok: false as const, error: next.error };
      await write(next);
      log(`[frontier] ${by}: ${what}`);
      return { ok: true as const };
    });
  }

  /** A failure in words for the page: ours as they are, anything else said to be in the log. */
  function failed(e: unknown, what: string): { ok: false; error: string } {
    if (e instanceof PeerError || e instanceof CertError || e instanceof PeerNotReady) return { ok: false, error: e.message };
    log(`[frontier] ${what}: ${e instanceof Error ? e.message : String(e)}`);
    return { ok: false, error: `Couldn't ${what} (see the server log).` };
  }

  async function check(c: FrontierConfig, names: string[] | null): Promise<WorkerCheck[]> {
    const list = c.servers.filter((s) => !names || names.includes(s.name));
    const at = now().toISOString();
    let agent;
    const paths = certPaths(d.dir(), c);
    try {
      agent = await agentFor({ cert: paths.client.cert, key: paths.client.key, ca: paths.workersCa.cert });
    } catch {
      return list.map((s) => ({
        name: s.name,
        at,
        ok: false,
        httpStatus: null,
        status: null,
        kind: "our-certificate" as const,
        words: "Not checked: the bridge's certificate, its key or the workers' CA is missing or unreadable (Certificates).",
      }));
    }
    const op = frontierOp("GET", "status")!;
    const out = await Promise.all(
      list.map(async (s): Promise<WorkerCheck> => {
        try {
          const r = await callWorker(s, agent, { ...op, timeoutMs: d.checkTimeoutMs ?? 5_000 }, null, null);
          const parts: Buffer[] = [];
          let size = 0;
          for await (const chunk of r.body) {
            size += (chunk as Buffer).length;
            if (size > 64 * 1024) {
              r.body.destroy();
              throw Object.assign(new Error("too large"), { code: "FRONTIER_TOO_LARGE" });
            }
            parts.push(chunk as Buffer);
          }
          let json: unknown = null;
          try {
            json = JSON.parse(Buffer.concat(parts).toString("utf8"));
          } catch {
            return { name: s.name, at, ok: false, httpStatus: r.status, status: null, kind: "http", words: `It answered ${r.status}, not with JSON (is it the worker?).` };
          }
          if (r.status >= 400) return { name: s.name, at, ok: false, httpStatus: r.status, status: workerStatusOf(json), kind: "http", words: `It answered ${r.status}.` };
          return { name: s.name, at, ok: true, httpStatus: r.status, status: workerStatusOf(json), kind: null, words: null };
        } catch (e) {
          const f = checkFailure(e, s);
          return { name: s.name, at, ok: false, httpStatus: null, status: null, kind: f.kind, words: f.words };
        }
      }),
    );
    for (const r of out) lastChecks().set(r.name, r);
    return out;
  }

  /** The config's certificate paths pointed at the folder's own files for what was just written there. */
  const pointAt = (c: FrontierConfig, kinds: CertKind[]): FrontierConfig => ({
    ...c,
    ...(kinds.includes("workersCa") ? { ca: path.join(d.dir(), CERT_FILES.workersCa.cert) } : {}),
    ...(kinds.includes("client") ? { cert: path.join(d.dir(), CERT_FILES.client.cert), key: path.join(d.dir(), CERT_FILES.client.key) } : {}),
  });

  return {
    /** Everything the page shows. */
    async overview(): Promise<FrontierOverview> {
      await d.who();
      const at = now();
      const r = await readConfig(d.dir());
      const c = r.state === "ok" ? r.config : null;
      const certs = await certStates(d.dir(), c, at);
      let db: FrontierOverview["db"] = { keys: false, allowed: false, grants: false, events: false };
      let keys: KeyView[] = [];
      let others: { id: number; name: string }[] = [];
      let events: EventView[] = [];
      try {
        db = { ...(await d.keys.state()), keys: true };
        const list = (await d.keys.list()).filter((k) => !k.revokedAt);
        keys = list.filter((k) => k.scopes.includes("frontier")).map((k) => keyView(k, at));
        others = list.filter((k) => !k.scopes.includes("frontier") && !(k.expiresAt && k.expiresAt <= at)).map((k) => ({ id: k.id, name: k.name }));
        if (db.events) {
          events = (await d.keys.events(200)).map((e) => ({ id: e.id, at: e.at.toISOString(), key: e.keyName, server: e.server, op: e.op, status: e.status, code: e.code, ms: e.ms }));
        }
      } catch (e) {
        if (!(e instanceof PeerNotReady)) throw e;
      }
      return {
        dir: d.dir(),
        config: { state: r.state, error: r.state === "error" ? r.error : null },
        workers: (c?.servers ?? []).map((s) => ({
          name: s.name,
          address: s.ip,
          tlsName: s.host !== s.ip ? s.host : null,
          port: s.port,
          note: s.note,
          enabled: s.enabled,
          check: lastChecks().get(s.name) ?? null,
        })),
        bridge: { enabled: !!c?.bridge.enabled, battleMinutes: c?.bridge.battleMinutes ?? BATTLE_MINUTES.default, defaultMinutes: BATTLE_MINUTES.default, problems: bridgeProblems(c, certs) },
        certs,
        db,
        keys,
        others,
        events,
        limits: { allowEntries: PEER_LIMITS.allowEntries, battleMinutes: BATTLE_MINUTES },
      };
    },

    // ─── The pool ───

    async addWorker(input: WorkerInput): Promise<Done> {
      const by = await d.who();
      let name = "";
      return edit(by, "added a worker", (c) => {
        const w = workerInput(input, c.servers);
        if ("error" in w) return w;
        name = w.name;
        return { ...c, servers: [...c.servers, w] };
      }).then((r) => (r.ok ? (lastChecks().delete(name), r) : r));
    },

    async updateWorker(name: string, input: WorkerInput): Promise<Done> {
      const by = await d.who();
      return edit(by, `changed worker ${String(name).slice(0, 40)}`, (c) => {
        const old = c.servers.find((s) => s.name === name);
        if (!old) return { error: "No such worker (it may have been removed meanwhile)." };
        const w = workerInput({ ...input, name, enabled: input.enabled ?? old.enabled }, c.servers, name);
        if ("error" in w) return w;
        return { ...c, servers: c.servers.map((s) => (s.name === name ? w : s)) };
      });
    },

    async setWorkerEnabled(name: string, enabled: boolean): Promise<Done> {
      const by = await d.who();
      if (typeof enabled !== "boolean") return { ok: false, error: "On or off." };
      return edit(by, `${enabled ? "enabled" : "disabled"} worker ${String(name).slice(0, 40)}`, (c) => {
        if (!c.servers.some((s) => s.name === name)) return { error: "No such worker." };
        return { ...c, servers: c.servers.map((s) => (s.name === name ? { ...s, enabled } : s)) };
      });
    },

    async removeWorker(name: string): Promise<Done> {
      const by = await d.who();
      return edit(by, `removed worker ${String(name).slice(0, 40)}`, (c) => {
        if (!c.servers.some((s) => s.name === name)) return { error: "No such worker." };
        return { ...c, servers: c.servers.filter((s) => s.name !== name) };
      }).then((r) => (r.ok ? (lastChecks().delete(name), r) : r));
    },

    /** Each worker's status (or those named), as the bridge would reach it: switched off or not, enabled or not. */
    async checkWorkers(names?: string[] | null): Promise<Done<{ checks: WorkerCheck[] }>> {
      await d.who();
      const c = await current();
      if ("error" in c) return { ok: false, error: c.error };
      const want = Array.isArray(names) ? names.filter((n) => typeof n === "string") : null;
      return { ok: true, checks: await check(c, want) };
    },

    // ─── The bridge ───

    async setBridge(input: { enabled?: unknown; battleMinutes?: unknown }): Promise<Done> {
      const by = await d.who();
      if (input.enabled !== undefined && typeof input.enabled !== "boolean") return { ok: false, error: "On or off." };
      const minutes = input.battleMinutes === undefined ? undefined : battleMinutesInput(input.battleMinutes);
      if (minutes && typeof minutes === "object") return { ok: false, error: minutes.error };
      const words = [input.enabled === undefined ? "" : `switched the bridge ${input.enabled ? "on" : "off"}`, minutes === undefined ? "" : `set a battle's limit to ${minutes} min`].filter(Boolean).join(", ");
      return edit(by, words || "saved the bridge", (c) => ({
        ...c,
        bridge: { enabled: typeof input.enabled === "boolean" ? input.enabled : c.bridge.enabled, battleMinutes: minutes ?? c.bridge.battleMinutes },
      }));
    },

    // ─── The certificates ───

    /** One replaced by what was pasted or uploaded, checked first; the old files kept as .bak-<date>. */
    async replaceCert(kind: CertKind, certText: string, keyText: string | null): Promise<Done<{ warnings: string[] }>> {
      const by = await d.who();
      if (!CERT_KINDS.includes(kind) || typeof certText !== "string" || (keyText !== null && typeof keyText !== "string")) return { ok: false, error: "Nothing to replace with." };
      try {
        const coordinator = kind === "client" ? await fs.readFile(path.join(d.dir(), CERT_FILES.coordinatorCa.cert), "utf8").catch(() => null) : null;
        const checked = checkReplacement(kind, certText, keyText, now(), coordinator);
        if ("error" in checked) return { ok: false, error: checked.error };
        if (!checked.key && kind !== "client") {
          // (a CA without its key: what was kept of the old key would belong to another certificate)
          const oldKey = path.join(d.dir(), CERT_FILES[kind].key);
          const hasOld = await fs.stat(oldKey).then(() => true, () => false);
          if (hasOld) checked.warnings.push("Its key wasn't given: the old key was set aside (.bak), so nothing can be signed with this CA here.");
          return await serial(async () => {
            const c = await current();
            if ("error" in c) return { ok: false as const, error: c.error };
            await installFiles(d.dir(), [{ file: CERT_FILES[kind].cert, text: checked.cert }], now());
            if (hasOld) await fs.rename(oldKey, `${oldKey}.bak-${backupStamp(now())}`);
            if (kind === "workersCa") await write(pointAt(c, [kind]));
            log(`[frontier] ${by}: replaced the ${kind} certificate (no key)`);
            return { ok: true as const, warnings: checked.warnings };
          });
        }
        return await serial(async () => {
          const c = await current();
          if ("error" in c) return { ok: false as const, error: c.error };
          await installFiles(
            d.dir(),
            [
              { file: CERT_FILES[kind].cert, text: checked.cert },
              { file: CERT_FILES[kind].key, text: checked.key! },
            ],
            now(),
          );
          if (kind !== "coordinatorCa") await write(pointAt(c, [kind]));
          log(`[frontier] ${by}: replaced the ${kind} certificate and its key`);
          return { ok: true as const, warnings: checked.warnings };
        });
      } catch (e) {
        return failed(e, "replace it");
      }
    },

    /**
     * Generate what's asked (all three by default) that is missing; `replace`: anew even where one is (the old kept as
     * .bak-<date>). The bridge's certificate is signed by the coordinator CA, which needs its key here.
     */
    async generateCerts(kinds: CertKind[] | null, replace = false): Promise<Done<{ made: CertKind[]; kept: CertKind[] }>> {
      const by = await d.who();
      const want = (Array.isArray(kinds) && kinds.length ? kinds : [...CERT_KINDS]).filter((k) => CERT_KINDS.includes(k));
      if (!want.length) return { ok: false, error: "Nothing to generate." };
      try {
        return await serial(async () => {
          const c = await current();
          if ("error" in c) return { ok: false as const, error: c.error };
          const states = await certStates(d.dir(), c, now());
          const has = (k: CertKind) => states.find((s) => s.kind === k)!.present;
          const made: CertKind[] = [];
          const kept: CertKind[] = [];
          for (const k of CERT_KINDS) {
            if (!want.includes(k)) continue;
            if (has(k) && !replace) {
              kept.push(k);
              continue;
            }
            if (k === "client") {
              const coord = certPaths(d.dir(), c).coordinatorCa;
              const coordOk = await Promise.all([fs.stat(coord.cert), fs.stat(coord.key)]).then(() => true, () => false);
              if (!coordOk) throw new CertError("The bridge's certificate is signed by the coordinator CA, and this server has no coordinator CA with its key: generate that first (or replace the bridge's certificate with one signed elsewhere).");
              const made_ = await issueClient(d.dir(), coord);
              await installFiles(d.dir(), [{ file: CERT_FILES.client.cert, text: made_.cert }, { file: CERT_FILES.client.key, text: made_.key }], now());
            } else {
              const ca = await issueCa(d.dir(), k, now());
              await installFiles(d.dir(), [{ file: CERT_FILES[k].cert, text: ca.cert }, { file: CERT_FILES[k].key, text: ca.key }], now());
            }
            made.push(k);
          }
          if (made.length) await write(pointAt(c, made));
          log(`[frontier] ${by}: generated ${made.join(", ") || "nothing"}${kept.length ? ` (kept ${kept.join(", ")})` : ""}`);
          return { ok: true as const, made, kept };
        });
      } catch (e) {
        return failed(e, "generate them");
      }
    },

    /** A worker's certificate request signed by the workers' CA for that worker of the pool: the certificate (public). */
    async signWorker(name: string, csrText: string): Promise<Done<{ cert: string; coordinatorCa: string | null }>> {
      const by = await d.who();
      try {
        const c = await current();
        if ("error" in c) return { ok: false, error: c.error };
        const w = c.servers.find((s) => s.name === name);
        if (!w) return { ok: false, error: "Add the worker to the pool first: its certificate names its address and TLS name from there." };
        if (typeof csrText !== "string") return { ok: false, error: "Paste the worker's certificate request." };
        const p = certPaths(d.dir(), c);
        const caOk = await Promise.all([fs.stat(p.workersCa.cert), fs.stat(p.workersCa.key)]).then(() => true, () => false);
        if (!caOk) return { ok: false, error: "This server has no workers' CA with its key to sign with (Certificates)." };
        const cert = await signWorkerRequest(d.dir(), p.workersCa, csrText, w);
        const coordinatorCa = await fs.readFile(p.coordinatorCa.cert, "utf8").catch(() => null);
        log(`[frontier] ${by}: signed a certificate for worker ${w.name}`);
        return { ok: true, cert, coordinatorCa };
      } catch (e) {
        return failed(e, "sign it");
      }
    },

    // ─── Access: the keys with the frontier scope ───

    /** A new key with the scope: shown once, here, and never again. */
    async createKey(input: { name?: unknown; note?: unknown; expiresDays?: unknown; allowedFrom?: unknown; grant?: unknown }): Promise<Done<{ key: string; name: string }>> {
      const by = await d.who();
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const days = input.expiresDays === "never" ? "never" : input.expiresDays === undefined || input.expiresDays === null || input.expiresDays === "" ? undefined : String(input.expiresDays);
      const expires = expiryOf(days, now());
      if (expires && "error" in expires) return { ok: false, error: "Expiry is a number of days, 1 to 3650, or never." };
      const allowed = allowedList(Array.isArray(input.allowedFrom) ? input.allowedFrom.filter((a): a is string => typeof a === "string") : []);
      if ("error" in allowed) return { ok: false, error: allowed.error };
      const grant = input.grant === undefined ? FIRST_GRANT : grantInput(input.grant);
      if ("error" in grant) return { ok: false, error: grant.error };
      try {
        const made = await d.keys.create({ name, note: typeof input.note === "string" ? input.note : null, expiresAt: expires, allowedFrom: allowed, grant, by: `page:${by}` });
        log(`[frontier] ${by}: made key ${made.row.name} (${grant.calls === "all" ? "sessions and battles" : "status only"})`);
        return { ok: true, key: made.key, name: made.row.name };
      } catch (e) {
        return failed(e, "make the key");
      }
    },

    /** Pause, resume, revoke; give the scope (status only on every worker, unless it had a grant) or take it off. */
    async keyAction(id: number, action: "pause" | "resume" | "revoke" | "grant-scope" | "remove-scope"): Promise<Done> {
      const by = await d.who();
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "No such key." };
      const c: KeyChange | null =
        action === "pause" || action === "resume" || action === "revoke"
          ? { kind: action }
          : action === "grant-scope"
            ? { kind: "scope", on: true, grant: FIRST_GRANT }
            : action === "remove-scope"
              ? { kind: "scope", on: false }
              : null;
      if (!c) return { ok: false, error: "No such action." };
      try {
        const k = await d.keys.change(id, c);
        if (!k) return { ok: false, error: "That key isn't live any more (revoked meanwhile?)." };
        log(`[frontier] ${by}: ${action} on key ${k.name}`);
        return { ok: true };
      } catch (e) {
        return failed(e, "change the key");
      }
    },

    /** What a key may use (workers, calls) and where from (allowed addresses). */
    async setKeyAccess(id: number, input: { grant?: unknown; allowedFrom?: unknown }): Promise<Done> {
      const by = await d.who();
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "No such key." };
      const grant = input.grant === undefined ? undefined : grantInput(input.grant);
      if (grant && "error" in grant) return { ok: false, error: grant.error };
      const allowed = input.allowedFrom === undefined ? undefined : allowedList(Array.isArray(input.allowedFrom) ? input.allowedFrom.filter((a): a is string => typeof a === "string") : []);
      if (allowed && "error" in allowed) return { ok: false, error: allowed.error };
      try {
        let k: PeerKey | null = null;
        if (allowed) k = await d.keys.change(id, { kind: "allowed", list: allowed });
        if (grant && (k || !allowed)) k = await d.keys.change(id, { kind: "grant", grant });
        if (!k) return { ok: false, error: "That key isn't live any more (revoked meanwhile?)." };
        log(`[frontier] ${by}: changed what key ${k.name} may use`);
        return { ok: true };
      } catch (e) {
        return failed(e, "change the key");
      }
    },
  };
}

export type FrontierAdmin = ReturnType<typeof frontierAdmin>;

/** For tests: a fresh process's memory of checks. */
export const forgetChecks = () => lastChecks().clear();

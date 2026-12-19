import "server-only";

import { and, desc, eq, isNull } from "drizzle-orm";

import { db } from "@/db";
import { browserLinks } from "@/db/schema";
import { protoOf, type LinkInfo, type Protocol } from "@/lib/browsers/proto-core.mjs";

export type { LinkInfo, Protocol };

/** A tab the extension shares with Spiridush, as it reports them. */
export type BrowserTab = {
  id: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  /** Opened by Spiridush (rather than shared by its user). */
  opened?: boolean;
  /** chrome.debugger is attached to it. */
  attached?: boolean;
};

/** What Spiridush Desktop (its own repo, paulbrie/spiridush-desktop) reports about its computer. */
export type DesktopState = {
  displays?: { id: number; name: string; x: number; y: number; width: number; height: number; scale: number; primary: boolean }[];
  os?: string;
  hostname?: string;
  user?: string;
  paused?: boolean;
  /** what this computer's owner lets Spiridush do here (a pairing can allow the local models alone) */
  allow?: { screen?: boolean; input?: boolean; shell?: boolean; files?: boolean; models?: boolean };
  /** what macOS lets the app do (Screen Recording, Accessibility) */
  permissions?: { screen?: boolean; accessibility?: boolean };
  /** its local models (Ollama), when allowed: the address and the list, or why it can't be reached */
  models?: { url?: string; list?: { name: string; size?: number; family?: string; parameters?: string }[]; error?: string } | null;
  /** model calls under way there */
  runs?: number;
};

/** A piece of a streamed answer (Spiridush Desktop's `ollama` command): the head first, then the body's text. */
export type Chunk = { head?: { status: number; contentType: string }; data?: string };

type Live = {
  id: number;
  name: string;
  kind: "chrome" | "desktop";
  online: true;
  connectedAt: number;
  ip: string;
  info: LinkInfo;
  /** the protocol it said it speaks in its claim or hello */
  proto: number;
  tabs: BrowserTab[];
  unsharedTabs: number;
  state: DesktopState;
};

export type BridgeEvent = { seq: number; at: number; kind: string; tabId?: number; data?: unknown };

/** What the browser bridge in server.mjs (server/browser-bridge.mjs) exposes to route handlers (same process). */
type Hub = {
  createPairCode(createdBy: string | null): { code: string; expiresAt: number };
  connected(): Live[];
  get(id: number): Live | null;
  protocol(): Protocol;
  command(id: number, type: string, args?: Record<string, unknown>, timeoutMs?: number, onChunk?: (c: Chunk) => void): Promise<unknown>;
  events(id: number, after?: number, waitMs?: number): Promise<{ seq: number; events: BridgeEvent[] }>;
  disconnect(id: number): boolean;
};

/** Null when Next runs without the custom server (e.g. a bare `next dev`). */
export function browserBridge(): Hub | null {
  return (globalThis as { __browserBridge?: Hub }).__browserBridge ?? null;
}

export type BrowserSummary = {
  id: number;
  name: string;
  kind: "chrome" | "desktop";
  createdBy: string | null;
  createdAt: Date;
  lastSeenAt: Date | null;
  info: LinkInfo;
  /** the protocol it speaks: live, else the one its last claim or hello said (a hello refused as too old too), else 1 */
  proto: number;
  online: boolean;
  connectedAt: number | null;
  tabs: BrowserTab[];
  unsharedTabs: number;
  state: DesktopState;
  /** a computer whose local models stand in for this server's own Ollama (server/ollama-gateway.mjs) */
  servesOllama: boolean;
};

/** Every paired (not revoked) browser, connected ones first. */
export async function listBrowsers(): Promise<BrowserSummary[]> {
  const rows = await db
    .select()
    .from(browserLinks)
    .where(isNull(browserLinks.revokedAt))
    .orderBy(desc(browserLinks.lastSeenAt), desc(browserLinks.id));
  const live = new Map((browserBridge()?.connected() ?? []).map((b) => [b.id, b]));
  return rows
    .map((r) => {
      const l = live.get(r.id);
      const info = (l?.info ?? r.info ?? {}) as LinkInfo;
      return {
        id: r.id,
        name: r.name,
        kind: (r.kind === "desktop" ? "desktop" : "chrome") as "chrome" | "desktop",
        createdBy: r.createdBy,
        createdAt: r.createdAt,
        lastSeenAt: r.lastSeenAt,
        info,
        proto: l?.proto ?? protoOf(info),
        online: !!l,
        connectedAt: l?.connectedAt ?? null,
        tabs: l?.tabs ?? [],
        unsharedTabs: l?.unsharedTabs ?? 0,
        state: l?.state ?? {},
        servesOllama: r.servesOllama,
      };
    })
    .sort((a, b) => Number(b.online) - Number(a.online));
}

export async function renameBrowser(id: number, name: string): Promise<boolean> {
  const rows = await db
    .update(browserLinks)
    .set({ name })
    .where(and(eq(browserLinks.id, id), isNull(browserLinks.revokedAt)))
    .returning({ id: browserLinks.id });
  return rows.length > 0;
}

/** Mark a computer as the one whose local models are this server's Ollama (one at a time), or unmark it. */
export async function setServesOllama(id: number, on: boolean): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (on) await tx.update(browserLinks).set({ servesOllama: false }).where(eq(browserLinks.servesOllama, true));
    const rows = await tx
      .update(browserLinks)
      .set({ servesOllama: on })
      .where(and(eq(browserLinks.id, id), isNull(browserLinks.revokedAt)))
      .returning({ id: browserLinks.id });
    return rows.length > 0;
  });
}

/** The protocol the hub speaks and the oldest it serves; null without the hub (a bare `next dev`). */
export function hubProtocol(): Protocol | null {
  return browserBridge()?.protocol() ?? null;
}

/** Where this box's Ollama gateway listens (OLLAMA_GATEWAY; "" when off). */
export function ollamaGateway(): string {
  const spec = (process.env.OLLAMA_GATEWAY ?? "127.0.0.1:11434").trim();
  return spec === "off" || spec === "0" ? "" : spec;
}

/** Unpair: the token stops working and the socket, if any, is dropped. */
export async function revokeBrowser(id: number): Promise<boolean> {
  const rows = await db
    .update(browserLinks)
    .set({ revokedAt: new Date() })
    .where(and(eq(browserLinks.id, id), isNull(browserLinks.revokedAt)))
    .returning({ id: browserLinks.id });
  browserBridge()?.disconnect(id);
  return rows.length > 0;
}

export function parseBrowserId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

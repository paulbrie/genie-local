"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  ALargeSmall,
  Check,
  ChevronLeft,
  ClipboardPaste,
  Gauge,
  Mic,
  Minus,
  Orbit,
  Palette,
  Pencil,
  Pipette,
  TerminalSquare,
  Trash2,
  X,
} from "lucide-react";
import { useSubject } from "subjecto/react";

import "@xterm/xterm/css/xterm.css";

import { ChiefMark } from "@/components/chief-mark";
import { ClaudeGlyph, claudeGlyphState } from "@/components/claude-glyph";
import { SpeechLangSelect } from "@/components/dictation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StatusDot } from "@/components/ui/status-dot";
import { chiefFirst } from "@/lib/chief-of-staff";
import { BASE_PATH } from "@/lib/config";
import { startHangWatch } from "@/lib/hang-watch";
import {
  clampGeom,
  DEFAULT_SIZE,
  type Geom,
  parseGeom,
  sameGeom,
} from "@/lib/term-geometry";
import { useIsMobile } from "@/lib/use-is-mobile";
import { formatBytes } from "@/lib/format";
import { type Named, renamedSince } from "@/lib/terminal-renames";
import { useSpeechInput } from "@/lib/use-speech-input";
import {
  closeTerminal,
  dock,
  hydrateDock,
  liveTerminals,
  minimizeTerminal,
  openTerminal,
  reconcileTerminals,
  renameTerminal,
  setLiveTerminals,
  setTerminalStatus,
  type TermStatus,
  windowKey,
} from "@/store/terminals";
import {
  type ConnState,
  createTerminal,
  disposeTerminal,
  focusTerminal,
  hasTerminal,
  pasteToTerminal,
  reattachTerminal,
  refitTerminal,
  setTerminalFontSize,
  terminalRowHeight,
  writeToPty,
} from "@/lib/terminal-bridge";
import { Z_GLOBAL_OVERLAY, Z_TERMINAL_WINDOWS } from "@/lib/z-layers";
import { confirmDialog } from "@/lib/ask";

const API = `${BASE_PATH}/api/terminals`;
// Status dot / token meter refresh. Metadata only now — the live pane streams
// over the PTY WebSocket — so it can poll lazily instead of every second.
const STATUS_POLL_MS = 2500;

// A palette of deep, dark tones for the window bars — all dark enough that the
// white bar text stays legible on top. For anything else there's a colour
// picker (see BarPalette), whose text colour still adapts via `textOn`.
const PALETTE: { name: string; value: string }[] = [
  { name: "Charcoal", value: "#1e1e2e" },
  { name: "Graphite", value: "#2b2d31" },
  { name: "Slate", value: "#334155" },
  { name: "Navy", value: "#1e293b" },
  { name: "Midnight", value: "#172554" },
  { name: "Indigo", value: "#312e81" },
  { name: "Violet", value: "#3b0764" },
  { name: "Plum", value: "#4a044e" },
  { name: "Wine", value: "#4c0519" },
  { name: "Maroon", value: "#450a0a" },
  { name: "Rust", value: "#431407" },
  { name: "Umber", value: "#422006" },
  { name: "Forest", value: "#052e16" },
  { name: "Pine", value: "#022c22" },
  { name: "Teal", value: "#042f2e" },
  { name: "Ocean", value: "#083344" },
];

function styleKey(name: string) {
  return `admin-term-style:${name}`;
}
/** One colour applies to both the top and bottom bars of a window. */
function loadBarColor(name: string): string | null {
  try {
    const raw = localStorage.getItem(styleKey(name));
    if (!raw) return null;
    // Back-compat: earlier versions stored { top, bottom }.
    if (raw.startsWith("{")) {
      const s = JSON.parse(raw);
      return s.color ?? s.top ?? s.bottom ?? null;
    }
    return raw;
  } catch {
    return null;
  }
}
function saveBarColor(name: string, color: string | null) {
  try {
    if (color) localStorage.setItem(styleKey(name), color);
    else localStorage.removeItem(styleKey(name));
  } catch {
    /* ignore */
  }
}
// Three terminal font sizes, cycled by the header button. The Tailwind classes
// drive BOTH the pane and the hidden metrics probe, so the pixels→cols/rows math
// (and the tmux reshape) stays exact at any size.
const FONT_SIZES = [
  { cls: "text-xs", label: "Small" },
  { cls: "text-sm", label: "Medium" },
  { cls: "text-base", label: "Large" },
] as const;
type FontSizeCls = (typeof FONT_SIZES)[number]["cls"];
const DEFAULT_FONT: FontSizeCls = "text-xs";

function fontKey(name: string) {
  return `admin-term-font:${name}`;
}
function loadFontSize(name: string): FontSizeCls {
  try {
    const raw = localStorage.getItem(fontKey(name));
    if (raw && FONT_SIZES.some((f) => f.cls === raw)) return raw as FontSizeCls;
  } catch {
    /* ignore */
  }
  return DEFAULT_FONT;
}
function saveFontSize(name: string, cls: FontSizeCls) {
  try {
    localStorage.setItem(fontKey(name), cls);
  } catch {
    /* ignore */
  }
}
function moveFont(oldName: string, next: string) {
  try {
    const raw = localStorage.getItem(fontKey(oldName));
    if (raw) localStorage.setItem(fontKey(next), raw);
    localStorage.removeItem(fontKey(oldName));
  } catch {
    /* ignore */
  }
}
function fontLabel(cls: FontSizeCls): string {
  return FONT_SIZES.find((f) => f.cls === cls)?.label ?? "Small";
}
function nextFontSize(cls: FontSizeCls): FontSizeCls {
  const i = FONT_SIZES.findIndex((f) => f.cls === cls);
  return FONT_SIZES[(i + 1) % FONT_SIZES.length].cls;
}

// Each window's position and size, saved when a drag or a resize ends. A new
// terminal takes the size any window was last given (the shared default) and
// the usual cascade position.
function geomKey(name: string) {
  return `admin-term-geom:${name}`;
}
const GEOM_DEFAULT_KEY = "admin-term-geom-default";
const GEOM_SAVE_MS = 300;

function cascade(index: number) {
  return { x: 120 + index * 32, y: 90 + index * 32 };
}
function loadGeom(name: string, index: number): Geom {
  try {
    const own = parseGeom(localStorage.getItem(geomKey(name)));
    const size =
      own.size ?? parseGeom(localStorage.getItem(GEOM_DEFAULT_KEY)).size;
    return { ...(own.pos ?? cascade(index)), ...(size ?? DEFAULT_SIZE) };
  } catch {
    return { ...cascade(index), ...DEFAULT_SIZE };
  }
}
function saveGeom(name: string, g: Geom) {
  try {
    localStorage.setItem(geomKey(name), JSON.stringify(g));
    localStorage.setItem(GEOM_DEFAULT_KEY, JSON.stringify({ w: g.w, h: g.h }));
  } catch {
    /* ignore */
  }
}
function moveGeom(oldName: string, next: string) {
  try {
    const raw = localStorage.getItem(geomKey(oldName));
    if (raw) localStorage.setItem(geomKey(next), raw);
    localStorage.removeItem(geomKey(oldName));
  } catch {
    /* ignore */
  }
}

function viewport() {
  return { w: window.innerWidth, h: window.innerHeight };
}

/** The Claude token meter parsed server-side from a session's status line. */
type TokenMeter = { input: number; output: number; total: number };

/** Compact token count: 1_234 → "1.2k", 2_500_000 → "2.5M". */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** Readable text colour (black/white) for a given background hex. */
function textOn(bg: string): string {
  const c = bg.replace("#", "");
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.55 ? "#000000" : "#ffffff";
}

/* ---- network helpers shared by the dock and the management panel ---- */

/** Kill the tmux session and drop its window. Returns success. */
export async function killSession(name: string): Promise<boolean> {
  try {
    const res = await fetch(`${API}?name=${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error ?? "failed to kill");
    closeTerminal(name);
    toast.success(`Killed "${name}"`);
    return true;
  } catch (e) {
    toast.error((e as Error).message);
    return false;
  }
}

// The list the last poll got: the next one tells from it what was renamed meanwhile, here or anywhere (by the session's
// id, terminal-renames.ts), so those windows follow their terminal instead of closing as gone.
let seen: Named[] = [];
// Renames carried here: a poll's answer asked for before one was carried is from before it, and is asked for again.
let carried = 0;

/**
 * Carry what this browser keeps under a terminal's name to its new one: its window (open or minimized, so it
 * reconnects under the new name), place and size, bar colour and font size. The last poll's list is renamed too, so
 * the next poll doesn't carry it again (in a chain, "B" → "C" then "A" → "B", the second time would take A's for C's).
 */
export function carryRename(oldName: string, next: string) {
  const color = loadBarColor(oldName);
  if (color) {
    saveBarColor(next, color);
    saveBarColor(oldName, null);
  }
  moveGeom(oldName, next);
  moveFont(oldName, next);
  renameTerminal(oldName, next);
  seen = seen.map((t) => (t.name === oldName ? { ...t, name: next } : t));
  carried++;
}

/** Rename the tmux session, carrying window/dock state to the new name. */
async function renameSession(oldName: string, next: string): Promise<boolean> {
  const to = next.trim();
  if (!to || to === oldName) return false;
  try {
    const res = await fetch(`${API}/${encodeURIComponent(oldName)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: to }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error ?? "failed to rename");
    carryRename(oldName, to);
    toast.success(`Renamed to "${to}"`);
    return true;
  } catch (e) {
    toast.error((e as Error).message);
    return false;
  }
}

let polling = false;
let pollAgain = false;

/**
 * Ask for the live sessions now (the dock does every 5 s): renames carried over, windows whose session vanished
 * dropped (killed from another tab or the CLI), the live list and statuses set. A call while one runs runs once more
 * after it, so a change made here (Set as Chief of Staff) is never overwritten by an answer from before it.
 */
export async function refreshTerminals(): Promise<void> {
  if (polling) {
    pollAgain = true;
    return;
  }
  polling = true;
  try {
    do {
      pollAgain = false;
      await pollTerminals();
    } while (pollAgain);
  } finally {
    polling = false;
  }
}

async function pollTerminals() {
  try {
    const asked = carried;
    const res = await fetch(API, { cache: "no-store" });
    const json = await res.json();
    if (!res.ok) return;
    // (a rename carried here meanwhile: this answer may name the terminals as they were, and would undo it)
    if (asked !== carried) {
      pollAgain = true;
      return;
    }
    const list: {
      id?: string;
      name: string;
      status?: TermStatus;
      background?: string | null;
      tokens?: TokenMeter | null;
      memBytes?: number;
      chief?: boolean;
    }[] = json.terminals ?? [];
    for (const [from, to] of renamedSince(seen, list)) carryRename(from, to);
    seen = list.map((t) => ({ id: t.id, name: t.name }));
    reconcileTerminals(list.map((t) => t.name));
    for (const t of list) {
      if (t.status) setTerminalStatus(t.name, t.status);
    }
    setLiveTerminals(
      list.map((t) => ({
        id: t.id,
        name: t.name,
        status: t.status ?? "idle",
        tokens: t.tokens ?? null,
        background: t.background ?? null,
        memBytes: t.memBytes ?? 0,
        chief: !!t.chief,
      })),
    );
  } catch {
    /* transient */
  }
}

/* ------------------------------ the dock -------------------------------- */

/**
 * Renders every open terminal as a floating window plus a bottom bar of the
 * minimized ones. Mounted once in the root layout so windows persist across
 * route changes and page reloads. State lives in the `@/store/terminals`
 * subject; this component only paints it.
 */
export function TerminalDock() {
  const pathname = usePathname();
  const [{ open, minimized }] = useSubject(dock);
  const isMobile = useIsMobile();
  // Windows stack in their own band, above anything a page draws. A window already on top keeps its place (a click
  // in it raises it on every press), so the band grows only as windows change places: far under the menus' and
  // dialogs' layers (z-layers.ts), which a raised window never covers.
  const zTop = useRef(Z_TERMINAL_WINDOWS);
  const bringToFront = useCallback((cur?: number) => (cur !== undefined && cur === zTop.current ? cur : ++zTop.current), []);
  // Which floating window is frontmost/focused — it gets the glow so it's clear
  // which one keystrokes go to. Set on open and on any interaction.
  const [activeName, setActiveName] = useState<string | null>(null);
  const activate = useCallback((name: string) => setActiveName(name), []);

  // Restore persisted membership once, after mount; and note in the admin's log a tab that stops answering
  // (hang-watch.ts: once a tab, as this dock is).
  useEffect(() => {
    hydrateDock();
    startHangWatch();
  }, []);

  // Poll the live session list (refreshTerminals): renames followed, windows whose tmux session vanished dropped.
  useEffect(() => {
    void refreshTerminals();
    const id = setInterval(() => void refreshTerminals(), 5000);
    return () => clearInterval(id);
  }, []);

  // The login screen renders without app chrome.
  if (pathname === "/login") return null;

  // Mobile: floating draggable windows don't work on a phone. Show the frontmost
  // open terminal as a full-screen sheet; other open terminals are switchable
  // tabs. (The desktop dock/minimize bar is hidden below md.)
  if (isMobile) {
    const visible = open.filter((n) => !minimized.includes(n));
    const active = visible[visible.length - 1];
    if (!active) return null;
    return (
      <MobileTerminalSheet
        key={windowKey(active)}
        name={active}
        openNames={visible}
        onClose={() => closeTerminal(active)}
        onKill={async () => {
          if (await confirmDialog(`Kill terminal "${active}"? Running processes will stop.`, { confirmLabel: "Kill", destructive: true }))
            void killSession(active);
        }}
        onRename={(next) => renameSession(active, next)}
      />
    );
  }

  return (
    <>
      {open.map((name, i) => (
        <TerminalWindow
          key={windowKey(name)}
          name={name}
          index={i}
          minimized={minimized.includes(name)}
          active={activeName === name}
          onActivate={() => activate(name)}
          bringToFront={bringToFront}
          onMinimize={() => minimizeTerminal(name)}
          onClose={() => closeTerminal(name)}
          onKill={async () => {
            if (
              await confirmDialog(`Kill terminal "${name}"? Running processes will stop.`, { confirmLabel: "Kill", destructive: true })
            )
              void killSession(name);
          }}
          onRename={(next) => renameSession(name, next)}
        />
      ))}

    </>
  );
}

/* --------------------------- floating window ---------------------------- */

function TerminalWindow({
  name,
  index,
  minimized,
  active,
  onActivate,
  bringToFront,
  onMinimize,
  onClose,
  onKill,
  onRename,
}: {
  name: string;
  index: number;
  minimized: boolean;
  active: boolean;
  onActivate: () => void;
  /** its z-index once raised (`cur`, its own now: kept if it's already on top) */
  bringToFront: (cur?: number) => number;
  onMinimize: () => void;
  onClose: () => void;
  onKill: () => void;
  onRename: (next: string) => Promise<boolean>;
}) {
  // `wanted` is where the user last put the window; it is drawn fitted to the
  // viewport (`geom`), except while being dragged. Windows only mount on the
  // client (the dock starts empty), so localStorage can be read right away.
  const [wanted, setWanted] = useState<Geom>(() => loadGeom(name, index));
  const [vp, setVp] = useState(viewport);
  const [dragging, setDragging] = useState(false);
  const geom = dragging ? wanted : clampGeom(wanted, vp.w, vp.h);
  const rootRef = useRef<HTMLDivElement>(null);
  const pendingSave = useRef<{ g: Geom; timer: number } | null>(null);
  const [z, setZ] = useState(() => bringToFront());
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(name);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [color, setColor] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState<FontSizeCls>(DEFAULT_FONT);
  const [status, setStatus] = useState<TermStatus>("idle");
  // The Chief of Staff's window has a button to its page, where its agents (its staff) and their details are.
  const router = useRouter();
  const [liveList] = useSubject(liveTerminals);
  const isChief = liveList.some((t) => t.name === name && t.chief);
  // The cockpit pane beside it (`sp cockpit`, tools/sp), open or not; null until asked.
  const [cockpit, setCockpit] = useState<boolean | null>(null);
  const drag = useRef<{
    dx: number;
    dy: number;
    start: Geom;
    last: Geom | null;
  } | null>(null);
  const paletteRef = useRef<HTMLDivElement>(null);
  const paletteBtnRef = useRef<HTMLButtonElement>(null);

  // Load persisted per-terminal prefs (client-only; localStorage is unavailable
  // during SSR, so this must run after mount).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setColor(loadBarColor(name));
    setFontSize(loadFontSize(name));
  }, [name]);

  // Refit to the viewport when the browser window is resized (the clamp is
  // applied at render time, so a minimized window is refitted on restore too).
  useEffect(() => {
    const onResize = () => setVp(viewport());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // A pending save is written straight away if the window closes first.
  useEffect(
    () => () => {
      const p = pendingSave.current;
      if (!p) return;
      clearTimeout(p.timer);
      saveGeom(name, p.g);
    },
    [name],
  );

  const scheduleSave = useCallback(
    (g: Geom) => {
      if (pendingSave.current) clearTimeout(pendingSave.current.timer);
      const timer = window.setTimeout(() => {
        pendingSave.current = null;
        saveGeom(name, g);
      }, GEOM_SAVE_MS);
      pendingSave.current = { g, timer };
    },
    [name],
  );

  // The native resize handle (CSS `resize`) has no events of its own, so watch
  // the window's size: one that differs from what was drawn, in the same
  // viewport (not the CSS caps reacting to a browser resize), is the user's.
  const drawn = useRef({ geom, vp });
  useEffect(() => {
    drawn.current = { geom, vp };
  });
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const { geom: d, vp: dvp } = drawn.current;
      const v = viewport();
      if (!w || !h || drag.current || (w === d.w && h === d.h)) return;
      if (v.w !== dvp.w || v.h !== dvp.h) return;
      const g = clampGeom({ ...d, w, h }, v.w, v.h);
      setWanted(g);
      scheduleSave(g);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [scheduleSave]);

  // A freshly opened (or restored) window is the one you want to type into, so
  // claim focus/glow on mount. Interactions below keep it in sync thereafter.
  useEffect(() => {
    onActivate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Raise this window and mark it the active (glowing) one — on click anywhere
  // or on a header drag.
  const raise = useCallback(() => {
    setZ(bringToFront(z));
    onActivate();
  }, [bringToFront, onActivate, z]);

  // Dismiss the colour palette on a click anywhere outside it (or Escape). The
  // toggle button is excluded so its own onClick keeps handling open/close.
  useEffect(() => {
    if (!paletteOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (paletteRef.current?.contains(t)) return;
      if (paletteBtnRef.current?.contains(t)) return;
      setPaletteOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPaletteOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [paletteOpen]);

  // Whether it has a cockpit open, once (q in the cockpit closes it too: the button reads open until clicked).
  useEffect(() => {
    let live = true;
    fetch(`${API}/${encodeURIComponent(name)}/cockpit`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { open?: boolean } | null) => {
        if (live && j) setCockpit(!!j.open);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [name]);

  async function toggleCockpit() {
    const res = await fetch(`${API}/${encodeURIComponent(name)}/cockpit`, { method: "POST" }).catch(() => null);
    const j = (await res?.json().catch(() => null)) as { open?: boolean; error?: string } | null;
    if (!res?.ok || !j) {
      toast.error(j?.error ?? "Couldn't open the cockpit");
      return;
    }
    setCockpit(!!j.open);
  }

  function pickColor(next: string | null) {
    setColor(next);
    saveBarColor(name, next);
  }

  function cycleFontSize() {
    const next = nextFontSize(fontSize);
    setFontSize(next);
    saveFontSize(name, next);
  }

  function onHeaderPointerDown(e: React.PointerEvent) {
    // Ignore drags that start on a control (buttons, the rename input).
    if ((e.target as HTMLElement).closest("button, input")) return;
    raise();
    drag.current = {
      dx: e.clientX - geom.x,
      dy: e.clientY - geom.y,
      start: geom,
      last: null,
    };
    setWanted(geom);
    setDragging(true);
    const move = (ev: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      d.last = {
        ...d.start,
        x: Math.max(0, ev.clientX - d.dx),
        y: Math.max(0, ev.clientY - d.dy),
      };
      setWanted(d.last);
    };
    const up = () => {
      const d = drag.current;
      drag.current = null;
      setDragging(false);
      // Dropped partly off-screen: settle back inside, and keep that.
      if (d?.last) {
        const v = viewport();
        const g = clampGeom(d.last, v.w, v.h);
        setWanted(g);
        if (!sameGeom(g, d.start)) scheduleSave(g);
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  async function submitRename(e: React.FormEvent) {
    e.preventDefault();
    const ok = await onRename(draft);
    if (ok) setRenaming(false);
  }

  // One colour drives both bars; text/icons switch to black or white for
  // contrast, and the button hover tint adapts to the bar's lightness.
  const barStyle = color
    ? { backgroundColor: color, color: textOn(color) }
    : undefined;
  const onDark = color ? textOn(color) === "#ffffff" : false;
  const iconBtn = `rounded p-1 opacity-70 hover:opacity-100 ${
    color ? (onDark ? "hover:bg-white/20" : "hover:bg-black/10") : "hover:bg-muted"
  }`;

  return (
    <div
      role="dialog"
      aria-label={`Terminal ${name}`}
      ref={rootRef}
      onPointerDown={raise}
      style={{
        left: geom.x,
        top: geom.y,
        width: geom.w,
        height: geom.h,
        zIndex: z,
      }}
      // Kept mounted while minimized (hidden) so its position, size and live
      // output survive a minimize → restore round-trip. The active window gets a
      // purple drop shadow + subtle border so it's obvious which one has focus.
      className={`fixed flex h-[26rem] max-h-[90vh] min-h-[12rem] w-[44rem] max-w-[92vw] min-w-[20rem] resize flex-col overflow-hidden rounded-lg border bg-background transition-shadow ${
        active
          ? "ring-1 ring-purple-500/30 shadow-[0_0_30px_-2px] shadow-purple-500/50"
          : "ring-1 ring-foreground/10 shadow-2xl"
      } ${minimized ? "hidden" : ""}`}
    >
      <div
        onPointerDown={onHeaderPointerDown}
        style={barStyle}
        className={`flex cursor-move items-center gap-1.5 border-b px-2.5 py-1.5 select-none ${
          color ? "" : "bg-muted/60"
        }`}
      >
        <TerminalSquare className="size-4 shrink-0 opacity-70" />
        <TermStatusDot status={status} />
        {renaming ? (
          <form onSubmit={submitRename} className="flex flex-1 items-center gap-1">
            <Input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setRenaming(false)}
              className="h-6 bg-background py-0 text-sm text-foreground"
              aria-label="Rename terminal"
            />
            <button type="submit" aria-label="Save name" className={iconBtn}>
              <Check className="size-4" />
            </button>
          </form>
        ) : (
          <span
            className="min-w-0 flex-1 truncate text-sm font-medium"
            onDoubleClick={() => {
              setDraft(name);
              setRenaming(true);
            }}
            title="Double-click to rename"
          >
            {name}
          </span>
        )}
        <button
          type="button"
          onClick={() => {
            setDraft(name);
            setRenaming((v) => !v);
          }}
          aria-label="Rename"
          title="Rename terminal"
          className={iconBtn}
        >
          <Pencil className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={toggleCockpit}
          aria-label="Cockpit"
          aria-pressed={!!cockpit}
          title={cockpit ? "Close the cockpit" : "Cockpit: its ticket, model, tokens and what it runs, at its right"}
          className={`${iconBtn}${cockpit ? " bg-black/10 opacity-100 dark:bg-white/15" : ""}`}
        >
          <Gauge className="size-3.5" />
        </button>
        {isChief && (
          <button
            type="button"
            onClick={() => router.push("/chief")}
            aria-label="Its agents"
            title="Its agents: the Chief of Staff page, with its staff and their work"
            className={iconBtn}
          >
            <Orbit className="size-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={cycleFontSize}
          aria-label="Font size"
          title={`Font size: ${fontLabel(fontSize)} — click to cycle`}
          className={iconBtn}
        >
          <ALargeSmall className="size-4" />
        </button>
        <button
          ref={paletteBtnRef}
          type="button"
          onClick={() => setPaletteOpen((v) => !v)}
          aria-label="Window colour"
          title="Window colour"
          className={iconBtn}
        >
          <Palette className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={onKill}
          aria-label={`Kill ${name}`}
          title="Kill session"
          className={iconBtn}
        >
          <Trash2 className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={onMinimize}
          aria-label="Minimize window"
          title="Minimize to the bottom bar"
          className={iconBtn}
        >
          <Minus className="size-4" />
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close window"
          title="Close window (session keeps running)"
          className={iconBtn}
        >
          <X className="size-4" />
        </button>
      </div>

      {paletteOpen && (
        <div
          ref={paletteRef}
          className="absolute top-10 right-2 z-10 w-60 rounded-md border bg-popover p-2 text-popover-foreground shadow-md ring-1 ring-foreground/10"
        >
          <BarPalette label="Window colour" value={color} onPick={pickColor} />
        </div>
      )}

      <TerminalView
        name={name}
        footerBg={color}
        fontSize={fontSize}
        minimized={minimized}
        active={active}
        onStatus={(s) => {
          setStatus(s);
          setTerminalStatus(name, s);
        }}
      />
    </div>
  );
}

/* --------------------------- mobile full-screen ------------------------- */

/**
 * Tracks the visual viewport height so the sheet shrinks when the soft keyboard
 * opens — keeping the prompt visible above it instead of hidden behind it.
 */
function useViewportHeight(): number {
  const [h, setH] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    const update = () => setH(vv ? vv.height : window.innerHeight);
    update();
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  return h;
}

/**
 * Full-screen terminal for mobile. Replaces the floating window (which can't fit
 * or be dragged on a phone): a top bar with back/rename/font/kill, a tab strip
 * to switch between open terminals, and the shared {@link TerminalView} in
 * `mobile` mode (hidden-textarea keyboard + on-screen control keys).
 */
function MobileTerminalSheet({
  name,
  openNames,
  onClose,
  onKill,
  onRename,
}: {
  name: string;
  openNames: string[];
  onClose: () => void;
  onKill: () => void;
  onRename: (next: string) => Promise<boolean>;
}) {
  const [status, setStatus] = useState<TermStatus>("idle");
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(name);
  // The switcher's tabs: the Chief of Staff first (lib/chief-of-staff.ts), the rest in the order they were opened.
  const [live] = useSubject(liveTerminals);
  const router = useRouter();
  const chiefName = live.find((t) => t.chief)?.name;
  const tabs = chiefFirst(openNames, (n) => n === chiefName);
  // Default one size up on mobile for legibility; honour an explicit saved pref.
  const [fontSize, setFontSize] = useState<FontSizeCls>("text-sm");
  const vh = useViewportHeight();

  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(fontKey(name));
    } catch {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFontSize(
      saved && FONT_SIZES.some((f) => f.cls === saved)
        ? (saved as FontSizeCls)
        : "text-sm",
    );
  }, [name]);

  function cycleFontSize() {
    const next = nextFontSize(fontSize);
    setFontSize(next);
    saveFontSize(name, next);
  }

  async function submitRename(e: React.FormEvent) {
    e.preventDefault();
    const ok = await onRename(draft);
    if (ok) setRenaming(false);
  }

  const iconBtn =
    "shrink-0 rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

  return (
    <div
      role="dialog"
      aria-label={`Terminal ${name}`}
      className="fixed inset-x-0 top-0 flex flex-col overflow-hidden bg-background md:hidden"
      style={{ zIndex: Z_GLOBAL_OVERLAY, height: vh ? `${vh}px` : "100dvh" }}
    >
      <div className="flex h-11 shrink-0 items-center gap-1 border-b px-2">
        <button onClick={onClose} aria-label="Back to terminals" className={iconBtn}>
          <ChevronLeft className="size-5" />
        </button>
        <TermStatusDot status={status} />
        {renaming ? (
          <form onSubmit={submitRename} className="flex flex-1 items-center gap-1">
            <Input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setRenaming(false)}
              className="h-7 py-0 text-sm"
              aria-label="Rename terminal"
            />
            <button type="submit" aria-label="Save name" className={iconBtn}>
              <Check className="size-4" />
            </button>
          </form>
        ) : (
          <span
            className="min-w-0 flex-1 truncate text-sm font-medium"
            onDoubleClick={() => {
              setDraft(name);
              setRenaming(true);
            }}
          >
            {name}
          </span>
        )}
        {name === chiefName && (
          <button
            onClick={() => {
              onClose();
              router.push("/chief");
            }}
            aria-label="Its agents"
            title="Its agents: the Chief of Staff page"
            className={iconBtn}
          >
            <Orbit className="size-5" />
          </button>
        )}
        <button
          onClick={cycleFontSize}
          aria-label="Font size"
          title={`Font size: ${fontLabel(fontSize)}`}
          className={iconBtn}
        >
          <ALargeSmall className="size-5" />
        </button>
        <button
          onClick={() => {
            setDraft(name);
            setRenaming((v) => !v);
          }}
          aria-label="Rename"
          className={iconBtn}
        >
          <Pencil className="size-4" />
        </button>
        <button onClick={onKill} aria-label="Kill session" className={iconBtn}>
          <Trash2 className="size-4" />
        </button>
      </div>

      {openNames.length > 1 && (
        <div className="flex shrink-0 gap-1 overflow-x-auto border-b px-2 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {tabs.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => openTerminal(n)}
              className={`flex shrink-0 items-center gap-1 rounded-full px-3 py-1 text-xs ${
                n === name
                  ? "bg-accent font-medium text-accent-foreground"
                  : "bg-muted/60 text-muted-foreground"
              }`}
            >
              {n === chiefName && <ChiefMark />}
              {n}
            </button>
          ))}
        </div>
      )}

      <TerminalView
        mobile
        name={name}
        fontSize={fontSize}
        onStatus={(s) => {
          setStatus(s);
          setTerminalStatus(name, s);
        }}
      />
    </div>
  );
}

function BarPalette({
  label,
  value,
  onPick,
}: {
  label: string;
  value: string | null;
  onPick: (v: string | null) => void;
}) {
  // A colour that isn't one of the presets came from the picker.
  const isCustom = value !== null && !PALETTE.some((c) => c.value === value);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">
          {label}
        </span>
        <button
          type="button"
          onClick={() => onPick(null)}
          className={`rounded px-1.5 py-0.5 text-xs ${
            value === null
              ? "bg-muted font-medium text-foreground"
              : "text-muted-foreground hover:text-foreground hover:underline"
          }`}
        >
          Default
        </button>
      </div>
      <div className="grid grid-cols-8 gap-1">
        {PALETTE.map((c) => (
          <button
            key={c.value}
            type="button"
            title={c.name}
            aria-label={`${label}: ${c.name}`}
            onClick={() => onPick(c.value)}
            style={{ backgroundColor: c.value, color: textOn(c.value) }}
            className={`flex size-6 items-center justify-center rounded ring-1 ring-black/20 ${
              value === c.value
                ? "outline outline-2 outline-offset-1 outline-ring"
                : ""
            }`}
          >
            {value === c.value && <Check className="size-3.5" />}
          </button>
        ))}
      </div>
      {/* Escape hatch: pick any colour. Its bar text still adapts via textOn,
          so even a light custom colour stays readable. */}
      <label
        className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground"
        title="Choose a custom colour"
      >
        <span
          className={`relative flex size-6 items-center justify-center overflow-hidden rounded ring-1 ring-black/20 ${
            isCustom ? "outline outline-2 outline-offset-1 outline-ring" : ""
          }`}
          style={
            isCustom
              ? { backgroundColor: value, color: textOn(value) }
              : undefined
          }
        >
          <input
            type="color"
            aria-label={`${label}: custom colour`}
            value={value ?? "#1e1e2e"}
            onChange={(e) => onPick(e.target.value)}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
          {isCustom ? (
            <Check className="size-3.5" />
          ) : (
            <Pipette className="size-3.5" />
          )}
        </span>
        Custom…
      </label>
    </div>
  );
}

/* -------------------------------- status -------------------------------- */

/** Human-readable description of a terminal status. */
export function statusLabel(status: TermStatus): string {
  switch (status) {
    case "claude-working":
      return "Claude is working";
    case "claude-input":
      return "Claude needs your input";
    case "claude-idle":
      return "Claude is idle";
    case "claude-background":
      return "Claude is idle · work running in the background";
    case "busy":
      return "Running a command";
    default:
      return "Idle — at a shell prompt";
  }
}

// Non-Claude states use the shared coloured dot; class names are literals so
// Tailwind picks them up. Claude sessions get the distinctive spark glyph below
// instead, so an active Claude terminal never looks like a dim idle dot.
const DOT: Record<"idle" | "busy", { dot: string; ping: string | null }> = {
  idle: { dot: "bg-muted-foreground/40", ping: null },
  busy: { dot: "bg-emerald-500", ping: "bg-emerald-400" },
};

/**
 * Status indicator. Grey dot = idle at a prompt, green (pulsing) dot = running a
 * command, and the orange Claude glyph = a Claude session — twinkling through
 * the CLI's spinner glyphs while it works, a steady dimmed spark while idle, and
 * a "?" when it's blocked asking you for input.
 */
export function TermStatusDot({ status }: { status: TermStatus }) {
  const claude = claudeGlyphState(status);
  if (claude) {
    return (
      <span
        role="img"
        aria-label={statusLabel(status)}
        title={statusLabel(status)}
        className="inline-flex size-3.5 items-center justify-center"
      >
        <ClaudeGlyph state={claude} size="md" />
      </span>
    );
  }
  const { dot, ping } = status === "busy" ? DOT.busy : DOT.idle;
  return (
    <StatusDot color={dot} pulse={ping !== null} label={statusLabel(status)} />
  );
}

/* ------------------------------ terminal I/O ---------------------------- */

// tmux font-size class → xterm px.
const FONT_PX: Record<FontSizeCls, number> = {
  "text-xs": 12,
  "text-sm": 14,
  "text-base": 16,
};

// Named control keys (used by the footer buttons + mobile bar) → the raw byte
// sequence written into the PTY. Replaces the old tmux `send-keys` names now
// that input goes straight to a real terminal over the WebSocket.
/** Lines tmux scrolls per wheel tick in copy-mode (its default WheelUpPane/WheelDownPane bindings: scroll-up -N 5). */
const WHEEL_LINES = 5;

const KEY_SEQ: Record<string, string> = {
  Enter: "\r",
  Backspace: "\x7f",
  Tab: "\t",
  BTab: "\x1b[Z",
  Escape: "\x1b",
  Up: "\x1b[A",
  Down: "\x1b[B",
  Right: "\x1b[C",
  Left: "\x1b[D",
  Home: "\x1b[H",
  End: "\x1b[F",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
  "C-c": "\x03",
  "C-d": "\x04",
  "C-l": "\x0c",
  "C-z": "\x1a",
  "C-a": "\x01",
  "C-e": "\x05",
  "C-u": "\x15",
  "C-k": "\x0b",
  "C-r": "\x12",
};

function TerminalView({
  name,
  footerBg,
  fontSize,
  minimized,
  active,
  mobile,
  onStatus,
}: {
  name: string;
  footerBg?: string | null;
  fontSize: FontSizeCls;
  minimized?: boolean;
  active?: boolean;
  mobile?: boolean;
  onStatus?: (status: TermStatus) => void;
}) {
  const [size, setSize] = useState("");
  const [status, setStatus] = useState<TermStatus>("idle");
  // Cumulative token total for this Claude session (summed across turns on the
  // server). Kept until the session stops being a Claude session, so the total
  // stays visible after a turn finishes (the CLI only prints its meter while
  // working).
  const [tokens, setTokens] = useState<TokenMeter | null>(null);
  // (from the dock's poll of every session: the per-window poll doesn't measure memory)
  const [live] = useSubject(liveTerminals);
  const memBytes = live.find((t) => t.name === name)?.memBytes ?? 0;
  const [conn, setConn] = useState<ConnState>("connecting");
  // (once open, a later try is a reconnection, whatever the bridge says of it)
  const [wasOpen, setWasOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const base = `${API}/${encodeURIComponent(name)}`;

  // Keep the latest onStatus without re-creating the poll on every render.
  const onStatusRef = useRef(onStatus);
  useEffect(() => {
    onStatusRef.current = onStatus;
  }, [onStatus]);

  // xterm lifecycle: create on mount, dispose on unmount (window close).
  // Minimizing only hides the window (this component stays mounted), so the live
  // session, scrollback, and WebSocket all persist across minimize/restore.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (hasTerminal(name)) reattachTerminal(name, el);
    else
      createTerminal(el, name, FONT_PX[fontSize], (c) => {
        setConn(c);
        if (c === "open") setWasOpen(true);
      });
    return () => {
      disposeTerminal(name);
    };
    // `name` identifies the window; font size is handled by its own effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  // Font-size change → resize xterm + refit (which re-sizes the attached PTY).
  useEffect(() => {
    if (hasTerminal(name)) setTerminalFontSize(name, FONT_PX[fontSize]);
  }, [name, fontSize]);

  // Refit + focus when the window is shown or becomes the active one.
  useEffect(() => {
    if (minimized) return;
    const id = setTimeout(() => {
      refitTerminal(name);
      if (!mobile && active) focusTerminal(name);
    }, 30);
    return () => clearTimeout(id);
  }, [name, minimized, active, mobile]);

  // Status dot / token meter: metadata only now, polled lazily from the tmux
  // capture endpoint (the live pane streams over the PTY WS). Paused while
  // minimized. Its `content` is ignored — we only read status/size/tokens.
  useEffect(() => {
    if (minimized) return;
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch(base, { cache: "no-store" });
        const json = await res.json();
        if (!alive || !res.ok) return;
        const s: TermStatus = json.status ?? "idle";
        setStatus(s);
        setSize(json.size ?? "");
        if (claudeGlyphState(s)) {
          if (json.tokens) setTokens(json.tokens);
        } else {
          setTokens(null);
        }
        onStatusRef.current?.(s);
      } catch {
        /* transient */
      }
    };
    void tick();
    const id = setInterval(tick, STATUS_POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [base, name, minimized]);

  // tmux's status line, hidden on a phone: the status is a session option, so it
  // is on for every client (the desktop keeps it), but each client draws it on
  // its own last row. On a phone the pane's box is made one row taller than the
  // space it has (a negative bottom margin, the box above clipping), the FitAddon
  // counts that row in, tmux draws its status there, and the row is off the
  // screen; the rows the person sees are the window's own. The pane sits at the
  // bottom of its box (justify-end), so the height left over from the fit is a
  // gap above the first row rather than a sliver of the status row showing. The
  // row's height is read from the pane as drawn, once fitted, since the fit's
  // cell is rounded.
  const [hiddenRow, setHiddenRow] = useState(0);
  useEffect(() => {
    if (!mobile) return;
    const measure = () => {
      const h = terminalRowHeight(name);
      if (h > 0) setHiddenRow((v) => (Math.abs(v - h) < 0.01 ? v : h));
    };
    const ids = [120, 600, 2000].map((ms) => setTimeout(measure, ms));
    return () => ids.forEach(clearTimeout);
  }, [mobile, name, fontSize]);

  // Named control keys and literal text both go straight to the PTY. xterm sizes
  // itself via the FitAddon (see terminal-bridge), so there's no tmux reshape or
  // pixel↔cols math here anymore.
  const sendKey = useCallback(
    (key: string) => {
      const seq = KEY_SEQ[key];
      if (seq !== undefined) writeToPty(name, seq);
      focusTerminal(name);
    },
    [name],
  );

  const sendText = useCallback(
    (text: string) => {
      writeToPty(name, text);
      focusTerminal(name);
    },
    [name],
  );

  // Scroll-stick, focus-on-show/active, and ordered keystroke delivery are all
  // xterm's job now (the FitAddon + the terminal's own scrollback + the ordered
  // WebSocket stream), so the old ResizeObserver metrics, scroll bookkeeping, and
  // POST queue/pump are gone.

  // Paste: xterm handles a plain Cmd/Ctrl+V into the focused pane natively (it
  // fires onData with the text). This handler backs the explicit Paste button
  // (needed on mobile / when the shortcut is awkward) and, crucially, IMAGE
  // paste: a screenshot can't stream into a shell, so it's uploaded and its saved
  // absolute path is typed into the pane instead — a `claude` session there can
  // read it. Both entry points are user gestures, so the async Clipboard read is
  // permitted; surface why nothing happened.
  const pasteFromClipboard = useCallback(async () => {
    const pasteImage = async (blob: Blob, mime: string) => {
      const res = await fetch(`${base}/image`, {
        method: "POST",
        headers: { "Content-Type": mime },
        body: blob,
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.path) {
        writeToPty(name, `${json.path} `); // trailing space separates it
        toast.success("Screenshot pasted");
      } else {
        toast.error(json?.error ?? "Couldn't paste image");
      }
    };
    const pasteText = async () => {
      const text = await navigator.clipboard?.readText();
      if (text) pasteToTerminal(name, text);
      else toast.info("Clipboard is empty");
    };
    try {
      // Prefer read() so image items are visible; readText() is the fallback.
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith("image/"));
          if (imgType) {
            await pasteImage(await item.getType(imgType), imgType);
            return;
          }
        }
        const textItem = items.find((i) => i.types.includes("text/plain"));
        if (textItem) {
          const text = await (await textItem.getType("text/plain")).text();
          if (text) pasteToTerminal(name, text);
          else toast.info("Clipboard is empty");
          return;
        }
        toast.info("Clipboard is empty");
        return;
      }
      await pasteText();
    } catch {
      // read()/readText() can throw on permission/focus; try plain text once more.
      try {
        await pasteText();
      } catch {
        toast.error("Clipboard is blocked — allow clipboard access to paste");
      }
    }
  }, [base, name]);

  // Route Ctrl/Cmd+V through our unified paste. Capture phase pre-empts xterm's
  // own textarea handler; preventDefault stops both the browser's native
  // text-only paste AND the bare ^V keystroke that would otherwise reach the
  // pane — a `claude` session reads ^V as "paste image", looks at the SERVER
  // clipboard (empty), and answers "no image found in clipboard". Now a
  // screenshot is uploaded and its saved path typed instead, and text pastes
  // bracketed. (Trade-off: Ctrl+V no longer does shell verbatim-insert here.)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "v" || e.key === "V")) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void pasteFromClipboard();
      }
    };
    el.addEventListener("keydown", onKeyDown, true);
    return () => el.removeEventListener("keydown", onKeyDown, true);
  }, [pasteFromClipboard]);

  // A finger on the pane scrolls the history. The pane attaches to tmux with its
  // mouse on, so the history is tmux's: on a desktop the wheel scrolls it (xterm
  // sends the wheel to tmux, which opens copy-mode and leaves it again when
  // scrolled past the end), while xterm's own buffer holds nothing to scroll, and
  // a touch, which xterm turns into a scroll of that buffer, moved nothing on a
  // phone. Here a touch on the pane becomes wheel events on it, a tick per
  // WHEEL_LINES rows the finger moves (tmux's binding scrolls that many lines a
  // tick, so the text follows the finger, in those steps), with some glide after
  // a flick, and xterm does the rest as for the wheel. Capture phase, propagation
  // stopped: xterm's own touch handling never sees the move. A tap still focuses
  // the pane (the click below).
  useEffect(() => {
    if (!mobile) return;
    const el = containerRef.current;
    if (!el) return;
    const step = FONT_PX[fontSize] * 1.2 * WHEEL_LINES;
    let lastY = 0;
    let lastT = 0;
    let carry = 0;
    let velocity = 0;
    let raf = 0;
    const wheel = (ticks: number) => {
      const screen = el.querySelector(".xterm-screen") ?? el;
      screen.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -ticks, deltaMode: WheelEvent.DOM_DELTA_LINE, bubbles: true, cancelable: true }),
      );
    };
    const scrollBy = (dy: number) => {
      carry += dy;
      const ticks = Math.trunc(carry / step);
      if (!ticks) return;
      carry -= ticks * step;
      wheel(ticks);
    };
    const glide = () => {
      velocity *= 0.95;
      if (Math.abs(velocity) < 0.02) return;
      scrollBy(velocity * 16);
      raf = requestAnimationFrame(glide);
    };
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      cancelAnimationFrame(raf);
      lastY = e.touches[0].clientY;
      lastT = e.timeStamp;
      carry = 0;
      velocity = 0;
    };
    const move = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const y = e.touches[0].clientY;
      const dy = y - lastY;
      velocity = dy / Math.max(1, e.timeStamp - lastT);
      lastY = y;
      lastT = e.timeStamp;
      e.preventDefault();
      e.stopPropagation();
      scrollBy(dy);
    };
    const end = () => {
      if (Math.abs(velocity) > 0.3) raf = requestAnimationFrame(glide);
    };
    el.addEventListener("touchstart", start, { capture: true, passive: true });
    el.addEventListener("touchmove", move, { capture: true, passive: false });
    el.addEventListener("touchend", end, true);
    el.addEventListener("touchcancel", end, true);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("touchstart", start, true);
      el.removeEventListener("touchmove", move, true);
      el.removeEventListener("touchend", end, true);
      el.removeEventListener("touchcancel", end, true);
    };
  }, [mobile, name, fontSize]);

  // xterm owns key input (hardware + soft keyboards, IME, paste) and streams it
  // over the WebSocket, so the old onKeyDown / hidden-textarea handlers are gone.
  // The mobile control bar + footer buttons drive sendKey/sendText directly.

  // Voice input: dictate straight into the terminal. Each finalized phrase is
  // sent as literal text (no auto-Enter — the user reviews and runs it). Gated on
  // `supported` so the mic UI only shows in browsers that have the Web Speech API.
  const speech = useSpeechInput({
    onText: (text) => writeToPty(name, text),
    onError: (msg) => toast.error(msg),
  });

  return (
    <div className={`relative flex min-h-0 flex-1 flex-col ${mobile ? "overflow-hidden" : ""}`}>
      {/* On mobile the control bar sits ABOVE the pane, so the soft keyboard ends
          up directly under the terminal output. Covers what a soft keyboard lacks
          (Esc, Tab/Shift-Tab, arrows) plus a standalone Enter. */}
      {mobile && (
        <div className="shrink-0 border-b bg-background">
          <div className="flex items-center gap-1 overflow-x-auto px-2 py-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <BarKey label="Esc" onTap={() => sendKey("Escape")} />
            <BarKey label="Tab" onTap={() => sendKey("Tab")} />
            <BarKey label="⇧Tab" onTap={() => sendKey("BTab")} />
            <BarKey label="⏎" onTap={() => sendKey("Enter")} />
            <BarKey label="Paste" onTap={() => void pasteFromClipboard()} />
            {speech.supported && (
              <>
                <BarKey
                  label={speech.listening ? "🎤 Stop" : "🎤 Talk"}
                  active={speech.listening}
                  onTap={() => {
                    speech.toggle();
                    focusTerminal(name);
                  }}
                />
                <SpeechLangSelect
                  speech={speech}
                  className="shrink-0 rounded-md border bg-background px-2 py-1.5 font-mono text-xs text-foreground"
                />
              </>
            )}
            <BarKey label="^C" onTap={() => sendKey("C-c")} />
            <BarKey label="^D" onTap={() => sendKey("C-d")} />
            <BarKey label="←" onTap={() => sendKey("Left")} />
            <BarKey label="↓" onTap={() => sendKey("Down")} />
            <BarKey label="↑" onTap={() => sendKey("Up")} />
            <BarKey label="→" onTap={() => sendKey("Right")} />
            <BarKey label="Clear" onTap={() => sendKey("C-l")} />
            <BarKey label="|" onTap={() => sendText("|")} />
            <BarKey label="~" onTap={() => sendText("~")} />
            <BarKey label="/" onTap={() => sendText("/")} />
          </div>
        </div>
      )}
      {/* Live xterm pane. On mobile, tapping it focuses xterm's own hidden
          textarea, which raises the soft keyboard; a finger moving on it scrolls
          the history (the touch effect above, so the browser gets no pan). */}
      <div
        ref={containerRef}
        onClick={mobile ? () => focusTerminal(name) : undefined}
        className={`min-h-0 flex-1 overflow-hidden bg-zinc-950 p-2 ${mobile ? "flex touch-none flex-col justify-end pb-0" : ""}`}
        style={mobile && hiddenRow ? { marginBottom: -hiddenRow } : undefined}
      />
      {conn !== "open" && (
        // (the pill low in the window, as before; the longer notice in its middle, over the pane, not the footer)
        <div
          className={`pointer-events-none absolute flex justify-center px-4 ${conn === "slow" ? "inset-0 items-center" : "inset-x-0 bottom-4"}`}
          role="status"
          aria-live="polite"
        >
          {conn === "slow" ? (
            // The browser opens one WebSocket at a time to an address while one is pending, and the owner's servers
            // share one: another tab's socket nobody answers holds this one (terminal-bridge.ts, ConnState).
            <div className="w-full max-w-sm rounded-lg bg-background/90 px-3 py-2 text-xs text-muted-foreground shadow ring-1 ring-foreground/10 backdrop-blur">
              <p className="font-medium text-foreground">{wasOpen ? "Still reconnecting…" : "Still connecting…"}</p>
              <p className="mt-1 leading-relaxed">
                Another tab may be holding the connection: a project&apos;s page in development, on this server or
                another of yours (they share one address). Closing or reloading those tabs lets this one through; it
                connects by itself.
              </p>
            </div>
          ) : (
            <span className="rounded-full bg-background/85 px-3 py-1 text-xs text-muted-foreground shadow ring-1 ring-foreground/10 backdrop-blur">
              {wasOpen ? "Reconnecting…" : "Connecting…"}
            </span>
          )}
        </div>
      )}
      {!mobile && (
        <div
          style={
            footerBg
              ? { backgroundColor: footerBg, color: textOn(footerBg) }
              : undefined
          }
          className="flex flex-wrap items-center gap-2 border-t px-2 py-1.5"
        >
          <span
            className={`flex items-center gap-1.5 text-xs ${
              footerBg ? "opacity-80" : "text-muted-foreground"
            }`}
          >
            <TermStatusDot status={status} />
            {statusLabel(status)}
            {size && ` · ${size}`}
            {tokens && (
              <span
                title={`This session · Input ↑ ${tokens.input.toLocaleString()} · Output ↓ ${tokens.output.toLocaleString()} · Total ${tokens.total.toLocaleString()} tokens`}
                className="font-mono"
              >
                · {fmtTokens(tokens.total)} tokens
              </span>
            )}
            {memBytes > 0 && (
              <span title="Memory used by this terminal and everything it started (PSS)" className="font-mono" data-testid="terminal-mem">
                · {formatBytes(memBytes)}
              </span>
            )}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {speech.supported && (
              <>
                {speech.listening && speech.interim && (
                  <span
                    className="max-w-[14rem] truncate text-xs italic opacity-70"
                    title={speech.interim}
                  >
                    “{speech.interim}”
                  </span>
                )}
                <SpeechLangSelect
                  speech={speech}
                  style={
                    footerBg
                      ? { backgroundColor: footerBg, color: textOn(footerBg) }
                      : undefined
                  }
                  className={`h-6 rounded-md border px-1 text-xs ${
                    footerBg ? "" : "bg-background text-foreground"
                  }`}
                />
                <Button
                  size="sm"
                  variant={speech.listening ? "default" : "outline"}
                  className={`h-6 gap-1 px-2 text-xs ${
                    speech.listening
                      ? "bg-red-600 text-white hover:bg-red-600/90"
                      : ""
                  }`}
                  title={
                    speech.listening
                      ? `Listening in ${speech.lang} — click to stop`
                      : `Talk to the terminal (voice input, ${speech.lang})`
                  }
                  onClick={() => {
                    speech.toggle();
                    focusTerminal(name);
                  }}
                >
                  <Mic
                    className={`size-3 ${speech.listening ? "animate-pulse" : ""}`}
                  />
                  {speech.listening ? `Listening · ${speech.lang}` : "Voice"}
                </Button>
              </>
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-6 gap-1 px-2 text-xs"
              title="Paste clipboard into the terminal (⌘/Ctrl+V)"
              onClick={() => {
                void pasteFromClipboard();
                focusTerminal(name);
              }}
            >
              <ClipboardPaste className="size-3" />
              Paste
            </Button>
            {(
              [
                ["Ctrl-C", "C-c"],
                ["Ctrl-D", "C-d"],
                ["Tab", "Tab"],
                ["Esc", "Escape"],
                ["↑", "Up"],
                ["↓", "Down"],
                ["Clear", "C-l"],
                ["Enter", "Enter"],
              ] as const
            ).map(([label, key]) => (
              <Button
                key={label}
                size="sm"
                variant="outline"
                className="h-6 px-2 font-mono text-xs"
                onClick={() => {
                  sendKey(key);
                  focusTerminal(name);
                }}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** A single tappable key in the mobile control bar. */
function BarKey({
  label,
  onTap,
  active,
}: {
  label: string;
  onTap: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onTap}
      className={`shrink-0 rounded-md border px-2.5 py-1.5 font-mono text-xs ${
        active
          ? "border-primary bg-primary text-primary-foreground"
          : "bg-background text-foreground active:bg-muted"
      }`}
    >
      {label}
    </button>
  );
}

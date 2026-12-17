/**
 * xterm.js ↔ WebSocket bridge for the admin terminal dock.
 *
 * Replaces the old HTTP-poll + tmux `capture-pane` rendering: each open terminal
 * window gets a real xterm wired over a WebSocket (`<basePath>/pty`) to a PTY on
 * the server running `tmux attach-session -t admin-<name>`. Keystrokes go up as
 * tiny frames; PTY output streams back (16ms-batched, base64) and is written to
 * xterm incrementally. Same-origin, so the browser sends the admin_session
 * cookie on the handshake — the server authenticates the upgrade.
 *
 * One xterm + one WebSocket per terminal name. Adapted from genie's
 * packages/renderer/src/lib/terminal-bridge.ts.
 */
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";

import { BASE_PATH } from "@/lib/config";
import type { TermStat } from "@/lib/hang-watch-core";
import { pastePaths, pasteUrl } from "@/lib/terminal-pastes";
import { browserZone } from "@/lib/viewer-tz.mjs";

const THEME = {
  background: "#09090b", // zinc-950, matches the old pane
  foreground: "#e4e4e7",
  cursor: "#f5e0dc",
  cursorAccent: "#09090b",
  selectionBackground: "#45475a",
  selectionForeground: "#cdd6f4",
  black: "#45475a",
  red: "#f38ba8",
  green: "#a6e3a1",
  yellow: "#f9e2af",
  blue: "#89b4fa",
  magenta: "#cba6f7",
  cyan: "#94e2d5",
  white: "#bac2de",
  brightBlack: "#585b70",
  brightRed: "#f38ba8",
  brightGreen: "#a6e3a1",
  brightYellow: "#f9e2af",
  brightBlue: "#89b4fa",
  brightMagenta: "#cba6f7",
  brightCyan: "#94e2d5",
  brightWhite: "#a6adc8",
};

/**
 * The socket's state. "slow": a handshake still unanswered after SLOW_MS. The browser opens WebSockets to one address
 * one at a time while a handshake is pending, and every server of the owner's shares one public address, so another
 * tab's socket that nobody answers (a project's dev page, on this server or a sibling) holds this one in the queue.
 */
export type ConnState = "connecting" | "slow" | "open" | "closed";

/** A handshake pending this long is "slow" (the dock says why it may be). */
export const SLOW_MS = 5000;

/**
 * The wait before the next try after the `failures`-th failure in a row: 1.5 s, doubling to 8 s, ±20% so the
 * terminals of a tab (an admin restart closes them all at once) don't all knock at the same moment.
 */
export function retryDelay(failures: number, random = Math.random()): number {
  const base = Math.min(1500 * 2 ** Math.max(0, failures - 1), 8000);
  return Math.round(base * (0.8 + 0.4 * random));
}

/**
 * The rows (1-based, a link provider's `y`) of the logical line around row `y`: back to where its wrapping began,
 * forward while it goes on, at most `max` rows each way. Never past the last row: xterm's getLine() doesn't answer
 * undefined there but goes round its circular list, and while a pane is drawn wider than the terminal (narrowed, tmux
 * not yet redrawn at the new size) every row is wrapped, so a hover there walked round the buffer for ever.
 */
export function wrappedRows(
  buf: { length: number; getLine(i: number): { isWrapped: boolean } | undefined },
  y: number,
  max: number,
): [number, number] {
  let first = y;
  while (first > 1 && y - first < max && buf.getLine(first - 1)?.isWrapped) first--;
  let last = y;
  while (last < buf.length && last - y < max && buf.getLine(last)?.isWrapped) last++;
  return [first, last];
}

interface Instance {
  terminal: Terminal;
  fit: FitAddon;
  ws: WebSocket | null;
  /** Stops the fit watchers (container resize, DPR, fonts, tab return). */
  resizeObserver: { disconnect(): void };
  name: string;
  onConn?: (s: ConnState) => void;
  disposed: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  /** Fires SLOW_MS into a handshake. */
  slowTimer: ReturnType<typeof setTimeout> | null;
  /** Tries that failed since the socket was last open. */
  failures: number;
  /** The canvas renderer loaded (else xterm's DOM renderer). */
  canvas: boolean;
  /** Output since the hang watch last asked (takeTerminalStats): base64 characters, messages, the largest. */
  rx: number;
  msgs: number;
  maxMsg: number;
}

const instances = new Map<string, Instance>();

/** Each terminal as the hang watch notes it (hang-watch-core.ts), its counts since the last call, which resets them. */
export function takeTerminalStats(): TermStat[] {
  return [...instances.values()].map((inst) => {
    const t: TermStat = {
      name: inst.name,
      size: `${inst.terminal.cols}x${inst.terminal.rows}`,
      shown: isLaidOut(inst.terminal.element?.parentElement),
      open: inst.ws?.readyState === WebSocket.OPEN,
      renderer: inst.canvas ? "canvas" : "dom",
      rx: inst.rx,
      msgs: inst.msgs,
      maxMsg: inst.maxMsg,
    };
    inst.rx = inst.msgs = inst.maxMsg = 0;
    return t;
  });
}

function wsUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}${BASE_PATH}/pty`;
}

/** rAF-coalesced fit → resize (see genie: an unbounded/debounced mismatch makes
 *  a TUI compute cursor math against the wrong size and stack its prompt).
 *
 *  Re-fits not only when the container changes size but whenever the cell size
 *  can change under it: a move to a screen with another pixel density, browser
 *  zoom, a font finishing loading, or coming back to the tab. Otherwise the grid
 *  keeps its column count at the new, wider cells and the right edge (e.g. the
 *  end of tmux's status line) runs past the window. Sending an unchanged size
 *  is harmless: tmux ignores it. */
function installFitOnResize(container: HTMLElement, inst: Instance): { disconnect(): void } {
  let pending = false;
  const flush = () => {
    pending = false;
    try {
      const hadFocus = !!inst.terminal.element?.contains(document.activeElement);
      fitChecked(inst);
      sendResize(inst);
      if (hadFocus) inst.terminal.focus();
    } catch { /* tear-down race */ }
  };
  const schedule = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(flush);
  };
  const observer = new ResizeObserver(schedule);
  observer.observe(container);

  // Pixel density (screen change, zoom): a media query that only matches the
  // current ratio fires once it changes; re-armed for the new ratio each time.
  let dprQuery: MediaQueryList | null = null;
  const onDpr = () => {
    dprQuery?.removeEventListener("change", onDpr);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    dprQuery.addEventListener("change", onDpr);
    schedule();
  };
  dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  dprQuery.addEventListener("change", onDpr);
  const onVisible = () => {
    if (!document.hidden) schedule();
  };
  document.addEventListener("visibilitychange", onVisible);
  document.fonts?.addEventListener("loadingdone", schedule);
  // Once more after things settle (late fonts don't always fire loadingdone).
  const settle = setTimeout(schedule, 1000);

  return {
    disconnect() {
      observer.disconnect();
      dprQuery?.removeEventListener("change", onDpr);
      document.removeEventListener("visibilitychange", onVisible);
      document.fonts?.removeEventListener("loadingdone", schedule);
      clearTimeout(settle);
    },
  };
}

/**
 * Fit, then check the grid really fits: the FitAddon sizes columns from the
 * cell width xterm *measured*, which can be narrower than what the browser
 * ends up drawing (a font that wasn't available yet, or not under the name we
 * asked for). Then the last columns, e.g. the end of tmux's status line, run
 * past the window. If the drawn grid overflows its box, recount the columns
 * from the drawn cell width.
 */
function fitChecked(inst: Instance): void {
  // A hidden / minimized window has no box to fit: the FitAddon would fall back
  // to its 2-column minimum and squeeze the tmux window (shared by every viewer,
  // and by the Claude in it) to 2 columns. Keep the last size until it's shown.
  if (!isLaidOut(inst.terminal.element?.parentElement)) return;
  inst.fit.fit();
  const el = inst.terminal.element;
  const screen = el?.querySelector<HTMLElement>(".xterm-screen");
  const box = el?.parentElement;
  if (!screen || !box || inst.terminal.cols < 2) return;
  const cs = getComputedStyle(box);
  const avail = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const drawn = screen.getBoundingClientRect().width;
  if (drawn <= avail + 0.5) return;
  const cell = drawn / inst.terminal.cols;
  const cols = Math.max(2, Math.floor(avail / cell));
  if (cols < inst.terminal.cols) inst.terminal.resize(cols, inst.terminal.rows);
}

/** The terminal's box is on screen with a real size (not display:none / collapsed). */
function isLaidOut(box: HTMLElement | null | undefined): boolean {
  return !!box && box.isConnected && box.clientWidth >= 40 && box.clientHeight >= 20;
}

function sendResize(inst: Instance) {
  // Never send a size measured while hidden (see fitChecked).
  if (!isLaidOut(inst.terminal.element?.parentElement)) return;
  if (inst.ws?.readyState === WebSocket.OPEN) {
    try {
      // (with this browser's time zone, as on pty:start: what runs in the terminal shows its times in it)
      inst.ws.send(JSON.stringify({ type: "pty:resize", payload: { cols: inst.terminal.cols, rows: inst.terminal.rows, tz: browserZone() } }));
    } catch { /* closed */ }
  }
}

/**
 * One socket per terminal, never two: a new one only once the last has closed. A handshake that takes long is left
 * to finish (closing it and trying again would only put it at the back of the browser's queue): past SLOW_MS the
 * state says "slow", and it opens as soon as whatever holds the queue lets go.
 */
function connect(inst: Instance) {
  if (inst.disposed || inst.ws) return;
  inst.onConn?.("connecting");
  let ws: WebSocket;
  try {
    ws = new WebSocket(wsUrl());
  } catch {
    inst.failures++;
    scheduleReconnect(inst);
    return;
  }
  inst.ws = ws;
  if (inst.slowTimer) clearTimeout(inst.slowTimer);
  inst.slowTimer = setTimeout(() => {
    inst.slowTimer = null;
    if (inst.ws === ws && ws.readyState === WebSocket.CONNECTING) inst.onConn?.("slow");
  }, SLOW_MS);

  ws.onopen = () => {
    if (inst.slowTimer) { clearTimeout(inst.slowTimer); inst.slowTimer = null; }
    inst.failures = 0;
    inst.onConn?.("open");
    inst.terminal.options.cursorBlink = true;
    try {
      ws.send(JSON.stringify({ type: "pty:start", payload: { name: inst.name, cols: inst.terminal.cols, rows: inst.terminal.rows, tz: browserZone() } }));
    } catch { /* ignore */ }
  };

  ws.onmessage = (ev) => {
    let msg: { type?: string; payload?: { dataB64?: string; message?: string; exitCode?: number } };
    try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : ""); } catch { return; }
    if (msg.type === "pty:output" && msg.payload?.dataB64) {
      const n = msg.payload.dataB64.length;
      inst.rx += n;
      inst.msgs++;
      if (n > inst.maxMsg) inst.maxMsg = n;
      try {
        const bytes = Uint8Array.from(atob(msg.payload.dataB64), (c) => c.charCodeAt(0));
        inst.terminal.write(bytes);
      } catch { /* ignore decode error */ }
    } else if (msg.type === "pty:error") {
      inst.terminal.write(`\r\n\x1b[31m[${msg.payload?.message ?? "terminal error"}]\x1b[0m\r\n`);
    } else if (msg.type === "pty:exit") {
      // tmux attach ended (session gone or detached server-side).
      inst.terminal.write(`\r\n\x1b[33m[disconnected]\x1b[0m\r\n`);
    }
  };

  ws.onclose = () => {
    if (inst.ws !== ws) return;
    inst.ws = null;
    if (inst.slowTimer) { clearTimeout(inst.slowTimer); inst.slowTimer = null; }
    inst.failures++;
    inst.terminal.options.cursorBlink = false; // steady cursor = not live
    if (inst.disposed) return;
    inst.onConn?.("closed");
    scheduleReconnect(inst);
  };
  ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
}

/** Links clicked in a terminal open in a new tab, never over the admin page. */
function openLinkInNewTab(_event: MouseEvent, uri: string) {
  window.open(uri, "_blank", "noopener,noreferrer");
}

/** The next try, once: never a second timer, never while a socket is still there. */
function scheduleReconnect(inst: Instance) {
  if (inst.disposed || inst.reconnectTimer || inst.ws) return;
  inst.reconnectTimer = setTimeout(() => {
    inst.reconnectTimer = null;
    if (!inst.disposed) connect(inst);
  }, retryDelay(inst.failures));
}

export function createTerminal(
  container: HTMLElement,
  name: string,
  fontSize = 12,
  onConn?: (s: ConnState) => void,
): Terminal {
  disposeTerminal(name); // never leak a prior instance for the same name

  const terminal = new Terminal({
    theme: THEME,
    fontFamily: '"SF Mono", "Fira Code", ui-monospace, monospace',
    fontSize,
    lineHeight: 1.2,
    cursorBlink: true,
    allowProposedApi: true,
    scrollback: 10000,
    // OSC 8 hyperlinks (Claude prints these): without a handler xterm asks
    // confirm() first.
    linkHandler: { activate: openLinkInNewTab },
  });

  const fit = new FitAddon();
  terminal.loadAddon(fit);
  // Plain URLs in the output.
  terminal.loadAddon(new WebLinksAddon(openLinkInNewTab));
  // The path of a screenshot pasted into a terminal (/tmp/admin-terminal-pastes/…, typed into the pane by the paste,
  // repeated by Claude): a link that opens the picture (the pastes route), across the pane's wrapped lines.
  terminal.registerLinkProvider({
    provideLinks(y, callback) {
      const buf = terminal.buffer.active;
      const cols = terminal.cols;
      // (2048 characters each way, as the web-links addon looks: a pasted path is about 100)
      const [first, last] = wrappedRows(buf, y, Math.ceil(2048 / cols));
      let text = "";
      for (let i = first; i <= last; i++) text += (buf.getLine(i - 1)?.translateToString(i === last) ?? "").padEnd(i === last ? 0 : cols);
      const at = (offset: number) => ({ x: (offset % cols) + 1, y: first + Math.floor(offset / cols) });
      const links = pastePaths(text)
        .filter((p) => at(p.start).y <= y && at(p.end - 1).y >= y)
        .map((p) => ({
          range: { start: at(p.start), end: at(p.end - 1) },
          text: text.slice(p.start, p.end),
          activate: () => window.open(pasteUrl(BASE_PATH, p.file), "_blank", "noopener,noreferrer"),
        }));
      callback(links.length ? links : undefined);
    },
  });
  terminal.open(container);

  // Canvas renderer: ~10× faster than DOM for chatty TUI output. Async because
  // the addon touches `self` at eval time, which crashes Next's SSR prerender if
  // imported statically. Falls back to the DOM renderer if it fails.
  void import("@xterm/addon-canvas")
    .then(({ CanvasAddon }) => { try { terminal.loadAddon(new CanvasAddon()); inst.canvas = true; } catch { /* DOM fallback */ } })
    .catch(() => { /* ignore */ });

  // OSC 52 → system clipboard (tmux/Claude can write selections).
  terminal.parser.registerOscHandler(52, (data) => {
    const semi = data.indexOf(";");
    if (semi < 0) return false;
    const payload = data.slice(semi + 1);
    if (payload === "?" || payload === "") return true;
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      void navigator.clipboard?.writeText(new TextDecoder().decode(bytes));
    } catch { return false; }
    return true;
  });

  const inst: Instance = {
    terminal, fit, ws: null, name, onConn, disposed: false, reconnectTimer: null, slowTimer: null, failures: 0,
    canvas: false, rx: 0, msgs: 0, maxMsg: 0,
    resizeObserver: { disconnect() {} },
  };

  // keystrokes → server
  terminal.onData((data) => {
    if (inst.ws?.readyState === WebSocket.OPEN) {
      try { inst.ws.send(JSON.stringify({ type: "pty:data", payload: { data } })); } catch { /* closed */ }
    }
  });

  requestAnimationFrame(() => {
    try { fitChecked(inst); } catch { /* ignore */ }
    terminal.focus();
  });

  inst.resizeObserver = installFitOnResize(container, inst);
  instances.set(name, inst);
  connect(inst);
  return terminal;
}

/** Send raw bytes to the PTY (control keys, voice text, pasted text/paths). */
export function writeToPty(name: string, data: string): void {
  const inst = instances.get(name);
  if (!inst || !data) return;
  if (inst.ws?.readyState === WebSocket.OPEN) {
    try { inst.ws.send(JSON.stringify({ type: "pty:data", payload: { data } })); } catch { /* closed */ }
  }
}

/** Paste clipboard text the way a real terminal does: via xterm's paste(), which
 *  wraps it in bracketed-paste markers when the focused app (shell, tmux, Claude)
 *  has that mode on. Sending raw text (writeToPty) instead makes every newline
 *  submit, so multi-line pastes execute line-by-line. Goes out over the WS through
 *  the same onData path as typing. */
export function pasteToTerminal(name: string, data: string): void {
  const inst = instances.get(name);
  if (!inst || !data) return;
  try { inst.terminal.paste(data); inst.terminal.focus(); } catch { /* disposed */ }
}

/** One row of the pane in CSS px, as drawn (0 before the terminal is open and fitted). */
export function terminalRowHeight(name: string): number {
  const inst = instances.get(name);
  const screen = inst?.terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!inst || !screen || inst.terminal.rows < 1) return 0;
  return screen.getBoundingClientRect().height / inst.terminal.rows;
}

export function focusTerminal(name: string): void {
  instances.get(name)?.terminal.focus();
}

export function refitTerminal(name: string): void {
  const inst = instances.get(name);
  if (!inst) return;
  try { fitChecked(inst); sendResize(inst); } catch { /* ignore */ }
}

export function setTerminalFontSize(name: string, fontSize: number): void {
  const inst = instances.get(name);
  if (!inst || inst.terminal.options.fontSize === fontSize) return;
  inst.terminal.options.fontSize = fontSize;
  try { fitChecked(inst); sendResize(inst); } catch { /* ignore */ }
}

export function hasTerminal(name: string): boolean {
  return instances.has(name);
}

/** Move an existing xterm into a new container (window re-mount). */
export function reattachTerminal(name: string, newContainer: HTMLElement): boolean {
  const inst = instances.get(name);
  if (!inst) return false;
  inst.resizeObserver.disconnect();
  const el = inst.terminal.element;
  if (el && el.parentElement !== newContainer) newContainer.appendChild(el);
  inst.resizeObserver = installFitOnResize(newContainer, inst);
  // Fit AND tell the PTY: a re-mounted window can have another size.
  requestAnimationFrame(() => { try { fitChecked(inst); sendResize(inst); inst.terminal.focus(); } catch { /* ignore */ } });
  return true;
}

export function disposeTerminal(name: string): void {
  const inst = instances.get(name);
  if (!inst) return;
  inst.disposed = true;
  if (inst.reconnectTimer) { clearTimeout(inst.reconnectTimer); inst.reconnectTimer = null; }
  if (inst.slowTimer) { clearTimeout(inst.slowTimer); inst.slowTimer = null; }
  inst.resizeObserver?.disconnect();
  try { inst.ws?.close(); } catch { /* ignore */ }
  instances.delete(name);
  setTimeout(() => { try { inst.terminal.dispose(); } catch { /* ignore */ } }, 0);
}

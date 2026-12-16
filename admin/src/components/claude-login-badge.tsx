"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, Copy, KeyRound, OctagonX, RefreshCw } from "lucide-react";

import { BASE_PATH } from "@/lib/config";
import { loginLabel, loginState, type LoginReading, type LoginState } from "@/lib/claude-login-core";
import { Z_MENUS } from "@/lib/z-layers";
import "./claude-login-badge.css";

const POLL_MS = 60_000;
const RENEW = "claude auth login";

type Answer = LoginReading & { state: LoginState; checkedAt: string };

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });

/**
 * When the box's Claude login ends, in the top bar at all times: "Claude login · 7 d", amber from a week out, red from
 * two days and once ended, a dashed outline and "unknown" when it can't be told. The state also has its own icon and
 * words, never the colour alone. A click opens what it means and how to renew it. The server's shared answer
 * (/api/claude/login) is asked for once a minute and the count is worked out here, so it stays right between two checks.
 */
export function ClaudeLoginBadge() {
  const [a, setA] = useState<Answer | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);

  const load = useCallback(async (again: boolean) => {
    if (again) setBusy(true);
    try {
      const res = await fetch(`${BASE_PATH}/api/claude/login`, { method: again ? "POST" : "GET", cache: "no-store" });
      if (res.ok) setA(await res.json());
    } catch {
      /* (offline: the last answer stays, and its count keeps going) */
    } finally {
      if (again) setBusy(false);
      setNow(Date.now());
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(false), 0);
    const id = setInterval(() => void load(false), POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
      clearInterval(tick);
    };
  }, [load]);

  // (drawn in <body> in the menus' layer, under the badge, kept inside the window: right edge to the badge's where it
  // fits, else pushed in from the left of the screen, as on a phone, where the badge sits near the left)
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const el = pop.current;
      const r = anchor.current?.getBoundingClientRect();
      if (!el || !r) return;
      el.style.top = `${r.bottom + 6}px`;
      el.style.left = `${Math.max(8, Math.min(r.right - el.offsetWidth, window.innerWidth - el.offsetWidth - 8))}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, a]);

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !anchor.current?.contains(t)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        anchor.current?.focus();
      }
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  // (nothing until the first answer: a bar that says "unknown" for a moment on every page load would cry wolf)
  if (!a) return null;
  const label = loginLabel(a, now);
  const state = loginState(a, now);
  const Icon = state === "fine" ? KeyRound : state === "soon" ? AlertTriangle : state === "unknown" ? KeyRound : OctagonX;
  const dated = a.kind === "dated";

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(RENEW);
    } catch {
      const t = document.createElement("textarea");
      t.value = RENEW;
      document.body.appendChild(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="cl-badge"
        data-state={state}
        data-testid="claude-login"
        aria-label={`${label.long}. Details`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="cl-badge-name">Claude login ·</span>
        <span className="cl-time">{label.text}</span>
      </button>
      {open && createPortal(
        <div ref={pop} role="dialog" aria-label="Claude login" className="cl-pop" style={{ position: "fixed", zIndex: Z_MENUS, maxHeight: "calc(100vh - 3.5rem)", overflowY: "auto" }}>
          <h2>
            <Icon className="size-4" aria-hidden />
            {state === "expired"
              ? "The Claude login has expired"
              : state === "signed-out"
                ? "Claude is signed out on this box"
                : state === "unknown"
                  ? "The login's end can't be told"
                  : `The Claude login ends in ${label.text}`}
          </h2>
          {dated && (
            <div className="cl-when" data-testid="claude-login-when">
              <strong>{state === "expired" ? "Ended" : "Ends by"}</strong> {when(a.expiresAt)}
              {a.earliestAt && state !== "expired" && (
                <div className="mt-0.5 text-muted-foreground">It may end as early as {new Date(a.earliestAt).toLocaleDateString(undefined, { dateStyle: "medium" })}: sign in again before then.</div>
              )}
            </div>
          )}
          {a.kind === "unknown" && (
            <p>
              {a.reason === "api-key"
                ? "This box signs in with a key or a token, which has no end date the CLI can name."
                : a.reason === "no-date"
                  ? "The CLI says it is signed in but gives no end date."
                  : a.reason === "bad-date"
                    ? "The CLI gave a date that can't be read."
                    : "Asking the CLI (claude auth status) failed or took too long. This is not a sign the login is fine."}
            </p>
          )}
          <p>
            <strong>When it ends,</strong> the box&apos;s Claude agents stop, and so do the admin&apos;s own small Claude jobs (summaries, stories, narration).
          </p>
          <p>
            <strong>To sign in again,</strong> run this in a terminal on the box, as genie{state === "fine" ? ", any time" : ""}:
          </p>
          <div className="cl-cmd">
            <code className="min-w-0 flex-1 truncate">{RENEW}</code>
            <button type="button" className="cl-btn" onClick={() => void copy()} aria-label={`Copy ${RENEW}`}>
              {copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="cl-foot">
            <span>Checked {new Date(a.checkedAt).toLocaleTimeString(undefined, { timeStyle: "short" })}</span>
            <button type="button" className="cl-btn" disabled={busy} onClick={() => void load(true)} data-testid="claude-login-again">
              <RefreshCw className={busy ? "size-3 animate-spin" : "size-3"} aria-hidden />
              Check again
            </button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

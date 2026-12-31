"use client";

import { File as FileIcon, Folder } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { BASE_PATH } from "@/lib/config";
import { Z_MENUS } from "@/lib/z-layers";
import { activeMention, insertMention, type MentionToken } from "@/lib/mentions/parse.mjs";
import { isQuietKey, mergeHits, nextIndexAfterRefresh, type Hit } from "@/lib/mentions/list-state";
import { loadRecent, saveRecent } from "@/lib/mentions/recent";

import "./mentions.css";

type Open = { tok: MentionToken; items: Hit[]; index: number; x: number; y: number; above: boolean; w: number; truncated: boolean; abs: boolean };

/** What the box mentions files in: the project it is about (its folder name), or none (General: every project's, with its name first). */
export type MentionScope = string | null | undefined;

// Where the caret is on screen: the text up to it laid out in an off-screen copy of the box with the same font and width.
const COPIED = ["boxSizing", "width", "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight", "textTransform", "wordSpacing", "textIndent", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "tabSize"] as const;
function caretPoint(el: HTMLTextAreaElement, at: number): { left: number; top: number; line: number } {
  const cs = getComputedStyle(el);
  const mirror = document.createElement("div");
  for (const k of COPIED) mirror.style[k as never] = cs[k as never];
  Object.assign(mirror.style, { position: "fixed", visibility: "hidden", top: "0", left: "-9999px", whiteSpace: "pre-wrap", overflowWrap: "break-word", overflow: "hidden", height: "auto" });
  mirror.textContent = el.value.slice(0, at);
  const mark = document.createElement("span");
  mark.textContent = el.value.slice(at) || ".";
  mirror.appendChild(mark);
  document.body.appendChild(mirror);
  const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4 || 18;
  const m = mirror.getBoundingClientRect(), k = mark.getBoundingClientRect();
  const out = { left: k.left - m.left - el.scrollLeft, top: k.top - m.top - el.scrollTop, line };
  mirror.remove();
  return out;
}

/** Sets a box's text the way typing would, so a controlled React box (and dictation's tracking) hears it. */
function setBoxValue(el: HTMLTextAreaElement, text: string, caret: number) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (set) set.call(el, text);
  else el.value = text;
  el.setSelectionRange(caret, caret);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/** The list under the caret (in the body, so no dialog's focus trap or clipping touches it). */
function MentionList({ open, id, onChoose, onHover }: { open: Open; id: string; onChoose: (h: Hit) => void; onHover: (i: number) => void }) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="mn-pop" style={{ zIndex: Z_MENUS, left: open.x, width: open.w, ...(open.above ? { bottom: open.y } : { top: open.y }) }} data-testid="mention-popup" onPointerDown={(e) => e.preventDefault() /* (the box keeps its focus: a tap chooses, a drag scrolls) */}>
      <ul id={id} className="mn-list" role="listbox" aria-label="Files to mention">
        {open.items.map((h, i) => {
          const bare = h.path.replace(/\/$/, "");
          const cut = bare.lastIndexOf("/");
          return (
            <li
              key={h.path}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === open.index}
              className="mn-item"
              title={h.path}
              ref={(n) => {
                if (n && i === open.index) n.scrollIntoView({ block: "nearest" });
              }}
              onMouseMove={() => onHover(i)}
              onClick={() => onChoose(h)}
            >
              {h.dir ? <Folder aria-hidden /> : <FileIcon aria-hidden />}
              <span className="mn-name">
                {bare.slice(cut + 1)}
                {h.dir ? "/" : ""}
              </span>
              {cut >= 0 && <span className="mn-dir">{bare.slice(0, cut)}</span>}
            </li>
          );
        })}
      </ul>
      <div className="mn-foot">
        <span className="mn-hint">↑↓ choose · Tab or Enter insert · Esc closes</span>
        <span className="mn-hint">/ or ~/ for any file on the server</span>
        {open.truncated && <span className="mn-more">{open.abs ? "more here: type to narrow" : "a big project: the list is partial"}</span>}
      </div>
    </div>,
    document.body,
  );
}

/**
 * Typing `@` in a message box opens a list of the files it can mention, as Claude Code does (T-983): filtered as you
 * type, folders too; ↑ ↓ move, Tab or Enter put `@path` in, Esc closes, a tap chooses. Used by every box that takes a
 * mention: `const m = useMentions(project)`, `ref={m.attach}` on the textarea (merge it with the box's own ref), and
 * `{m.popup}` anywhere beside it. It works on the DOM box (typed text, the caret, an input event after an insert), so a
 * controlled or an uncontrolled box, dictation and attachments need nothing from it. Closed, it never takes a key.
 */
export function useMentions(project: MentionScope): { attach: (el: HTMLTextAreaElement | null) => void; popup: ReactNode } {
  const [el, setEl] = useState<HTMLTextAreaElement | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const live = useRef<Open | null>(null);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scope = project ?? null;
  const id = `mn-${useId().replace(/:/g, "")}`;
  const chooser = useRef<(h: Hit) => void>(() => {});
  const attach = useCallback((node: HTMLTextAreaElement | null) => setEl(node), []);
  const set = (o: Open | null) => {
    live.current = o;
    setOpen(o);
  };

  useEffect(() => {
    if (!el) return;
    const close = () => {
      clearTimeout(timer.current);
      seq.current++;
      if (live.current) set(null);
    };
    const where = (tok: MentionToken) => {
      const p = caretPoint(el, tok.start);
      const r = el.getBoundingClientRect();
      const vv = window.visualViewport;
      const vw = vv?.width ?? window.innerWidth, vh = vv?.height ?? window.innerHeight;
      const w = Math.min(440, vw - 16);
      const x = Math.max(8, Math.min(r.left + Math.max(0, p.left), vw - w - 8));
      const below = r.top + p.top + p.line + 4;
      const above = vh - below < 220 && r.top + p.top > vh - below;
      return { x, y: above ? vh - (r.top + p.top) + 4 : below, above, w };
    };
    const fetchItems = (tok: MentionToken) => {
      clearTimeout(timer.current);
      const mine = ++seq.current;
      const isAbs = tok.query.startsWith("/") || tok.query.startsWith("~/");
      timer.current = setTimeout(async () => {
        const ask = async (more: boolean) => {
          const q = new URLSearchParams({ op: "mentions", q: tok.query, recent: loadRecent(scope).join("\n") });
          if (scope) q.set("project", scope);
          if (more) q.set("part", "others");
          const res = await fetch(`${BASE_PATH}/api/files?${q}`, { cache: "no-store" });
          const json = (await res.json()) as { items?: Hit[]; truncated?: boolean };
          if (!res.ok) throw new Error("no list");
          return { items: Array.isArray(json.items) ? json.items : [], truncated: !!json.truncated };
        };
        // (shown: the highlighted item stays when it is still in the list of the same query; else the first)
        const show = (items: Hit[], truncated: boolean) => {
          const now = activeMention(el.value, el.selectionStart);
          if (!now || now.start !== tok.start || !items.length) return set(null);
          const prev = live.current;
          const index = prev && prev.tok.start === now.start && prev.tok.query === now.query ? nextIndexAfterRefresh(prev.items, prev.index, items) : 0;
          set({ tok: now, items, index, truncated, abs: isAbs, ...where(now) });
        };
        try {
          // (in a project's thread: its own files first, the rest of the server's as soon as it is ready)
          const own = await ask(false);
          if (mine !== seq.current) return;
          const more = scope && !isAbs && tok.query.trim();
          if (own.items.length || !more) show(own.items, own.truncated);
          if (!more) return;
          const rest = await ask(true).catch(() => null);
          if (mine !== seq.current || (!rest && !own.items.length)) return;
          show(mergeHits(own.items, rest?.items ?? []), own.truncated || !!rest?.truncated);
        } catch {
          // (no list: the box is just a box)
        }
      }, 70);
    };
    const refresh = () => {
      if (el.selectionStart !== el.selectionEnd || document.activeElement !== el) return close();
      const tok = activeMention(el.value, el.selectionStart);
      if (!tok) return close();
      fetchItems(tok);
    };
    // the keys of an open list: nothing else hears them (the box's Enter would send, its Esc would leave)
    const keydown = (e: KeyboardEvent) => {
      const o = live.current;
      if (!o || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      const take = () => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      };
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        take();
        const n = o.items.length;
        set({ ...o, index: (o.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n });
      } else if ((e.key === "Enter" && !e.shiftKey) || (e.key === "Tab" && !e.shiftKey)) {
        take();
        choose(o.items[o.index]);
      } else if (e.key === "Escape") {
        take();
        close();
      }
    };
    const choose = (hit: Hit) => {
      const o = live.current;
      if (!o) return;
      const tok = activeMention(el.value, el.selectionStart) ?? o.tok;
      const next = insertMention(el.value, tok, hit.path, hit.dir);
      if (!hit.dir) saveRecent(scope, hit.path);
      close();
      el.focus();
      setBoxValue(el, next.text, next.caret);
    };
    chooser.current = choose;
    // (the caret moved or a click: only a different token or query is fetched again; the open list's own keys and the
    // modifiers change nothing, so they never refetch)
    const move = (e: Event) => {
      const o = live.current;
      if (!o || (e instanceof KeyboardEvent && isQuietKey(e.key))) return;
      const tok = el.selectionStart === el.selectionEnd ? activeMention(el.value, el.selectionStart) : null;
      if (tok && tok.start === o.tok.start && tok.query === o.tok.query) return;
      refresh();
    };
    el.addEventListener("input", refresh);
    el.addEventListener("keydown", keydown);
    el.addEventListener("keyup", move);
    el.addEventListener("click", move);
    el.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      el.removeEventListener("input", refresh);
      el.removeEventListener("keydown", keydown);
      el.removeEventListener("keyup", move);
      el.removeEventListener("click", move);
      el.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      clearTimeout(timer.current);
    };
  }, [el, scope]);

  // the box's own attributes: what a screen reader needs of a list under it
  useEffect(() => {
    if (!el) return;
    el.setAttribute("aria-haspopup", "listbox");
    if (open) {
      el.setAttribute("aria-controls", id);
      el.setAttribute("aria-activedescendant", `${id}-${open.index}`);
    } else {
      el.removeAttribute("aria-controls");
      el.removeAttribute("aria-activedescendant");
    }
  }, [el, open, id]);

  const choose = useCallback((h: Hit) => chooser.current(h), []);
  const hover = useCallback((i: number) => {
    if (live.current && i !== live.current.index) set({ ...live.current, index: i });
  }, []);
  const popup = open ? <MentionList open={open} id={id} onChoose={choose} onHover={hover} /> : null;

  return { attach, popup };
}

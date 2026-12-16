"use client";

import { Subject } from "subjecto";
import { toast } from "sonner";

import { BASE_PATH } from "@/lib/config";
import { mergeStars, sameStars, type StarChange } from "@/lib/project-stars-core";

/**
 * The boards the person signed in starred (stored on the server, src/lib/board-stars.ts), for every star and list of
 * boards on the page: the Boards page, an open board's tab, the sidebar (store/recent-boards.ts). Filled from the
 * /api/boards answers (`syncBoardStars`); a click changes it at once (`setBoardStar`) and goes back should the server
 * refuse. As store/project-stars.ts, by board id: `known` once a list has come; until then `touched` says which stars
 * were clicked here.
 */
export type BoardStars = { known: boolean; ids: ReadonlySet<number>; touched: ReadonlySet<number> };

export const boardStars = new Subject<BoardStars>(
  { known: false, ids: new Set(), touched: new Set() },
  { name: "boardStars" },
);

// the clicks made here, kept a minute: a list asked for before one, and back after it, mustn't undo it
const changes = new Map<number, StarChange>();
const KEEP_MS = 60_000;
// one request at a time per board, in the order clicked
const queue = new Map<number, Promise<unknown>>();

/** Whether a board is starred: from the lists once one came, else `fallback` (what the page was rendered with). */
export function boardStarredOf(stars: BoardStars, id: number, fallback = false): boolean {
  return stars.known || stars.touched.has(id) ? stars.ids.has(id) : fallback;
}

/**
 * An /api/boards answer's stars; `askedAt` is when it was asked for (Date.now() before the fetch). Unknown (0): this
 * browser's clicks of the last minute stand over it.
 */
export function syncBoardStars(list: readonly { id: number; starred?: boolean }[], askedAt = 0): void {
  const now = Date.now();
  for (const [id, c] of changes) if (now - c.at > KEEP_MS) changes.delete(id);
  const cur = boardStars.getValue();
  const ids = mergeStars(
    list.filter((b) => b.starred).map((b) => b.id),
    changes,
    askedAt,
  );
  if (cur.known && sameStars(ids, cur.ids)) return;
  boardStars.next({ known: true, ids, touched: cur.touched });
}

function apply(id: number, on: boolean) {
  const cur = boardStars.getValue();
  const ids = new Set(cur.ids);
  if (on) ids.add(id);
  else ids.delete(id);
  boardStars.next({ known: cur.known, ids, touched: new Set(cur.touched).add(id) });
}

/** Stars or unstars a board: on screen at once, then on the server; back as it was, with a toast, if that fails. */
export function setBoardStar(id: number, title: string, on: boolean): Promise<void> {
  const at = Date.now();
  const change = { on, at };
  changes.set(id, change);
  apply(id, on);
  const send = async () => {
    try {
      const r = await fetch(`${BASE_PATH}/api/boards/${id}/star`, {
        method: on ? "PUT" : "DELETE",
        cache: "no-store",
        // (sent even if the page is left or reloaded at once)
        keepalive: true,
      });
      if (!r.ok) {
        const body = (await r.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `HTTP ${r.status}`);
      }
    } catch (e) {
      // (unless a later click has changed it again: that one stands)
      if (changes.get(id) === change) {
        changes.delete(id);
        apply(id, !on);
      }
      toast.error(`Couldn't ${on ? "star" : "unstar"} “${title}”: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const next = (queue.get(id) ?? Promise.resolve()).then(send);
  queue.set(id, next);
  void next.finally(() => queue.get(id) === next && queue.delete(id));
  return next;
}

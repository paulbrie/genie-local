"use client";

import { Subject } from "subjecto";

import { sidebarBoards, type SidebarBoard } from "@/lib/board-stars-core";
import { BASE_PATH } from "@/lib/config";
import { boardStars, boardStarredOf, syncBoardStars } from "@/store/board-stars";

/**
 * The boards shown under Boards in the sidebar: the starred ones first (store/board-stars.ts), then the boards last
 * opened on this browser, most recent first. Those are persisted to localStorage; it starts empty for a stable first
 * render and is filled in by hydrateRecentBoards() after mount.
 */
export type RecentBoard = { id: number; title: string };

const KEY = "admin.boards.recent";
export const RECENT_BOARDS_MAX = 10;

/**
 * What the sidebar shows: every starred board, then the boards opened here, then, in the places left (so it isn't empty
 * on a browser that hasn't opened any yet), the boards edited last; none twice (board-stars-core.ts sidebarBoards).
 * Only the opened ones are remembered.
 */
export const recentBoards = new Subject<SidebarBoard[]>([], { name: "boards.recent" });

let opened: RecentBoard[] | null = null;
/** the board list, most recently edited first (as /api/boards sends it); null until fetched */
let known: RecentBoard[] | null = null;
// (a star clicked anywhere re-draws the list; subscribed once, from hydrateRecentBoards)
let followsStars = false;

function show() {
  const stars = boardStars.getValue();
  recentBoards.next(sidebarBoards(known, load(), (id) => boardStarredOf(stars, id), RECENT_BOARDS_MAX));
}

function remember(next: RecentBoard[]) {
  opened = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* private mode / no storage */
  }
  show();
}

/** The opened boards, read from localStorage the first time (a board page records itself before the sidebar mounts). */
function load(): RecentBoard[] {
  if (opened) return opened;
  opened = [];
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(v))
      opened = v.filter((b) => Number.isInteger(b?.id) && b.id > 0 && typeof b.title === "string").slice(0, RECENT_BOARDS_MAX);
  } catch {
    /* unreadable: start afresh */
  }
  return opened;
}

/** Restore the list. Call once, client-side, after mount. */
export function hydrateRecentBoards() {
  if (!followsStars) {
    followsStars = true;
    boardStars.subscribe(() => show());
  }
  load();
  show();
}

/** A board opened: to the top of the list. */
export function noteBoardOpened(id: number, title: string) {
  remember([{ id, title }, ...load().filter((b) => b.id !== id)].slice(0, RECENT_BOARDS_MAX));
}

/**
 * The board list as fetched: current names, the boards gone from it, the ones to fill the list with, and which are
 * starred (`starred` on each; `askedAt`, when it was asked for, as syncBoardStars takes it).
 */
export function syncRecentBoards(list: (RecentBoard & { starred?: boolean })[], askedAt = 0) {
  known = list.map((b) => ({ id: b.id, title: b.title }));
  syncBoardStars(list, askedAt);
  show();
}

/** Asks for the board list again (the sidebar, on each navigation; the Boards page, after a change there). */
export async function refreshBoards(): Promise<void> {
  const askedAt = Date.now();
  try {
    const r = await fetch(`${BASE_PATH}/api/boards`, { cache: "no-store" });
    const list = r.ok ? await r.json() : null;
    if (Array.isArray(list)) syncRecentBoards(list, askedAt);
  } catch {
    /* keep the last list */
  }
}

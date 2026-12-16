"use client";

import { Subject } from "subjecto";
import { toast } from "sonner";

import { BASE_PATH } from "@/lib/config";
import { mergeStars, sameStars, type StarChange } from "@/lib/project-stars-core";

/**
 * The projects the person signed in starred (stored on the server, src/lib/project-stars.ts), for every list and star
 * on the page: the sidebar, the Projects widget, ⌘K, the context menu and the project's header. Filled from the
 * /api/projects answers those lists fetch (`syncStars`); a click changes it at once (`setStar`) and goes back should the
 * server refuse. `known` once a list has come; until then `touched` says which stars were clicked here.
 */
export type Stars = { known: boolean; slugs: ReadonlySet<string>; touched: ReadonlySet<string> };

export const projectStars = new Subject<Stars>(
  { known: false, slugs: new Set(), touched: new Set() },
  { name: "projectStars" },
);

// the clicks made here, kept a minute: a list asked for before one, and back after it, mustn't undo it
const changes = new Map<string, StarChange>();
const KEEP_MS = 60_000;
// one request at a time per project, in the order clicked
const queue = new Map<string, Promise<unknown>>();

/** Whether a project is starred: from the lists once one came, else `fallback` (what the page was rendered with). */
export function starredOf(stars: Stars, slug: string, fallback = false): boolean {
  return stars.known || stars.touched.has(slug) ? stars.slugs.has(slug) : fallback;
}

/** An /api/projects answer's stars; `askedAt` is when it was asked for (Date.now() before the fetch). */
export function syncStars(list: readonly { slug: string; starred?: boolean }[], askedAt: number): void {
  const now = Date.now();
  for (const [slug, c] of changes) if (now - c.at > KEEP_MS) changes.delete(slug);
  const cur = projectStars.getValue();
  const slugs = mergeStars(
    list.filter((p) => p.starred).map((p) => p.slug),
    changes,
    askedAt,
  );
  if (cur.known && sameStars(slugs, cur.slugs)) return;
  projectStars.next({ known: true, slugs, touched: cur.touched });
}

function apply(slug: string, on: boolean) {
  const cur = projectStars.getValue();
  const slugs = new Set(cur.slugs);
  if (on) slugs.add(slug);
  else slugs.delete(slug);
  projectStars.next({ known: cur.known, slugs, touched: new Set(cur.touched).add(slug) });
}

/** Stars or unstars a project: on screen at once, then on the server; back as it was, with a toast, if that fails. */
export function setStar(slug: string, on: boolean): Promise<void> {
  const at = Date.now();
  const change = { on, at };
  changes.set(slug, change);
  apply(slug, on);
  const send = async () => {
    try {
      const r = await fetch(`${BASE_PATH}/api/projects/${encodeURIComponent(slug)}/star`, {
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
      if (changes.get(slug) === change) {
        changes.delete(slug);
        apply(slug, !on);
      }
      toast.error(`Couldn't ${on ? "star" : "unstar"} ${slug}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const next = (queue.get(slug) ?? Promise.resolve()).then(send);
  queue.set(slug, next);
  void next.finally(() => queue.get(slug) === next && queue.delete(slug));
  return next;
}

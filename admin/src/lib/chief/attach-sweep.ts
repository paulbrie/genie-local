// The Chief of Staff page's attachments: room in the store and the sweeper (attach-disk.test.ts runs both on a store in
// memory and a folder of its own). Room: the store keeps 20 GiB at most; when a new attachment wouldn't fit, the
// attachments of messages older than 90 days go first, the oldest first, and nothing younger is ever removed for room
// (the new one is refused instead). The sweeper (the live admin's, every 10 minutes): uploads never completed or never
// sent with a message after 24 h, files in the store with no live record after an hour (a CLI stopped mid-copy), and
// the cap again. Removed ones keep their record (the page shows a placeholder); their files go.

import { ATTACH_LIMITS, evictionPlan, type Evictable } from "./attach-core";
import { removeFiles, storeFiles } from "./attach-disk";

/** What room and the sweeper need of the database (attach-store.ts on the app's db; a fake in the tests). */
export type RoomStore = {
  keptBytes(): Promise<number>;
  evictable(): Promise<Evictable[]>;
  markRemoved(ids: readonly string[], why: string): Promise<number>;
  orphans(): Promise<{ publicId: string; why: string }[]>;
  liveIds(ids: readonly string[]): Promise<Set<string>>;
};

export const EVICTED_WHY = `removed to make room: the chat's attachments are kept to ${ATTACH_LIMITS.storeBytes / 1024 ** 3} GiB, the oldest past ${ATTACH_LIMITS.evictAfterDays} days going first`;

/**
 * Room for `incoming` more bytes: true at once while it fits, else after removing the attachments of messages older
 * than 90 days that it takes (records marked removed, files gone); the reason when even that won't do.
 */
export async function makeRoom(store: RoomStore, root: string, incoming: number, now: Date = new Date()): Promise<{ ok: true; removed: string[] } | { ok: false; why: string }> {
  const used = await store.keptBytes();
  if (used + incoming <= ATTACH_LIMITS.storeBytes) return { ok: true, removed: [] };
  const plan = evictionPlan(used, incoming, await store.evictable(), now);
  if (!plan.ok) return plan;
  await store.markRemoved(plan.evict, EVICTED_WHY);
  for (const id of plan.evict) await removeFiles(root, id);
  return { ok: true, removed: plan.evict };
}

export type SweepReport = { orphans: string[]; strays: string[]; evicted: string[] };

/** One sweep: orphans, stray files, the cap. Never throws for one file; says what it removed. */
export async function sweepAttachments(store: RoomStore, root: string, now: Date = new Date()): Promise<SweepReport> {
  const report: SweepReport = { orphans: [], strays: [], evicted: [] };
  const lost = await store.orphans();
  for (const o of lost) {
    await store.markRemoved([o.publicId], o.why);
    await removeFiles(root, o.publicId).catch(() => {});
    report.orphans.push(o.publicId);
  }
  const files = await storeFiles(root);
  const old = files.filter((f) => now.getTime() - f.mtimeMs > ATTACH_LIMITS.strayMs);
  const live = await store.liveIds([...new Set(old.map((f) => f.id))]);
  for (const f of old) {
    if (live.has(f.id)) continue;
    await removeFiles(root, f.id).catch(() => {});
    if (!report.strays.includes(f.id)) report.strays.push(f.id);
  }
  const room = await makeRoom(store, root, 0, now);
  if (room.ok) report.evicted = room.removed;
  return report;
}

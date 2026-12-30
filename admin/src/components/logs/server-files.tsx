"use client";

// /var/log on the Logs page's Server logs (#971): every file with its size and last write, a live log grouped with
// its rotations (.1, .N.gz); a page of any of them (gz and xz too, wtmp and btmp decoded by `last`), its tail first;
// the rotated ones past the floor chosen for removal, a live one on the list emptied, each through the trim dialog.

import { FileText, Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { MiniSelect } from "@/components/logs/server-journal";
import type { TrimAsk } from "@/components/logs/trim-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { BASE_PATH } from "@/lib/config";
import { formatBytes, formatDateTime, formatRelativeTime } from "@/lib/format";
import type { LogPage, ServerLogFile, ServerLogGroup, VarLogListing } from "@/lib/server-logs";

const WINDOWS: Record<string, string> = { [String(64 * 1024)]: "64 KB", [String(256 * 1024)]: "256 KB", [String(1024 * 1024)]: "1 MB", [String(4 * 1024 * 1024)]: "4 MB" };

function Tag({ children, tone = "muted", title }: { children: React.ReactNode; tone?: "muted" | "warn" | "ok" | "bad"; title?: string }) {
  const cls = {
    muted: "bg-muted text-muted-foreground",
    warn: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
    ok: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300",
    bad: "bg-destructive/10 text-destructive",
  }[tone];
  return (
    <span className={`rounded px-1.5 py-px text-[10px] font-medium whitespace-nowrap ${cls}`} title={title}>
      {children}
    </span>
  );
}

export function ServerFiles({
  listing,
  floorDays,
  truncateMin,
  canTrim,
  onTrim,
}: {
  listing: VarLogListing;
  floorDays: number;
  truncateMin: number;
  canTrim: boolean;
  onTrim: (ask: TrimAsk) => void;
}) {
  const [filter, setFilter] = useState("");
  const [groupId, setGroupId] = useState<string | null>(listing.groups[0]?.id ?? null);
  const [chosen, setChecked] = useState<Set<string>>(new Set());
  const [viewing, setViewing] = useState<string | null>(null);
  const detailRef = useRef<HTMLDivElement>(null);

  const q = filter.trim().toLowerCase();
  const groups = q ? listing.groups.filter((g) => g.id.toLowerCase().includes(q) || g.files.some((f) => f.rel.toLowerCase().includes(q))) : listing.groups;
  const group = listing.groups.find((g) => g.id === groupId) ?? null;
  const removable = useMemo(() => listing.groups.flatMap((g) => g.files.filter((f) => f.deletable)), [listing]);
  const removableBytes = removable.reduce((s, f) => s + f.bytes, 0);

  // (a new listing after a trim: what's gone, or no longer removable, is out of the choice)
  const checked = useMemo(() => new Set(removable.map((f) => f.rel).filter((r) => chosen.has(r))), [removable, chosen]);

  function pick(g: ServerLogGroup) {
    setGroupId(g.id);
    setViewing(null);
    // on a phone the group is under the list: bring it into view
    if (window.matchMedia("(max-width: 1023px)").matches) requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  function toggle(rel: string, on: boolean) {
    setChecked((c) => {
      const n = new Set(c);
      if (on) n.add(rel);
      else n.delete(rel);
      return n;
    });
  }

  const inGroup = group ? group.files.filter((f) => checked.has(f.rel)).map((f) => f.rel) : [];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {formatBytes(listing.bytes)} in {listing.files} files under <code className="font-mono">{listing.root}</code>, the journal apart.{" "}
          {removable.length > 0
            ? `${removable.length} rotated log${removable.length === 1 ? "" : "s"} (${formatBytes(removableBytes)}) are older than ${floorDays} days and may be removed.`
            : `No rotated log is older than ${floorDays} days yet.`}
        </span>
        {removable.length > 0 && (
          <Button size="sm" variant="outline" disabled={!canTrim} onClick={() => onTrim({ action: "delete-rotated", paths: removable.map((f) => f.rel) })} data-testid="files-trim-all">
            Remove all {removable.length} ({formatBytes(removableBytes)})…
          </Button>
        )}
      </div>
      <div className="grid gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <aside className="flex min-w-0 flex-col gap-2">
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter files…" className="h-8" />
          <div className="max-h-[32rem] overflow-auto rounded-md border lg:max-h-[70vh]">
            {groups.length === 0 ? (
              <p className="p-3 text-sm text-muted-foreground">No matches.</p>
            ) : (
              <ul className="divide-y" data-testid="files-groups">
                {groups.map((g) => {
                  const dels = g.files.filter((f) => f.deletable).length;
                  return (
                    <li key={g.id}>
                      <button
                        type="button"
                        onClick={() => pick(g)}
                        className={`flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left hover:bg-muted/60 ${g.id === groupId ? "bg-muted" : ""}`}
                      >
                        <span className="flex w-full items-baseline justify-between gap-2">
                          <span className="min-w-0 truncate font-mono text-xs">{g.id}</span>
                          <span className="shrink-0 text-xs tabular-nums">{formatBytes(g.bytes)}</span>
                        </span>
                        <span className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                          {g.files.length === 1 ? "1 file" : `${g.live ? "live + " : ""}${g.files.length - (g.live ? 1 : 0)} rotated`} · {formatRelativeTime(new Date(g.latestMs))}
                          {dels > 0 && <Tag tone="ok">{dels} removable</Tag>}
                          {g.files.some((f) => f.truncatable) && <Tag tone="warn">can be emptied</Tag>}
                          {g.files.some((f) => !f.readable) && <Tag>not readable</Tag>}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {(listing.unreadable.length > 0 || listing.links.length > 0) && (
            <p className="text-[11px] text-muted-foreground">
              {listing.unreadable.length > 0 && <>Folders genie can&apos;t open: {listing.unreadable.map((u) => `${u}/`).join(", ")}. </>}
              {listing.links.length > 0 && <>Links (not followed): {listing.links.map((l) => `${l.rel} → ${l.target}`).join(", ")}.</>}
            </p>
          )}
        </aside>

        <section ref={detailRef} className="min-w-0 space-y-3 scroll-mt-4">
          {!group ? (
            <p className="text-sm text-muted-foreground">Pick a log on the left.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="min-w-0 truncate font-mono text-sm">
                  {group.id} <span className="font-sans text-xs text-muted-foreground">· {formatBytes(group.bytes)} in {group.files.length} file{group.files.length === 1 ? "" : "s"}</span>
                </h3>
                <div className="flex flex-wrap gap-2">
                  {group.files.some((f) => f.deletable) && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setChecked((c) => new Set([...c, ...group.files.filter((f) => f.deletable).map((f) => f.rel)]))}
                    >
                      Choose all removable
                    </Button>
                  )}
                  <Button size="sm" variant="destructive" disabled={!canTrim || inGroup.length === 0} onClick={() => onTrim({ action: "delete-rotated", paths: inGroup })} data-testid="files-trim">
                    Remove {inGroup.length || ""} chosen…
                  </Button>
                </div>
              </div>
              <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-xs" data-testid="files-table">
                  <thead className="bg-muted/40 text-left text-muted-foreground">
                    <tr>
                      <th className="w-8 px-2 py-1.5 font-normal">
                        <span className="sr-only">Choose</span>
                      </th>
                      <th className="px-2 py-1.5 font-normal">File</th>
                      <th className="px-2 py-1.5 text-right font-normal">Size</th>
                      <th className="hidden px-2 py-1.5 font-normal sm:table-cell">Last written</th>
                      <th className="px-2 py-1.5 font-normal">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {group.files.map((f) => (
                      <FileRow
                        key={f.rel}
                        f={f}
                        floorDays={floorDays}
                        truncateMin={truncateMin}
                        canTrim={canTrim}
                        checked={checked.has(f.rel)}
                        onCheck={(on) => toggle(f.rel, on)}
                        onView={() => setViewing(f.rel)}
                        viewing={viewing === f.rel}
                        onEmpty={() => onTrim({ action: "truncate", path: f.rel })}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
              {viewing ? (
                <LogViewer key={viewing} rel={viewing} file={group.files.find((f) => f.rel === viewing) ?? null} />
              ) : (
                <p className="text-xs text-muted-foreground">View a file to read it: its end first, then older pages.</p>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function FileRow({
  f,
  floorDays,
  truncateMin,
  canTrim,
  checked,
  onCheck,
  onView,
  viewing,
  onEmpty,
}: {
  f: ServerLogFile;
  floorDays: number;
  truncateMin: number;
  canTrim: boolean;
  checked: boolean;
  onCheck: (on: boolean) => void;
  onView: () => void;
  viewing: boolean;
  onEmpty: () => void;
}) {
  return (
    <tr className={`border-t ${viewing ? "bg-muted/50" : ""}`}>
      <td className="px-2 py-1.5">
        {f.deletable && <Checkbox checked={checked} onCheckedChange={(v) => onCheck(v === true)} aria-label={`Choose ${f.rel}`} />}
      </td>
      <td className="px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          <span className="font-mono break-all">{f.name}</span>
          {!f.rotated ? <Tag>live</Tag> : <Tag>rotated</Tag>}
          {f.compression && <Tag>{f.compression}</Tag>}
          {f.binary && <Tag title="a binary format">binary</Tag>}
          {!f.readable && <Tag tone="bad" title="only root or its group can read it">not readable</Tag>}
          {f.floorKept && <Tag title={`rotated logs are kept for ${floorDays} days`}>kept: last {floorDays} days</Tag>}
        </div>
        <div className="text-[11px] text-muted-foreground sm:hidden">{formatRelativeTime(new Date(f.mtimeMs))}</div>
      </td>
      <td className="px-2 py-1.5 text-right tabular-nums" title={f.bytes !== f.size ? `${formatBytes(f.bytes)} on disk` : undefined}>
        {formatBytes(f.size)}
      </td>
      <td className="hidden px-2 py-1.5 sm:table-cell" title={formatDateTime(new Date(f.mtimeMs))}>
        {formatRelativeTime(new Date(f.mtimeMs))}
      </td>
      <td className="px-2 py-1.5">
        <div className="flex justify-end gap-1">
          {f.truncateListed && !f.rotated && (
            <Button
              size="xs"
              variant="destructive"
              disabled={!canTrim || !f.truncatable}
              title={!f.truncatable ? `only over ${formatBytes(truncateMin)}` : undefined}
              onClick={onEmpty}
              data-testid="file-empty"
            >
              Empty…
            </Button>
          )}
          <Button size="xs" variant="outline" disabled={!f.readable} onClick={onView} aria-label={`View ${f.rel}`}>
            <FileText aria-hidden />
            View
          </Button>
        </div>
      </td>
    </tr>
  );
}

function LogViewer({ rel, file }: { rel: string; file: ServerLogFile | null }) {
  const [win, setWin] = useState(String(256 * 1024));
  const [page, setPage] = useState<LogPage | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [only, setOnly] = useState("");
  const [follow, setFollow] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const atTail = useRef(true);

  const load = useCallback(
    async (end: number | null) => {
      setLoading(true);
      try {
        const p = new URLSearchParams({ path: rel, bytes: win });
        if (end !== null) p.set("end", String(end));
        const res = await fetch(`${BASE_PATH}/api/logs/server/file?${p}`, { cache: "no-store" });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error ?? String(res.status));
        const pg = json as LogPage;
        setPage(pg);
        if (pg.size !== null) setSize(pg.size);
        setError(null);
        atTail.current = end === null;
        requestAnimationFrame(() => {
          const el = boxRef.current;
          if (el) el.scrollTop = end === null ? el.scrollHeight : 0;
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : "failed to read");
      } finally {
        setLoading(false);
      }
    },
    [rel, win],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- (a fetch when the file or the window changes)
    void load(null);
  }, [load]);

  // follow a live, plain file's end
  const followable = !!file && !file.rotated && !file.compression && !file.binary;
  useEffect(() => {
    if (!follow || !followable) return;
    const id = setInterval(() => atTail.current && void load(null), 5000);
    return () => clearInterval(id);
  }, [follow, followable, load]);

  const lines = useMemo(() => {
    if (!page?.content) return null;
    if (!only.trim()) return page.content;
    const needle = only.trim().toLowerCase();
    return page.content
      .split("\n")
      .filter((l) => l.toLowerCase().includes(needle))
      .join("\n");
  }, [page, only]);

  const total = page?.size ?? size;
  const canOlder = !!page && page.start > 0;
  const canNewer = !!page && total !== null && page.end < total;

  return (
    <div className="space-y-2" data-testid="file-viewer">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{rel}</span>
        <Button size="sm" variant="outline" disabled={loading || !canOlder} onClick={() => page && void load(page.start)} data-testid="file-older">
          Older
        </Button>
        <Button size="sm" variant="outline" disabled={loading || !canNewer} onClick={() => page && total !== null && void load(Math.min(total, page.end + Number(win)))}>
          Newer
        </Button>
        <Button size="sm" variant="outline" disabled={loading} onClick={() => void load(null)}>
          {loading && <Loader2 className="animate-spin" aria-hidden />}
          End
        </Button>
        <MiniSelect value={win} items={WINDOWS} onChange={setWin} className="h-8 w-[6.5rem]" />
        <Input value={only} onChange={(e) => setOnly(e.target.value)} placeholder="Only lines with…" className="h-8 w-40" />
        {followable && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Checkbox checked={follow} onCheckedChange={(v) => setFollow(v === true)} />
            Follow
          </label>
        )}
      </div>
      <div ref={boxRef} className="max-h-[60vh] min-h-40 overflow-auto rounded-md border bg-muted/20 p-3">
        {error ? (
          <p className="text-sm text-destructive">Error: {error}</p>
        ) : !page ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : lines ? (
          <pre className="font-mono text-xs leading-relaxed whitespace-pre">{lines}</pre>
        ) : (
          <p className="text-sm text-muted-foreground">{page.note ?? (only.trim() ? "No line on this page has that." : "(empty)")}</p>
        )}
      </div>
      {page && (
        <p className="text-[11px] text-muted-foreground">
          {page.decoded
            ? page.note
            : `Showing ${formatBytes(page.start)}–${formatBytes(page.end)} of ${total !== null ? formatBytes(total) : "?"}${page.compression ? ` (decompressed; ${formatBytes(page.diskSize)} as ${page.compression})` : ""}${page.note && page.content ? ` · ${page.note}` : ""} · written ${formatRelativeTime(new Date(page.mtimeMs))}`}
        </p>
      )}
    </div>
  );
}

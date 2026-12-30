"use client";

// The journal, on the Logs page's Server logs (#971): by unit (the system's, genie's own), by time, by priority and
// by text, newest first, a page at a time (GET /api/logs/server/journal); its size by owner; the units that wrote
// the most in the last 24 hours, on demand.

import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BASE_PATH } from "@/lib/config";
import { formatBytes, formatDateTime } from "@/lib/format";
import type { JournalEntry } from "@/lib/server-logs-core";
import type { JournalOwner, TopUnits } from "@/lib/server-logs";

export function MiniSelect({ id, value, onChange, items, className }: { id?: string; value: string; onChange: (v: string) => void; items: Record<string, string>; className?: string }) {
  return (
    <Select value={value} items={items} onValueChange={(v) => v !== null && onChange(String(v))}>
      <SelectTrigger id={id} size="sm" className={className ?? "h-8 w-full"}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(items).map(([v, label]) => (
          <SelectItem key={v} value={v}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const SCOPES = { all: "Everything", system: "A system unit", user: "One of genie's units" };
const RANGES: Record<string, string> = { "900": "Last 15 minutes", "3600": "Last hour", "86400": "Last 24 hours", "604800": "Last 7 days", any: "Any time", custom: "Between…" };
const PRIORITIES: Record<string, string> = { any: "Any priority", "4": "Warnings and worse", "3": "Errors and worse" };
const PRIORITY_NAMES = ["emerg", "alert", "crit", "err", "warning", "notice", "info", "debug"];

function priorityClass(p: number | null): string {
  if (p === null) return "text-muted-foreground";
  if (p <= 3) return "bg-destructive/10 text-destructive";
  if (p === 4) return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
  if (p === 7) return "text-muted-foreground/70";
  return "text-muted-foreground";
}

const shortTime = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

type Page = { entries: JournalEntry[]; nextCursor: string | null; more: boolean; timedOut: boolean; error: string | null };

export function ServerJournal({
  owners,
  bytes,
  files,
  limit,
  atFloor,
  floorDays,
  canTrim,
  onTrim,
}: {
  owners: JournalOwner[];
  bytes: number;
  files: number;
  limit: { max: string; used: string; at: number } | null;
  atFloor: { files: number; bytes: number };
  floorDays: number;
  canTrim: boolean;
  onTrim: () => void;
}) {
  const [scope, setScope] = useState<"all" | "system" | "user">("all");
  const [unit, setUnit] = useState("");
  const [range, setRange] = useState("3600");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [priority, setPriority] = useState("any");
  const [text, setText] = useState("");
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [units, setUnits] = useState<{ system: string[]; user: string[] } | null>(null);
  const [top, setTop] = useState<TopUnits | null>(null);
  const [topBusy, setTopBusy] = useState(false);
  const seq = useRef(0);
  // (an older page continues the query shown, not one being edited)
  const shownQuery = useRef("");

  const query = useCallback(
    (cursor: string | null) => {
      const p = new URLSearchParams({ scope });
      if (unit.trim() && scope !== "all") p.set("unit", unit.trim());
      const now = Math.floor(Date.now() / 1000);
      if (range === "custom") {
        if (since) p.set("since", String(Math.floor(new Date(since).getTime() / 1000)));
        if (until) p.set("until", String(Math.floor(new Date(until).getTime() / 1000)));
      } else if (range !== "any") {
        p.set("since", String(now - Number(range)));
      }
      if (priority !== "any") p.set("priority", priority);
      if (text.trim()) p.set("q", text.trim());
      if (cursor) p.set("cursor", cursor);
      return p;
    },
    [scope, unit, range, since, until, priority, text],
  );


  const load = useCallback(
    async (cursor: string | null) => {
      const mine = ++seq.current;
      setLoading(true);
      setError(null);
      try {
        let p: URLSearchParams;
        if (cursor) {
          p = new URLSearchParams(shownQuery.current);
          p.set("cursor", cursor);
        } else {
          p = query(null);
          shownQuery.current = p.toString();
        }
        const res = await fetch(`${BASE_PATH}/api/logs/server/journal?${p}`, { cache: "no-store" });
        const json = (await res.json().catch(() => ({}))) as Page & { error?: string };
        if (mine !== seq.current) return;
        if (!res.ok && !json.entries) throw new Error(json.error ?? String(res.status));
        setPage(json);
        setEntries((prev) => (cursor ? [...prev, ...json.entries] : json.entries));
        if (json.error) setError(json.error);
      } catch (e) {
        if (mine !== seq.current) return;
        setError(e instanceof Error ? e.message : "failed");
        if (!cursor) setEntries([]);
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [query],
  );

  // a new query when a choice changes (the text and the unit on Enter or Show)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- (the journal is asked again: an outside system)
    void load(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, range, priority]);

  async function loadUnits() {
    if (units) return;
    const res = await fetch(`${BASE_PATH}/api/logs/server/journal/units`, { cache: "no-store" }).catch(() => null);
    if (res?.ok) setUnits(await res.json());
  }

  async function countTop(fresh: boolean) {
    setTopBusy(true);
    try {
      const res = await fetch(`${BASE_PATH}/api/logs/server/journal/units?top=1${fresh ? "&fresh=1" : ""}`, { cache: "no-store" });
      if (res.ok) setTop(((await res.json()) as { top: TopUnits }).top);
    } finally {
      setTopBusy(false);
    }
  }

  const unitList = scope === "user" ? units?.user : scope === "system" ? units?.system : undefined;

  return (
    <div className="space-y-4">
      <section className="grid gap-3 lg:grid-cols-[1fr_1fr]">
        <div className="rounded-md border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-medium">
              The journal: {formatBytes(bytes)} in {files} files
            </h3>
            <Button size="sm" variant="outline" disabled={!canTrim} onClick={onTrim} title={canTrim ? undefined : "trimming is unavailable: see above"} data-testid="journal-trim">
              Remove old journal files…
            </Button>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {limit ? `journald's limit: ${limit.max} (it said "${limit.used} used, max ${limit.max}" on ${formatDateTime(new Date(limit.at))}; its settings aren't changed here). ` : "journald's limit: not known. "}
            {atFloor.files > 0
              ? `${atFloor.files} archived file${atFloor.files === 1 ? "" : "s"} (${formatBytes(atFloor.bytes)}) were last written more than ${floorDays} days ago.`
              : `No archived file is older than ${floorDays} days.`}
          </p>
          <table className="mt-2 w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 font-normal">Whose</th>
                <th className="py-1 text-right font-normal">Size</th>
                <th className="hidden py-1 text-right font-normal sm:table-cell">Files</th>
                <th className="py-1 text-right font-normal">Over {floorDays} days</th>
                <th className="hidden py-1 text-right font-normal sm:table-cell">Oldest</th>
              </tr>
            </thead>
            <tbody>
              {owners.map((o) => (
                <tr key={o.owner} className="border-t">
                  <td className="py-1">{o.owner === "system" ? "the system" : o.name === o.owner ? o.owner : `${o.name}'s units`}</td>
                  <td className="py-1 text-right tabular-nums">{formatBytes(o.bytes)}</td>
                  <td className="hidden py-1 text-right tabular-nums sm:table-cell">{o.files}</td>
                  <td className="py-1 text-right tabular-nums">{o.pastFloor ? `${formatBytes(o.pastFloorBytes)} (${o.pastFloor})` : "—"}</td>
                  <td className="hidden py-1 text-right sm:table-cell">{o.oldestMs ? new Date(o.oldestMs).toLocaleDateString() : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="rounded-md border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-medium">Who writes the most</h3>
            <Button size="sm" variant="outline" disabled={topBusy} onClick={() => void countTop(!!top)} data-testid="journal-top">
              {topBusy && <Loader2 className="animate-spin" aria-hidden />}
              {top ? "Count again" : "Count the last 24 hours"}
            </Button>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            The journal&apos;s files aren&apos;t kept per unit, so their size on disk can&apos;t be had per unit cheaply: this counts the lines and message
            bytes each unit wrote in the last 24 hours (a few seconds).
          </p>
          {top && (
            <table className="mt-2 w-full text-xs" data-testid="journal-top-table">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-1 font-normal">Unit</th>
                  <th className="py-1 text-right font-normal">Lines</th>
                  <th className="py-1 text-right font-normal">Text</th>
                </tr>
              </thead>
              <tbody>
                {top.units.slice(0, 10).map((u) => (
                  <tr key={u.unit} className="border-t">
                    <td className="max-w-0 truncate py-1 font-mono" title={u.unit}>
                      {u.unit}
                    </td>
                    <td className="py-1 text-right tabular-nums">{u.lines.toLocaleString()}</td>
                    <td className="py-1 text-right tabular-nums">{formatBytes(u.bytes)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={3} className="pt-1 text-muted-foreground">
                    {top.entries.toLocaleString()} entries since {formatDateTime(new Date(top.since))}
                    {top.timedOut ? " (stopped after a minute: a partial count)" : ""}
                  </td>
                </tr>
              </tfoot>
            </table>
          )}
        </div>
      </section>

      <form
        className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[11rem_minmax(12rem,1fr)_11rem_10rem_minmax(10rem,1fr)_auto] lg:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          void load(null);
        }}
      >
        <div className="space-y-1">
          <Label htmlFor="j-scope" className="text-xs text-muted-foreground">
            Source
          </Label>
          <MiniSelect id="j-scope" value={scope} items={SCOPES} onChange={(v) => setScope(v as typeof scope)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="j-unit" className="text-xs text-muted-foreground">
            Unit
          </Label>
          <Input
            id="j-unit"
            className="h-8 font-mono text-xs"
            value={unit}
            disabled={scope === "all"}
            onFocus={() => void loadUnits()}
            onChange={(e) => setUnit(e.target.value)}
            placeholder={scope === "all" ? "choose a source first" : scope === "user" ? "e.g. tmux-spawn-….scope" : "e.g. nginx.service"}
            list="j-units"
            autoComplete="off"
          />
          <datalist id="j-units">
            {(unitList ?? []).map((u) => (
              <option key={u} value={u} />
            ))}
          </datalist>
        </div>
        <div className="space-y-1">
          <Label htmlFor="j-range" className="text-xs text-muted-foreground">
            When
          </Label>
          <MiniSelect id="j-range" value={range} items={RANGES} onChange={setRange} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="j-prio" className="text-xs text-muted-foreground">
            Priority
          </Label>
          <MiniSelect id="j-prio" value={priority} items={PRIORITIES} onChange={setPriority} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="j-text" className="text-xs text-muted-foreground">
            Text
          </Label>
          <Input id="j-text" className="h-8" value={text} onChange={(e) => setText(e.target.value)} placeholder="in the message (any case)" />
        </div>
        <Button type="submit" size="sm" className="h-8" disabled={loading} data-testid="journal-show">
          {loading && <Loader2 className="animate-spin" aria-hidden />}
          Show
        </Button>
        {range === "custom" && (
          <div className="flex flex-wrap items-end gap-2 sm:col-span-2 lg:col-span-6">
            <div className="space-y-1">
              <Label htmlFor="j-since" className="text-xs text-muted-foreground">
                From
              </Label>
              <Input id="j-since" type="datetime-local" className="h-8" value={since} onChange={(e) => setSince(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="j-until" className="text-xs text-muted-foreground">
                To
              </Label>
              <Input id="j-until" type="datetime-local" className="h-8" value={until} onChange={(e) => setUntil(e.target.value)} />
            </div>
          </div>
        )}
      </form>

      <div className="rounded-md border" data-testid="journal-entries">
        {error && <p className="border-b p-3 text-sm text-destructive">Error: {error}</p>}
        {entries.length === 0 ? (
          <p className="p-3 text-sm text-muted-foreground">{loading ? "Loading…" : error ? "" : "No entries for this choice."}</p>
        ) : (
          <ol className="max-h-[65vh] divide-y overflow-auto font-mono text-xs">
            {entries.map((e) => (
              <li key={e.cursor} className="grid gap-x-3 px-3 py-1.5 sm:grid-cols-[9.5rem_4.5rem_minmax(0,14rem)_1fr]">
                <time className="text-muted-foreground tabular-nums" dateTime={new Date(e.at).toISOString()}>
                  {shortTime(e.at)}
                </time>
                <span className={`hidden w-fit rounded px-1 sm:inline ${priorityClass(e.priority)}`}>{e.priority === null ? "" : PRIORITY_NAMES[e.priority]}</span>
                <span className="truncate text-muted-foreground" title={`${e.user ? "genie's unit " : ""}${e.source}${e.pid ? ` [${e.pid}]` : ""}`}>
                  <span className={`mr-1 rounded px-1 sm:hidden ${priorityClass(e.priority)}`}>{e.priority === null ? "" : PRIORITY_NAMES[e.priority]}</span>
                  {e.source}
                </span>
                <span className="break-words whitespace-pre-wrap">{e.message}</span>
              </li>
            ))}
          </ol>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-[11px] text-muted-foreground">
          <span>
            {entries.length} entr{entries.length === 1 ? "y" : "ies"}, newest first
            {page?.timedOut ? " · the journal took too long: narrow the search" : ""}
          </span>
          {page?.more && (
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void load(page.nextCursor)} data-testid="journal-older">
              Older
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

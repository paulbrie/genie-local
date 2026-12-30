"use client";

// The Logs page's Server logs (#971): what the server's logs take (the disk, the journal, /var/log, the project
// apps' run logs), reading any of them, and trimming them safely through the root helper ft-logs-trim: a dry run,
// your confirmation, the run, its record. GET /api/logs/server for all of it at once.

import { AlertTriangle, Check, Copy, FlaskConical, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { ServerFiles } from "@/components/logs/server-files";
import { ServerJournal } from "@/components/logs/server-journal";
import { TrimDialog, type TrimAsk } from "@/components/logs/trim-dialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BASE_PATH } from "@/lib/config";
import { formatBytes, formatDateTime, formatRelativeTime } from "@/lib/format";
import type { HelperStatus, TrimRecord } from "@/lib/logs-trim";
import { whoOf } from "@/lib/server-logs-core";
import type { DiskUse, JournalOwner, JournaldLimit, VarLogListing } from "@/lib/server-logs";

type Summary = {
  now: number;
  root: string;
  test: boolean;
  floorDays: number;
  truncateMin: number;
  truncateAllow: string[];
  disk: DiskUse | null;
  journal: { bytes: number; files: number; owners: JournalOwner[]; limit: JournaldLimit | null; atFloor: { files: number; bytes: number } };
  varlog: VarLogListing;
  apps: { dir: string; files: number; bytes: number; largest: { name: string; bytes: number }[] };
  helper: HelperStatus;
  history: TrimRecord[];
};

export function ServerLogs({ onAppLogs }: { onAppLogs?: () => void }) {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState("journal");
  const [ask, setAsk] = useState<TrimAsk | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${BASE_PATH}/api/logs/server`, { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? String(res.status));
      setData(json as Summary);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "failed");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- (a fetch on mount: its state is set once it answers)
    void load();
  }, [load]);

  if (error && !data) return <p className="text-sm text-destructive">Couldn&apos;t read the server&apos;s logs: {error}</p>;
  if (!data) return <p className="text-sm text-muted-foreground">Reading the server&apos;s logs…</p>;

  const canTrim = data.helper.state === "ready" || data.helper.state === "test";
  const varlogRemovable = data.varlog.groups.flatMap((g) => g.files.filter((f) => f.deletable)).reduce((s, f) => s + f.bytes, 0);
  const varlogEmptiable = data.varlog.groups.flatMap((g) => g.files.filter((f) => f.truncatable)).reduce((s, f) => s + f.bytes, 0);

  return (
    <div className="space-y-4" data-testid="server-logs">
      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Card title={`The disk (${data.root === "/var/log" ? "/" : data.root})`}>
          {data.disk ? (
            <>
              <p className="text-lg font-semibold tabular-nums">{data.disk.usedPct}% used</p>
              <div className="mt-1 h-1.5 overflow-hidden rounded bg-muted" aria-hidden>
                <div className={`h-full ${data.disk.usedPct >= 90 ? "bg-destructive" : data.disk.usedPct >= 80 ? "bg-amber-500" : "bg-primary/70"}`} style={{ width: `${data.disk.usedPct}%` }} />
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {formatBytes(data.disk.free)} free of {formatBytes(data.disk.total)}
              </p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">Not known.</p>
          )}
        </Card>
        <Card title="The journal">
          <p className="text-lg font-semibold tabular-nums">{formatBytes(data.journal.bytes)}</p>
          <p className="text-xs text-muted-foreground">
            {data.journal.files} files{data.journal.limit ? ` · journald's limit ${data.journal.limit.max}` : ""}
            {data.journal.atFloor.bytes > 0 ? ` · ${formatBytes(data.journal.atFloor.bytes)} older than ${data.floorDays} days` : ""}
          </p>
        </Card>
        <Card title="Files in /var/log">
          <p className="text-lg font-semibold tabular-nums">{formatBytes(data.varlog.bytes)}</p>
          <p className="text-xs text-muted-foreground">
            {data.varlog.files} files, the journal apart
            {varlogRemovable > 0 ? ` · ${formatBytes(varlogRemovable)} removable` : ""}
            {varlogEmptiable > 0 ? ` · ${formatBytes(varlogEmptiable)} could be emptied` : ""}
          </p>
        </Card>
        <Card title="The project apps' run logs">
          <p className="text-lg font-semibold tabular-nums">{formatBytes(data.apps.bytes)}</p>
          <p className="text-xs text-muted-foreground">
            {data.apps.files} files in <code className="font-mono">{data.apps.dir}</code>
            {onAppLogs && (
              <>
                {" · "}
                <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={onAppLogs}>
                  read them in App logs
                </button>
              </>
            )}
          </p>
        </Card>
      </section>

      <HelperBanner helper={data.helper} floorDays={data.floorDays} test={data.test} />

      <Tabs value={view} onValueChange={(v) => setView(String(v))}>
        <TabsList>
          <TabsTrigger value="journal">Journal</TabsTrigger>
          <TabsTrigger value="files">Files in /var/log</TabsTrigger>
          <TabsTrigger value="trims">Trims{data.history.length ? ` (${data.history.length})` : ""}</TabsTrigger>
        </TabsList>
        <TabsContent value="journal" className="pt-3">
          <ServerJournal
            owners={data.journal.owners}
            bytes={data.journal.bytes}
            files={data.journal.files}
            limit={data.journal.limit}
            atFloor={data.journal.atFloor}
            floorDays={data.floorDays}
            canTrim={canTrim}
            onTrim={() => setAsk({ action: "journal-vacuum" })}
          />
        </TabsContent>
        <TabsContent value="files" className="pt-3">
          <ServerFiles listing={data.varlog} floorDays={data.floorDays} truncateMin={data.truncateMin} canTrim={canTrim} onTrim={setAsk} />
        </TabsContent>
        <TabsContent value="trims" className="pt-3">
          <TrimHistory history={data.history} root={data.root} />
        </TabsContent>
      </Tabs>

      {ask && (
        <TrimDialog
          ask={ask}
          root={data.helper.root}
          floorDays={data.floorDays}
          journalLimit={data.journal.limit?.max ?? null}
          install={data.helper.install}
          onClose={() => setAsk(null)}
          onDone={() => void load()}
        />
      )}
    </div>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-md border p-3">
      <h3 className="text-xs font-medium break-all text-muted-foreground">{title}</h3>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="xs"
      variant="outline"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          /* no clipboard (an http page): the command is there to select */
        }
      }}
      aria-label="Copy the command"
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

function HelperBanner({ helper, floorDays, test }: { helper: HelperStatus; floorDays: number; test: boolean }) {
  if (helper.state === "ready" || helper.state === "test") {
    return (
      <div className="space-y-1 rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground" data-testid="helper-ready">
        <p className="flex items-start gap-2">
          {test ? <FlaskConical className="mt-0.5 size-3.5 shrink-0" aria-hidden /> : <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />}
          <span>
            {test ? (
              <>
                <strong className="text-foreground">Test instance:</strong> trims run this admin&apos;s own copy of the helper, as genie and without sudo, on{" "}
                <code className="font-mono">{helper.root}</code>, a stand-in for /var/log. The journal&apos;s entries are the real journal&apos;s.{" "}
              </>
            ) : (
              <>Trims go through the root helper <code className="font-mono">{helper.helper}</code> (v{helper.version}) and nothing else. </>
            )}
            A dry run first, then your confirmation; every run is on the Trims tab. The last {floorDays} days of the journal and of every rotated log
            (auth.log&apos;s too) are never removed; auth.log, wtmp, btmp and lastlog are never emptied.
          </span>
        </p>
        {helper.floorDiffers && (
          <p className="flex items-start gap-2 text-amber-700 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            The installed helper keeps {helper.floorDays} days, this admin {floorDays}: the stricter of the two holds.
          </p>
        )}
        {helper.differs && !helper.floorDiffers && (
          <p>
            The installed helper isn&apos;t this admin&apos;s copy (another version). It works; to bring this one: <code className="font-mono break-all">{helper.install}</code>
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm" role="status" data-testid="helper-missing">
      <p className="flex items-start gap-2 font-medium">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        Trimming is unavailable: {helper.why ?? "the root helper isn't installed"}.
      </p>
      <p className="text-xs text-muted-foreground">
        Reading works without it. To trim from here, run this once, as root, on the server. It checks the admin&apos;s sudoers file with visudo, then
        installs the helper (root&apos;s, mode 0755) and that file, which lets genie run this one helper with sudo and nothing else:
      </p>
      <div className="flex items-start gap-2">
        <pre className="min-w-0 flex-1 overflow-x-auto rounded border bg-background px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-all" data-testid="helper-install">
          {helper.install}
        </pre>
        <CopyButton text={helper.install} />
      </div>
      <p className="text-xs text-muted-foreground">
        To take it back: <code className="font-mono">{helper.remove}</code> (the sudoers line then names a file that isn&apos;t there, which is harmless).
      </p>
    </div>
  );
}

function describe(r: TrimRecord, root: string): string {
  const rel = (p: string) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);
  if (r.action === "journal-vacuum") {
    const a = r.args as { keepDays?: number | null; maxSize?: string | null };
    return `Old journal files${a.keepDays ? `, keeping ${a.keepDays} days` : ""}${a.maxSize ? `, under ${a.maxSize}` : ""}`;
  }
  if (r.action === "truncate") return `Emptied ${rel(String((r.args as { path?: string }).path ?? "?"))}`;
  const paths = ((r.args as { paths?: string[] }).paths ?? []).map(rel);
  return `Rotated logs: ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`;
}

function TrimHistory({ history, root }: { history: TrimRecord[]; root: string }) {
  if (history.length === 0) return <p className="text-sm text-muted-foreground">No trim yet. Each one is recorded here: who, when, what, and what it freed.</p>;
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-xs" data-testid="trim-history">
        <thead className="bg-muted/40 text-left text-muted-foreground">
          <tr>
            <th className="px-2 py-1.5 font-normal">When</th>
            <th className="px-2 py-1.5 font-normal">Who</th>
            <th className="px-2 py-1.5 font-normal">What</th>
            <th className="px-2 py-1.5 text-right font-normal">Freed</th>
            <th className="px-2 py-1.5 font-normal">Result</th>
          </tr>
        </thead>
        <tbody>
          {history.map((r, i) => (
            <tr key={`${r.at}-${i}`} className="border-t align-top">
              <td className="px-2 py-1.5 whitespace-nowrap" title={formatDateTime(r.at)}>
                {formatRelativeTime(r.at)}
              </td>
              <td className="px-2 py-1.5">{whoOf(r.by)}</td>
              <td className="px-2 py-1.5 break-words">
                {describe(r, root)}
                {r.test && <span className="ml-1 rounded bg-muted px-1 text-[10px] text-muted-foreground">test tree</span>}
              </td>
              <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap">
                {formatBytes(r.freed)} · {r.files} file{r.files === 1 ? "" : "s"}
              </td>
              <td className={`px-2 py-1.5 ${r.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{r.ok ? "done" : (r.error ?? "failed")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

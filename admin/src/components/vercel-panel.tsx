"use client";

import { ExternalLink, KeyRound, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BASE_PATH } from "@/lib/config";
import { cn } from "@/lib/utils";

type Link = { hasToken: true; tokenHint: string; teamId: string | null; projectId: string | null; projectName: string | null; updatedAt: string };
/** `user` is null for a team's own token (no personal account behind it) */
type Scopes = { user: { username: string; email: string | null; defaultTeamId: string | null } | null; teams: { id: string; slug: string; name: string }[] };
type VProject = { id: string; name: string; framework: string | null; repo: string | null; matches: boolean };
type Deployment = {
  id: string; url: string | null; state: string; target: string; created: number; buildMs: number | null;
  creator: string | null; branch: string | null; commit: string | null; message: string | null; inspectorUrl: string | null;
};
type BuildLine = { at: number | null; type: string; text: string };
type RuntimeLine = { at: number | null; level: string; source: string | null; text: string; method: string | null; path: string | null; status: number | null };

const STATE: Record<string, string> = {
  READY: "bg-emerald-500", ERROR: "bg-red-500", CANCELED: "bg-zinc-400",
  BUILDING: "bg-amber-500", INITIALIZING: "bg-amber-500", QUEUED: "bg-amber-500",
};
const busyState = (s: string) => ["BUILDING", "INITIALIZING", "QUEUED"].includes(s);

function ago(ms: number) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const time = (ms: number | null) => (ms ? new Date(ms).toLocaleTimeString() : "");

/** A project's Vercel tab: its token, the Vercel project it shows, deployments, build and runtime logs. */
export function VercelPanel({ slug, initial }: { slug: string; initial: Link | null }) {
  // (slug: for the issues' ticket links)
  const api = `${BASE_PATH}/api/projects/${encodeURIComponent(slug)}/vercel`;
  const get = useCallback(async <T,>(q: Record<string, string>): Promise<T> => {
    const r = await fetch(`${api}?${new URLSearchParams(q)}`, { cache: "no-store" });
    const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
    return j as T;
  }, [api]);
  const put = async (body: Record<string, unknown>) => {
    const r = await fetch(api, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
    return j.link as Link;
  };

  const [link, setLink] = useState<Link | null>(initial);
  const [editingToken, setEditingToken] = useState(!initial);
  const [picking, setPicking] = useState(!!initial && !initial.projectId);

  if (!link || editingToken) {
    return <TokenForm hasToken={!!link} onCancel={link ? () => setEditingToken(false) : undefined} onSave={async (token) => {
      const l = await put({ token });
      setLink(l);
      setEditingToken(false);
      setPicking(!l.projectId);
      toast.success("Vercel accepted the token");
    }} />;
  }
  if (picking || !link.projectId) {
    return <ProjectPicker get={get} link={link} saveTeam={async (teamId) => { await put({ teamId }); }} onCancel={link.projectId ? () => setPicking(false) : undefined} onPick={async (teamId, p) => {
      setLink(await put({ teamId, projectId: p.id, projectName: p.name }));
      setPicking(false);
    }} />;
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{link.projectName}</span>
        <span className="text-muted-foreground">on Vercel · token …{link.tokenHint}</span>
        <div className="ml-auto flex gap-1.5">
          <Button size="sm" variant="outline" onClick={() => setPicking(true)}>Change project</Button>
          <Button size="sm" variant="outline" onClick={() => setEditingToken(true)}><KeyRound className="size-3.5" /> Replace token</Button>
          <Button size="sm" variant="ghost" onClick={async () => {
            if (!confirm("Forget this project's Vercel token and link?")) return;
            await fetch(api, { method: "DELETE" });
            setLink(null);
            setEditingToken(true);
          }}>Remove</Button>
        </div>
      </div>
      <ProductionIssues get={get} api={api} slug={slug} />
      <Deployments get={get} api={api} />
    </div>
  );
}

function TokenForm({ hasToken, onSave, onCancel }: { hasToken: boolean; onSave: (token: string) => Promise<void>; onCancel?: () => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form className="max-w-xl space-y-3" onSubmit={async (e) => {
      e.preventDefault();
      setBusy(true);
      try {
        await onSave(token);
      } catch (err) {
        toast.error((err as Error).message);
      } finally {
        setBusy(false);
      }
    }}>
      <div className="space-y-1.5">
        <Label htmlFor="vercel-token">Vercel token</Label>
        <Input id="vercel-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} autoFocus
          placeholder={hasToken ? "a new token to replace the saved one" : "from vercel.com/account/tokens"} className="font-mono text-xs" />
        <p className="text-xs text-muted-foreground">
          Make one at <a className="underline" href="https://vercel.com/account/tokens" target="_blank" rel="noreferrer">vercel.com/account/tokens</a>,
          scoped to the team the project is in. It&apos;s checked with Vercel, stored encrypted, and only ever sent to Vercel.
        </p>
      </div>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !token.trim()}>{busy ? "Checking…" : "Save"}</Button>
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>}
      </div>
    </form>
  );
}

function ProjectPicker({ get, link, saveTeam, onPick, onCancel }: {
  get: <T>(q: Record<string, string>) => Promise<T>;
  link: Link;
  /** the projects listed are the saved team's: a team picked here is saved first */
  saveTeam: (teamId: string | null) => Promise<void>;
  onPick: (teamId: string | null, p: VProject) => Promise<void>;
  onCancel?: () => void;
}) {
  const [scopes, setScopes] = useState<Scopes | null>(null);
  const [team, setTeam] = useState<string | null>(link.teamId);
  const [projects, setProjects] = useState<VProject[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    get<Scopes>({ op: "scopes" }).then((s) => {
      setScopes(s);
      // (no team picked yet: the account's default team, else the only team, else the personal account)
      setTeam((t) => t ?? s.user?.defaultTeamId ?? (s.teams.length === 1 || !s.user ? (s.teams[0]?.id ?? null) : null));
    }, (e) => setError((e as Error).message));
  }, [get]);

  // (the list is per scope: the server reads the team from the saved link, so a team change is saved first)
  const [scopeSaved, setScopeSaved] = useState(link.teamId);
  useEffect(() => {
    if (!scopes) return;
    let live = true;
    const load = async () => {
      setProjects(null);
      setError(null);
      try {
        if (team !== scopeSaved) {
          await saveTeam(team);
          setScopeSaved(team);
        }
        const r = await get<{ projects: VProject[] }>({ op: "projects" });
        if (live) setProjects(r.projects.sort((a, b) => Number(b.matches) - Number(a.matches) || a.name.localeCompare(b.name)));
      } catch (e) {
        if (live) setError((e as Error).message);
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [scopes, team, scopeSaved, get, saveTeam]);

  return (
    <div className="max-w-2xl space-y-3">
      <div className="text-sm">
        Which Vercel project is this?{" "}
        {scopes && <span className="text-muted-foreground">({scopes.user ? `token of ${scopes.user.username}` : "a team token"})</span>}
      </div>
      {scopes && (
        <div className="flex flex-wrap gap-1.5">
          {scopes.user && <Button size="sm" variant={team === null ? "secondary" : "outline"} onClick={() => setTeam(null)}>{scopes.user.username} (personal)</Button>}
          {scopes.teams.map((t) => (
            <Button key={t.id} size="sm" variant={team === t.id ? "secondary" : "outline"} onClick={() => setTeam(t.id)}>{t.name}</Button>
          ))}
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!projects && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
      {projects && projects.length === 0 && <p className="text-sm text-muted-foreground">No projects in this scope.</p>}
      {projects && (
        <div className="divide-y rounded-lg border">
          {projects.map((p) => (
            <button key={p.id} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted/50" onClick={() => onPick(team, p).catch((e) => toast.error((e as Error).message))}>
              <span className="font-medium">{p.name}</span>
              {p.repo && <span className="font-mono text-xs text-muted-foreground">{p.repo}</span>}
              {p.matches && <Badge variant="secondary">this repo</Badge>}
              <span className="ml-auto text-xs text-muted-foreground">{p.framework ?? ""}</span>
            </button>
          ))}
        </div>
      )}
      {onCancel && <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>}
    </div>
  );
}

const PAGE_SIZES = [5, 10, 25] as const;
const SIZE_KEY = "admin:vercel:page-size";

function Deployments({ get, api }: { get: <T>(q: Record<string, string>) => Promise<T>; api: string }) {
  const [list, setList] = useState<Deployment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [size, setSize] = useState<number>(() => {
    try {
      const n = Number(localStorage.getItem(SIZE_KEY));
      return (PAGE_SIZES as readonly number[]).includes(n) ? n : 5;
    } catch {
      return 5;
    }
  });
  // (pages by cursor: cursors[i] is page i's `until`; the first page has none)
  const [cursors, setCursors] = useState<(number | null)[]>([null]);
  const [page, setPage] = useState(0);
  const [next, setNext] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const until = cursors[page];
      const r = await get<{ deployments: Deployment[]; next: number | null }>({ op: "deployments", limit: String(size), ...(until ? { until: String(until) } : {}) });
      setList(r.deployments);
      setNext(r.next);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [get, size, cursors, page]);

  const pickSize = (n: number) => {
    setSize(n);
    setCursors([null]);
    setPage(0);
    try {
      localStorage.setItem(SIZE_KEY, String(n));
    } catch {
      /* not remembered */
    }
  };
  const older = () => {
    if (next == null) return;
    setCursors((c) => [...c.slice(0, page + 1), next]);
    setPage((p) => p + 1);
  };

  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load]);
  // (while one builds, look again every 10 s: on the first page, where new ones show)
  const building = page === 0 && !!list?.some((d) => busyState(d.state));
  useEffect(() => {
    if (!building) return;
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [building, load]);

  const shown = list?.find((d) => d.id === open) ?? null;
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium text-muted-foreground">Deployments</h2>
        <Button size="sm" variant="ghost" className="h-7" onClick={load} disabled={loading} title="Refresh">
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
        </Button>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!list && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
      {list && list.length === 0 && <p className="text-sm text-muted-foreground">{page === 0 ? "No deployments yet." : "No older deployments."}</p>}
      {list && list.length > 0 && (
        <div className="divide-y rounded-lg border text-sm">
          {list.map((d) => (
            <button key={d.id} onClick={() => setOpen(open === d.id ? null : d.id)}
              className={cn("flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/50", open === d.id && "bg-muted/50")}>
              <span className={cn("size-2 shrink-0 rounded-full", STATE[d.state] ?? "bg-zinc-400", busyState(d.state) && "animate-pulse")} title={d.state} />
              <span className="w-20 shrink-0 text-xs text-muted-foreground">{d.state.toLowerCase()}</span>
              {d.target === "production" ? <Badge>production</Badge> : <Badge variant="outline">preview</Badge>}
              <span className="min-w-0 flex-1 truncate">
                {d.message ?? d.url ?? d.id}
                {d.branch && <span className="ml-2 font-mono text-xs text-muted-foreground">{d.branch}{d.commit ? ` · ${d.commit}` : ""}</span>}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {d.buildMs ? `${Math.round(d.buildMs / 1000)}s · ` : ""}{ago(d.created)}{d.creator ? ` · ${d.creator}` : ""}
              </span>
            </button>
          ))}
        </div>
      )}
      {list && (page > 0 || next != null || list.length > 0) && (
        <div className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">Per page</span>
          {PAGE_SIZES.map((n) => (
            <Button key={n} size="sm" variant={size === n ? "secondary" : "ghost"} className="h-7 px-2" onClick={() => pickSize(n)}>{n}</Button>
          ))}
          <span className="ml-auto text-muted-foreground">page {page + 1}</span>
          <Button size="sm" variant="outline" className="h-7" disabled={page === 0 || loading} onClick={() => setPage((p) => p - 1)}>← Newer</Button>
          <Button size="sm" variant="outline" className="h-7" disabled={next == null || loading} onClick={older}>Older →</Button>
        </div>
      )}
      {shown && <Logs key={shown.id} d={shown} get={get} api={api} />}
    </div>
  );
}

function Logs({ d, get, api }: { d: Deployment; get: <T>(q: Record<string, string>) => Promise<T>; api: string }) {
  const [tab, setTab] = useState<"build" | "runtime">("build");
  const [build, setBuild] = useState<BuildLine[] | null>(null);
  const [runtime, setRuntime] = useState<RuntimeLine[]>([]);
  const [live, setLive] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setBuild((await get<{ lines: BuildLine[] }>({ op: "build", deployment: d.id })).lines);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [get, d.id]);

  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load]);

  // Runtime logs are a live feed (Vercel sends what happens while it's open): listen while the tab shows them.
  useEffect(() => {
    if (tab !== "runtime") return;
    const ctl = new AbortController();
    (async () => {
      setError(null);
      setConnecting(true);
      try {
        const res = await fetch(`${api}?${new URLSearchParams({ op: "runtime", deployment: d.id })}`, { signal: ctl.signal, cache: "no-store" });
        if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
        setConnecting(false);
        setLive(true);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const parts = buf.split("\n");
          buf = parts.pop() ?? "";
          const fresh = parts.filter(Boolean).flatMap((l) => {
            try {
              return [JSON.parse(l) as RuntimeLine];
            } catch {
              return [];
            }
          });
          if (fresh.length) setRuntime((r) => [...r, ...fresh].slice(-1000));
        }
      } catch (e) {
        if ((e as Error).name !== "AbortError") setError((e as Error).message);
      } finally {
        setConnecting(false);
        setLive(false);
      }
    })();
    return () => ctl.abort();
  }, [tab, api, d.id]);
  // (a build still running: its log grows)
  useEffect(() => {
    if (tab !== "build" || !busyState(d.state)) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [tab, d.state, load]);

  return (
    <div className="rounded-lg border">
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 text-sm">
        <Button size="sm" variant={tab === "build" ? "secondary" : "ghost"} onClick={() => { setTab("build"); load(); }}>Build logs</Button>
        <Button size="sm" variant={tab === "runtime" ? "secondary" : "ghost"} onClick={() => setTab("runtime")}>Runtime logs</Button>
        {tab === "build" && loading && <span className="text-xs text-muted-foreground">Loading…</span>}
        {tab === "runtime" && connecting && <span className="text-xs text-muted-foreground">Connecting… (Vercel can take up to 30 s to start)</span>}
        {tab === "runtime" && live && (
          <span className="flex items-center gap-1.5 text-xs text-emerald-600">
            <span className="size-2 animate-pulse rounded-full bg-emerald-500" /> Live
          </span>
        )}
        {tab === "runtime" && runtime.length > 0 && (
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setRuntime([])}>Clear</Button>
        )}
        <div className="ml-auto flex items-center gap-3 text-xs">
          {d.url && <a href={d.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">{d.url.replace("https://", "")} <ExternalLink className="size-3" /></a>}
          {d.inspectorUrl && <a href={d.inspectorUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">On Vercel <ExternalLink className="size-3" /></a>}
        </div>
      </div>
      {error && <p className="px-3 py-2 text-sm text-destructive">{error}</p>}
      <pre className="max-h-[32rem] overflow-auto p-3 font-mono text-xs leading-relaxed">
        {tab === "build" &&
          (build === null ? "" : build.length === 0 ? "(no build output)" : build.map((l, i) => (
            <div key={i} className={cn(l.type === "stderr" && "text-red-600 dark:text-red-400", l.type === "command" && "text-muted-foreground")}>
              <span className="text-muted-foreground">{time(l.at)} </span>{l.text}
            </div>
          )))}
        {tab === "runtime" &&
          (runtime.length === 0
            ? live
              ? "Listening: requests that run the site's code, and what it prints, show here as they happen (Vercel sends nothing from before, and pages served from its cache aren't logged)."
              : connecting
                ? "Connecting to Vercel's live logs…"
                : ""
            : runtime.map((l, i) => (
            <div key={i} className={cn((l.level === "error" || (l.status ?? 0) >= 500) && "text-red-600 dark:text-red-400", l.level === "warning" && "text-amber-600")}>
              <span className="text-muted-foreground">{time(l.at)} </span>
              {l.method && <span>{l.method} {l.path} {l.status != null && l.status > 0 ? l.status : ""} </span>}
              {l.text}
            </div>
          )))}
      </pre>
    </div>
  );
}

type Issue = {
  id: number; kind: "runtime" | "build"; level: "error" | "warning"; title: string; sample: string;
  recent: { at?: number; path?: string | null; method?: string | null; status?: number | null; message?: string; deployment?: string; commit?: string | null; branch?: string | null }[];
  paths: string[]; count: number; firstSeen: string; lastSeen: string; lastDeploymentId: string | null; taskId: number | null; dismissedAt: string | null;
};
type CollectorStatus = {
  running: boolean;
  watching: { deploymentId: string; since: number; lastLineAt: number | null; lines: number; problems: number; error: string | null } | null;
  lastTick: number | null;
  error: string | null;
} | null;

/**
 * Production's errors and warnings (and failed production builds), collected all the time by the live admin
 * (src/lib/vercel-collector.ts), grouped, newest first: each one a ticket away.
 */
function ProductionIssues({ get, api, slug }: { get: <T>(q: Record<string, string>) => Promise<T>; api: string; slug: string }) {
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [collector, setCollector] = useState<CollectorStatus>(null);
  const [error, setError] = useState<string | null>(null);
  const [level, setLevel] = useState<"error" | "warning" | "all">("all");
  const [dismissed, setDismissed] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await get<{ issues: Issue[]; collector: CollectorStatus }>({ op: "issues", ...(dismissed ? { dismissed: "1" } : {}) });
      setIssues(r.issues);
      setCollector(r.collector);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [get, dismissed]);

  useEffect(() => {
    const first = setTimeout(load, 0);
    const t = setInterval(load, 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [load]);

  const act = async (action: "ticket" | "dismiss" | "restore", id: number) => {
    setBusy(id);
    try {
      const r = await fetch(api, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, id }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      if (action === "ticket") toast.success(`Ticket #${j.taskId} created in Tasks`);
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const shown = (issues ?? []).filter((i) => level === "all" || i.level === level);
  const errors = (issues ?? []).filter((i) => i.level === "error" && !i.dismissedAt).length;
  const warnings = (issues ?? []).filter((i) => i.level === "warning" && !i.dismissedAt).length;
  const w = collector?.watching;
  const tasksHref = (id: number) => `${BASE_PATH}/projects/${encodeURIComponent(slug)}/tasks?task=${id}`;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-medium">Production issues</h2>
        {issues && (
          <span className="text-xs text-muted-foreground">
            {errors} error{errors === 1 ? "" : "s"} · {warnings} warning{warnings === 1 ? "" : "s"}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1 text-xs">
          {(["all", "error", "warning"] as const).map((l) => (
            <Button key={l} size="sm" variant={level === l ? "secondary" : "ghost"} className="h-7 px-2" onClick={() => setLevel(l)}>
              {l === "all" ? "All" : l === "error" ? "Errors" : "Warnings"}
            </Button>
          ))}
          <label className="ml-2 flex items-center gap-1 text-muted-foreground">
            <input type="checkbox" checked={dismissed} onChange={(e) => setDismissed(e.target.checked)} /> dismissed
          </label>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        {collector === null
          ? "Collected by the live admin (this instance doesn't listen): problems show here as they happen in production."
          : w
            ? `Listening to production (${w.deploymentId.slice(0, 12)}…) since ${new Date(w.since).toLocaleTimeString()} · ${w.lines} log line${w.lines === 1 ? "" : "s"}, ${w.problems} problem${w.problems === 1 ? "" : "s"}${w.error ? ` · reconnecting: ${w.error}` : ""}`
            : collector.error
              ? `Not listening: ${collector.error}`
              : "Starting to listen to production…"}
        {" "}Vercel keeps no log history its API serves, so this starts from when Spiridush began listening.
      </p>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {issues && shown.length === 0 && (
        <p className="rounded-lg border px-3 py-4 text-center text-sm text-muted-foreground">
          {issues.length === 0 ? "No problems seen in production yet." : "None of this kind."}
        </p>
      )}
      {shown.length > 0 && (
        <div className="divide-y rounded-lg border text-sm">
          {shown.map((i) => (
            <div key={i.id} className={cn(i.dismissedAt && "opacity-60")}>
              <div className="flex items-center gap-2 px-3 py-2">
                <button className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => setOpen(open === i.id ? null : i.id)}>
                  <span className={cn("size-2 shrink-0 rounded-full", i.level === "error" ? "bg-red-500" : "bg-amber-500")} title={i.level} />
                  {i.kind === "build" && <Badge variant="outline">build</Badge>}
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{i.title}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {i.kind === "runtime" ? `×${i.count} · ` : ""}{ago(new Date(i.lastSeen).getTime())}
                    {i.paths.length > 0 && ` · ${i.paths.slice(0, 2).join(", ")}${i.paths.length > 2 ? "…" : ""}`}
                  </span>
                </button>
                {i.taskId ? (
                  <a href={tasksHref(i.taskId)} className="shrink-0 text-xs font-medium hover:underline">Ticket #{i.taskId}</a>
                ) : (
                  <Button size="sm" variant="outline" className="h-7 shrink-0" disabled={busy === i.id} onClick={() => act("ticket", i.id)}>Create ticket</Button>
                )}
                <Button size="sm" variant="ghost" className="h-7 shrink-0 text-xs" disabled={busy === i.id} onClick={() => act(i.dismissedAt ? "restore" : "dismiss", i.id)}>
                  {i.dismissedAt ? "Restore" : "Dismiss"}
                </Button>
              </div>
              {open === i.id && (
                <div className="space-y-2 border-t bg-muted/30 px-3 py-2 text-xs">
                  <div className="text-muted-foreground">
                    {i.kind === "runtime"
                      ? `${i.count} time${i.count === 1 ? "" : "s"} · first ${new Date(i.firstSeen).toLocaleString()} · last ${new Date(i.lastSeen).toLocaleString()}`
                      : `Build of ${new Date(i.firstSeen).toLocaleString()}`}
                    {i.lastDeploymentId && ` · ${i.lastDeploymentId}`}
                  </div>
                  <pre className="max-h-72 overflow-auto rounded bg-background p-2 font-mono whitespace-pre-wrap">{i.sample || "(no message)"}</pre>
                  {i.kind === "runtime" && i.recent.length > 0 && (
                    <div>
                      <div className="text-muted-foreground">Recent:</div>
                      {i.recent.map((r, k) => (
                        <div key={k} className="font-mono">
                          {r.at ? new Date(r.at).toLocaleString() : ""} {r.method ?? ""} {r.path ?? ""} {r.status ?? ""}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

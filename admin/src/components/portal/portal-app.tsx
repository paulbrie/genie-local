"use client";

import { ArrowLeft, Camera, ChevronLeft, ChevronRight, Loader2, Paperclip, Play, Plus, RotateCw, ScrollText, Search, Send, Trash2, Users, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Wisp } from "@/components/brand/wisp";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { BASE_PATH } from "@/lib/config";
import { formatBytes, formatRelativeTime } from "@/lib/format";
import { PLAIN_STATUS_LABELS, type PlainStatus, PORTAL_TOKEN_RE } from "@/lib/portal/core";
import { answersComment, type Question } from "@/lib/portal/discovery-core";
import { progressLines } from "@/lib/portal/progress-core";
import { cn } from "@/lib/utils";

// The project portal's page (/portal): what someone outside the server sees of a project. Requests (the project's
// tickets, in plain words) and a chat about the project, all through /api/portal with the token of their invitation
// link. Inside the Spiridus Portal extension's side panel (admin/portal-extension) it also takes the page the person
// is on (address, title, screenshot) onto a new request.

const TOKEN_KEY = "spiridus-portal-token";

type Me = {
  user: { name: string; role: string };
  project: { name: string };
  can: { ticket: boolean; comment: boolean; start: boolean; chat: boolean; delete: boolean; restart: boolean };
  links: { live: string | null; dev: { name: string; url: string }[]; logs: { live: boolean; dev: boolean }; restart: { name: string; app: string }[] };
};
type Log = { which: "live" | "dev"; source: string | null; lines: string[]; at: number };
type Person = { id: number; name: string; role: string; lastSeenAt: string | null; unread: number };
type Thread = { with: { id: number; name: string }; messages: { id: number; mine: boolean; body: string; at: string }[] };
type Memory = { bytes: number; agentBytes: number; peakDayBytes: number };
type TicketLine = { id: number; title: string; status: PlainStatus; comments: number; mine: boolean; updatedAt: string };
type TicketPage = { tickets: TicketLine[]; total: number; page: number; perPage: number; q: string };
type FileRef = { id: number; name: string; size: number; image: boolean };
type Ticket = {
  id: number;
  title: string;
  description: string | null;
  status: PlainStatus;
  /** Filed by this person, from the portal: theirs to delete. */
  mine: boolean;
  createdAt: string;
  files: FileRef[];
  comments: { id: number; who: string; mine: boolean; progress: boolean; body: string; at: string; files: FileRef[] }[];
  /** The planning conversation (Claude's questions before anything is built): its open questions, whether it's thinking. */
  planning: { stage: "asking" | "ready" | "approved" | "skipped"; round: number; pending: Question[]; busy: boolean; failed: boolean } | null;
};
/** The page the person is on, handed over by the extension's side panel. */
type PageShot = { url: string; title: string; screenshot: File | null };

const store = {
  get: () => {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null; // storage is off in this frame: the token lives for this visit
    }
  },
  set: (t: string | null) => {
    try {
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* as above */
    }
  },
};

/** The token of an invitation link, or of the text someone pasted (the link, or the token alone). */
function tokenIn(text: string): string | null {
  const t = text.trim().split("#").pop() ?? "";
  return PORTAL_TOKEN_RE.test(t) ? t : null;
}

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Calls to /api/portal with the token. A 401 from any of them means the token stopped working (ended, replaced): the
 * page signs out through `onAuthLost` rather than polling on with it, which would count against the address until
 * it's turned away.
 */
function useApi(token: string | null, onAuthLost: (message: string) => void) {
  return useCallback(
    async <T,>(path: string, init: RequestInit = {}): Promise<T> => {
      const res = await fetch(`${BASE_PATH}/api/portal/${path}`, {
        ...init,
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        const message = body?.error ?? "Something went wrong. Try again in a moment.";
        if (res.status === 401) onAuthLost(message);
        throw new ApiError(res.status, message);
      }
      return (res.headers.get("content-type") ?? "").includes("json") ? ((await res.json()) as T) : ((await res.blob()) as T);
    },
    [token, onAuthLost],
  );
}
type Api = ReturnType<typeof useApi>;

/** The files pasted with Ctrl+V (a screenshot from the clipboard arrives as "image.png": named by its time instead). */
function pastedFiles(e: React.ClipboardEvent): File[] {
  const files = Array.from(e.clipboardData?.files ?? []);
  return files.map((f) =>
    /^image\.(png|jpe?g|gif|webp)$/i.test(f.name) ? new File([f], `pasted-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}.${f.name.split(".").pop()}`, { type: f.type }) : f,
  );
}

const STATUS_STYLE: Record<PlainStatus, string> = {
  requested: "bg-muted text-muted-foreground",
  planning: "bg-violet-100 text-violet-800 dark:bg-violet-500/20 dark:text-violet-300",
  approval: "bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300",
  building: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
  done: "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300",
};

function StatusPill({ status }: { status: PlainStatus }) {
  return <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-xs font-medium", STATUS_STYLE[status])}>{PLAIN_STATUS_LABELS[status]}</span>;
}

export function PortalApp() {
  // undefined: not looked yet (the first render, the server's too)
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const authLost = useCallback((message: string) => {
    store.set(null);
    setMe(null);
    setToken(null);
    setError(message);
  }, []);
  const api = useApi(token ?? null, authLost);

  useEffect(() => {
    const fromLink = tokenIn(window.location.hash);
    if (fromLink) {
      store.set(fromLink);
      // the token leaves the address bar (and the history) once kept
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    const t = setTimeout(() => setToken(fromLink ?? store.get()), 0);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!token) return;
    let off = false;
    api<Me>("me")
      .then((m) => !off && setMe(m))
      .catch((e: ApiError) => {
        if (off || e.status === 401) return; // (a 401 signed out already)
        setError(e.message);
      });
    return () => {
      off = true;
    };
  }, [token, api]);

  if (token === undefined) return <Centered><Loader2 className="size-5 animate-spin text-muted-foreground" /></Centered>;
  if (!token) {
    return (
      <Join
        error={error}
        onToken={(t) => {
          store.set(t);
          setError(null);
          setToken(t);
        }}
      />
    );
  }
  if (!me) return <Centered>{error ? <p className="text-sm text-destructive">{error}</p> : <Loader2 className="size-5 animate-spin text-muted-foreground" />}</Centered>;
  return (
    <Signed
      me={me}
      api={api}
      onLeave={() => {
        store.set(null);
        setMe(null);
        setToken(null);
      }}
    />
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-dvh items-center justify-center p-6">{children}</div>;
}

function Join({ error, onToken }: { error: string | null; onToken: (t: string) => void }) {
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);
  return (
    <Centered>
      <form
        className="w-full max-w-sm space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          const t = tokenIn(text);
          if (t) onToken(t);
          else setBad(true);
        }}
      >
        <h1 className="text-lg font-semibold">Spiridus Portal</h1>
        <p className="text-sm text-muted-foreground">Open the invitation link you were sent, or paste it here.</p>
        <Input value={text} onChange={(e) => { setText(e.target.value); setBad(false); }} placeholder="https://…/portal#…" aria-label="Invitation link" autoFocus />
        {(bad || error) && <p className="text-sm text-destructive">{bad ? "That doesn't look like an invitation link." : error}</p>}
        <Button type="submit" className="w-full">Continue</Button>
      </form>
    </Centered>
  );
}

type View = { at: "list" } | { at: "new"; page?: PageShot } | { at: "ticket"; id: number } | { at: "logs" } | { at: "people" } | { at: "message"; id: number; name: string };

/** What the project has in memory on the server, refreshed with the list; nothing until the first answer. */
function useMemory(api: Api): Memory | null {
  const [memory, setMemory] = useState<Memory | null>(null);
  useEffect(() => {
    let off = false;
    const load = () =>
      api<Memory>("memory")
        .then((m) => !off && setMemory(m))
        .catch(() => {});
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 15_000);
    return () => {
      off = true;
      clearInterval(t);
    };
  }, [api]);
  return memory;
}

/** Where the project can be seen: the live site when the owner set one, and its test version(s) on this server. */
function LinksLine({ links }: { links: Me["links"] }) {
  if (!links.live && !links.dev.length) return null;
  const a = (href: string, label: string) => (
    <a key={href} href={href} target="_blank" rel="noreferrer" className="font-medium text-primary underline underline-offset-2 break-all hover:no-underline">
      {label}
    </a>
  );
  return (
    <p className="text-xs text-muted-foreground">
      {links.live && <>Live: {a(links.live, links.live.replace(/^https?:\/\//, ""))}</>}
      {links.live && links.dev.length > 0 && " · "}
      {links.dev.length > 0 && (
        <>
          Test version: {links.dev.map((d, i) => (
            <span key={d.url}>
              {i > 0 && ", "}
              {a(d.url, links.dev.length > 1 ? d.name : d.url)}
            </span>
          ))}
        </>
      )}
    </p>
  );
}

/**
 * Restart the test version (where the owner turned it on, src/lib/portal/restart.ts): one button for the one app,
 * or one per app; a confirmation first, since whoever is trying it out loses it for a minute.
 */
function RestartLine({ api, apps }: { api: Api; apps: { name: string; app: string }[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const restart = async (a: { name: string; app: string }) => {
    if (!confirm(`Restart the test version${apps.length > 1 ? ` (${a.name})` : ""}? It will be unavailable for a minute while it starts again.`)) return;
    setBusy(a.app);
    setNote(null);
    try {
      await api("restart", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(apps.length > 1 ? { app: a.app } : {}) });
      setNote("Restarting: give it a minute, then reload the test version.");
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      {apps.map((a) => (
        <button key={a.app} type="button" className="inline-flex items-center gap-1 font-medium text-primary underline-offset-2 hover:underline disabled:opacity-60" disabled={busy !== null} onClick={() => void restart(a)} title="Stops the test version, clears its build cache and starts it again">
          {busy === a.app ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCw className="size-3.5" />}
          Restart the test version{apps.length > 1 ? ` (${a.name})` : ""}
        </button>
      ))}
      {note && <span>{note}</span>}
    </p>
  );
}

function MemoryLine({ memory }: { memory: Memory | null }) {
  if (!memory) return null;
  const peak = memory.peakDayBytes > memory.bytes * 1.1 ? ` · up to ${formatBytes(memory.peakDayBytes)} today` : "";
  return (
    <p className="text-xs text-muted-foreground" title="What this project's programs and the agents working on it have in the server's memory right now">
      {memory.bytes > 0 ? `${formatBytes(memory.bytes)} of memory in use on the server` : "Not using the server's memory right now"}
      {peak}
    </p>
  );
}

/** The others on the project, refreshed every 15 s while the page shows (the People button's unread count). */
function usePeople(api: Api): Person[] | null {
  const [people, setPeople] = useState<Person[] | null>(null);
  useEffect(() => {
    let off = false;
    const load = () =>
      api<{ people: Person[] }>("people")
        .then((r) => !off && setPeople(r.people))
        .catch(() => {});
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 15_000);
    return () => {
      off = true;
      clearInterval(t);
    };
  }, [api]);
  return people;
}

function Signed({ me, api, onLeave }: { me: Me; api: Api; onLeave: () => void }) {
  const [view, setView] = useState<View>({ at: "list" });
  const canTicket = me.can.ticket;
  const memory = useMemory(api);
  const people = usePeople(api);
  const unread = people?.reduce((n, p) => n + p.unread, 0) ?? 0;

  // In the extension's side panel: say we're here, and take the page it hands over onto a new request.
  useEffect(() => {
    if (window.parent === window) return;
    const onMessage = async (e: MessageEvent) => {
      if (e.source !== window.parent || !e.origin.startsWith("chrome-extension://")) return;
      const d = e.data as { type?: string; url?: unknown; title?: unknown; screenshot?: unknown };
      if (d?.type !== "spiridus-portal:page" || !canTicket) return;
      let screenshot: File | null = null;
      if (typeof d.screenshot === "string" && d.screenshot.startsWith("data:image/")) {
        try {
          screenshot = new File([await (await fetch(d.screenshot)).blob()], "screenshot.jpg", { type: "image/jpeg" });
        } catch {
          /* the request goes without it */
        }
      }
      setView({ at: "new", page: { url: String(d.url ?? ""), title: String(d.title ?? ""), screenshot } });
    };
    window.addEventListener("message", onMessage);
    window.parent.postMessage({ type: "spiridus-portal:ready", canTicket }, "*");
    return () => window.removeEventListener("message", onMessage);
  }, [canTicket]);

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col">
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b bg-background/95 px-4 py-3 backdrop-blur">
        {view.at !== "list" && (
          <Button variant="ghost" size="icon" className="-ml-2 size-8" onClick={() => setView({ at: "list" })} aria-label="Back to the requests">
            <ArrowLeft className="size-4" />
          </Button>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-base font-semibold">{me.project.name}</h1>
          <p className="truncate text-xs text-muted-foreground">{me.user.name} · {me.user.role}</p>
        </div>
        {view.at === "list" && (
          <Button variant="outline" size="sm" onClick={() => setView({ at: "people" })} title="The others on this project: write to them">
            <Users className="size-4" /> People
            {unread > 0 && <span className="rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">{unread}</span>}
          </Button>
        )}
        {view.at === "list" && (me.links.logs.live || me.links.logs.dev) && (
          <Button variant="outline" size="sm" onClick={() => setView({ at: "logs" })} title="The project's logs, as its owner shares them">
            <ScrollText className="size-4" /> Logs
          </Button>
        )}
        {view.at === "list" && canTicket && (
          <Button size="sm" onClick={() => setView({ at: "new" })}>
            <Plus className="size-4" /> New request
          </Button>
        )}
      </header>
      <main className="flex min-h-0 flex-1 flex-col px-4 py-4 pb-20">
        {view.at === "list" && (
          <div className="mb-4 space-y-1">
            <LinksLine links={me.links} />
            <MemoryLine memory={memory} />
            {me.can.restart && <RestartLine api={api} apps={me.links.restart} />}
          </div>
        )}
        {view.at === "list" && <TicketList api={api} canStart={me.can.start} canDelete={me.can.delete} onOpen={(id) => setView({ at: "ticket", id })} />}
        {view.at === "new" && <NewRequest key={view.page?.url ?? ""} api={api} page={view.page} onDone={(id) => setView({ at: "ticket", id })} />}
        {view.at === "ticket" && <TicketView api={api} id={view.id} me={me} onDeleted={() => setView({ at: "list" })} />}
        {view.at === "logs" && <Logs api={api} shared={me.links.logs} />}
        {view.at === "people" && <People people={people ?? []} onOpen={(p) => setView({ at: "message", id: p.id, name: p.name })} />}
        {view.at === "message" && <Thread api={api} withId={view.id} name={view.name} />}
      </main>
      {me.can.chat && <AskBubble api={api} project={me.project.name} />}
      {view.at === "list" && (
        <footer className="px-4 pb-4 text-center text-xs text-muted-foreground">
          <button type="button" className="underline-offset-2 hover:underline" onClick={() => confirm("Forget your invitation on this device? You'll need the link again.") && onLeave()}>
            Sign out of this device
          </button>
        </footer>
      )}
    </div>
  );
}

/** A row's right-click menu: where it was opened, for which request. */
type RowMenu = { id: number; status: PlainStatus; mine: boolean; x: number; y: number };

function TicketList({ api, canStart, canDelete, onOpen }: { api: Api; canStart: boolean; canDelete: boolean; onOpen: (id: number) => void }) {
  const [result, setResult] = useState<TicketPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<RowMenu | null>(null);
  const [starting, setStarting] = useState<number | null>(null);
  // what's typed, and what's searched (the typing settled for 300 ms); a new search starts at page 1
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(typed.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [typed]);
  const load = useCallback(
    () =>
      api<TicketPage>(`tickets?page=${page}&q=${encodeURIComponent(q)}`)
        .then((r) => (setResult(r), setError(null)))
        .catch((e: Error) => setError(e.message)),
    [api, page, q],
  );
  const tickets = result?.tickets ?? null;
  useEffect(() => {
    void load();
    // (only while the page shows)
    const t = setInterval(() => document.visibilityState === "visible" && void load(), 15_000);
    return () => clearInterval(t);
  }, [load]);
  // the menu closes on any click elsewhere, Escape, or scrolling away
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);

  /** Start work on a request (someone who may): the row moves to Being built, or says why not. */
  const start = async (id: number) => {
    setMenu(null);
    setStarting(id);
    setError(null);
    try {
      await api(`tickets/${id}/start`, { method: "POST" });
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(null);
    }
  };
  const startable = (t: { status: PlainStatus }) => canStart && t.status === "requested";
  // (one's own request, while nobody is on it: the route refuses the rest)
  const deletable = (t: { status: PlainStatus; mine: boolean }) => canDelete && t.mine && t.status !== "building";
  const remove = async (id: number) => {
    setMenu(null);
    if (!confirm("Delete this request, with its messages and files? This can't be undone.")) return;
    setError(null);
    try {
      await api(`tickets/${id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const groups: PlainStatus[] = ["building", "requested", "done"];
  const pages = result ? Math.max(1, Math.ceil(result.total / result.perPage)) : 1;
  const search = (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Search the requests" aria-label="Search the requests" className="pl-8" maxLength={200} />
    </div>
  );
  if (!tickets) return <div className="space-y-6">{search}{error ? <p className="text-sm text-destructive">{error}</p> : <Loader2 className="mx-auto mt-10 size-5 animate-spin text-muted-foreground" />}</div>;
  if (!tickets.length) {
    return (
      <div className="space-y-6">
        {search}
        <p className="mt-10 text-center text-sm text-muted-foreground">{q ? `Nothing matches "${q}".` : "Nothing has been asked for yet."}</p>
      </div>
    );
  }
  return (
    <div className="space-y-6">
      {search}
      {error && <p className="text-sm text-destructive">{error}</p>}
      {groups.map((g) => {
        const rows = tickets.filter((t) => t.status === g);
        if (!rows.length) return null;
        return (
          <section key={g}>
            <h2 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              {PLAIN_STATUS_LABELS[g]} <span className="font-normal">({rows.length})</span>
            </h2>
            <ul className="divide-y rounded-lg border">
              {rows.map((t) => (
                <li
                  key={t.id}
                  className="flex items-center gap-2 pr-3 hover:bg-muted/50"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenu({ id: t.id, status: t.status, mine: t.mine, x: e.clientX, y: e.clientY });
                  }}
                >
                  <button type="button" onClick={() => onOpen(t.id)} className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{t.title}</span>
                      <span className="block text-xs text-muted-foreground">
                        {formatRelativeTime(t.updatedAt)}
                        {t.comments > 0 && ` · ${t.comments} message${t.comments === 1 ? "" : "s"}`}
                      </span>
                    </span>
                  </button>
                  {startable(t) && (
                    <Button size="sm" variant="outline" className="shrink-0" disabled={starting !== null} onClick={() => start(t.id)} title="Someone starts on this request now">
                      {starting === t.id ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />} Start work
                    </Button>
                  )}
                  <StatusPill status={t.status} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {result && result.total > result.perPage && (
        <nav className="flex items-center justify-between text-xs text-muted-foreground" aria-label="Pages">
          <span>
            {(result.page - 1) * result.perPage + 1}–{Math.min(result.page * result.perPage, result.total)} of {result.total}
          </span>
          <span className="flex items-center gap-1">
            <Button size="sm" variant="outline" disabled={result.page <= 1} onClick={() => setPage(result.page - 1)} aria-label="Previous page">
              <ChevronLeft className="size-4" /> Previous
            </Button>
            <Button size="sm" variant="outline" disabled={result.page >= pages} onClick={() => setPage(result.page + 1)} aria-label="Next page">
              Next <ChevronRight className="size-4" />
            </Button>
          </span>
        </nav>
      )}
      {menu && (
        <div
          role="menu"
          className="fixed z-20 min-w-40 rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md"
          style={{ left: Math.min(menu.x, window.innerWidth - 180), top: Math.min(menu.y, window.innerHeight - 90) }}
          onClick={(e) => e.stopPropagation()}
        >
          <button type="button" role="menuitem" className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted" onClick={() => { setMenu(null); onOpen(menu.id); }}>
            Open
          </button>
          {startable(menu) && (
            <button type="button" role="menuitem" className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted" onClick={() => start(menu.id)}>
              <Play className="size-4" /> Start work on it
            </button>
          )}
          {deletable(menu) && (
            <button type="button" role="menuitem" className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-destructive hover:bg-muted" onClick={() => void remove(menu.id)}>
              <Trash2 className="size-4" /> Delete it
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function FilePicker({ files, setFiles }: { files: File[]; setFiles: (f: File[]) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input ref={ref} type="file" multiple hidden onChange={(e) => { setFiles([...files, ...Array.from(e.target.files ?? [])].slice(0, 6)); e.target.value = ""; }} />
      <Button type="button" variant="outline" size="sm" onClick={() => ref.current?.click()}>
        <Paperclip className="size-4" /> Add a file
      </Button>
      {files.map((f, i) => (
        <span key={`${f.name}-${i}`} className="flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs">
          {f.name === "screenshot.jpg" && <Camera className="size-3" />}
          <span className="max-w-40 truncate">{f.name}</span>
          <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}>
            <X className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

function NewRequest({ api, page, onDone }: { api: Api; page?: PageShot; onDone: (id: number) => void }) {
  const [title, setTitle] = useState("");
  const [details, setDetails] = useState("");
  const [files, setFiles] = useState<File[]>(page?.screenshot ? [page.screenshot] : []);
  const [withPage, setWithPage] = useState(!!page?.url);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // a picture pasted into either field goes with the request (text pastes as text)
  const onPaste = (e: React.ClipboardEvent) => {
    const pasted = pastedFiles(e);
    if (!pasted.length) return;
    e.preventDefault();
    setFiles((f) => [...f, ...pasted].slice(0, 6));
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    const form = new FormData();
    form.set("title", title);
    form.set("details", details);
    if (page && withPage) {
      form.set("pageUrl", page.url);
      form.set("pageTitle", page.title);
    }
    for (const f of files) form.append("files", f);
    try {
      onDone((await api<{ id: number }>("tickets", { method: "POST", body: form })).id);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h2 className="text-base font-semibold">New request</h2>
      <div className="space-y-1.5">
        <label htmlFor="portal-title" className="text-sm font-medium">What do you need?</label>
        <Input id="portal-title" value={title} onChange={(e) => setTitle(e.target.value)} onPaste={onPaste} maxLength={300} placeholder="In a few words" required autoFocus />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="portal-details" className="text-sm font-medium">Details</label>
        <Textarea id="portal-details" value={details} onChange={(e) => setDetails(e.target.value)} onPaste={onPaste} maxLength={5000} rows={6} placeholder="What happens now, what you'd like instead, where you saw it… (paste a screenshot here too)" />
      </div>
      {page?.url && (
        <label className="flex items-start gap-2 rounded-md border p-2 text-sm">
          <input type="checkbox" className="mt-1" checked={withPage} onChange={(e) => setWithPage(e.target.checked)} />
          <span className="min-w-0">
            <span className="block">Include the page I&apos;m on</span>
            <span className="block truncate text-xs text-muted-foreground">{page.title || page.url}</span>
          </span>
        </label>
      )}
      <FilePicker files={files} setFiles={setFiles} />
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={busy || !title.trim()}>
        {busy && <Loader2 className="size-4 animate-spin" />} Send request
      </Button>
    </form>
  );
}

/** A picture on a request: fetched with the token, shown from a blob (an <img src> couldn't carry the token). */
function Picture({ api, file }: { api: Api; file: FileRef }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let made: string | null = null;
    let off = false;
    api<Blob>(`files/${file.id}`)
      .then((b) => {
        if (off) return;
        made = URL.createObjectURL(b);
        setUrl(made);
      })
      .catch(() => {});
    return () => {
      off = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [api, file.id]);
  if (!url) return <span className="inline-block h-24 w-32 animate-pulse rounded-md bg-muted" />;
  return (
    <a href={url} target="_blank" rel="noreferrer">
      {/* eslint-disable-next-line @next/next/no-img-element -- a blob, nothing for next/image to optimise */}
      <img src={url} alt={file.name} className="max-h-48 rounded-md border" />
    </a>
  );
}

function Files({ api, files }: { api: Api; files: FileRef[] }) {
  if (!files.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {files.map((f) =>
        f.image ? <Picture key={f.id} api={api} file={f} /> : <span key={f.id} className="rounded-md bg-muted px-2 py-1 text-xs">{f.name}</span>,
      )}
    </div>
  );
}

function TicketView({ api, id, me, onDeleted }: { api: Api; id: number; me: Me; onDeleted: () => void }) {
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const onPaste = (e: React.ClipboardEvent) => {
    const pasted = pastedFiles(e);
    if (!pasted.length) return;
    e.preventDefault();
    setFiles((f) => [...f, ...pasted].slice(0, 6));
  };

  const load = useCallback(
    () =>
      api<{ ticket: Ticket }>(`tickets/${id}`)
        .then((r) => setTicket(r.ticket))
        .catch((e: Error) => setError(e.message)),
    [api, id],
  );
  // (every 10 s; every 3 s while Claude writes its next turn of the planning)
  const thinking = !!ticket?.planning && ticket.planning.stage === "asking" && (ticket.planning.busy || ticket.planning.round === 0);
  useEffect(() => {
    void load();
    const t = setInterval(() => document.visibilityState === "visible" && void load(), thinking ? 3_000 : 10_000);
    return () => clearInterval(t);
  }, [load, thinking]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const send = () =>
    act(async () => {
      const form = new FormData();
      form.set("body", body);
      for (const f of files) form.append("files", f);
      await api(`tickets/${id}/comments`, { method: "POST", body: form });
      setBody("");
      setFiles([]);
    });

  if (!ticket) return error ? <p className="text-sm text-destructive">{error}</p> : <Loader2 className="mx-auto mt-10 size-5 animate-spin text-muted-foreground" />;
  return (
    <div className="space-y-5">
      <div>
        <div className="flex items-start gap-3">
          <h2 className="min-w-0 flex-1 text-base font-semibold break-words">{ticket.title}</h2>
          <StatusPill status={ticket.status} />
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">Asked {formatRelativeTime(ticket.createdAt)}</p>
        {ticket.description && <div className="mt-3 text-sm"><Markdown source={ticket.description} /></div>}
        <Files api={api} files={ticket.files} />
      </div>

      {me.can.start && ticket.status === "requested" && (
        <div className="flex items-center gap-3 rounded-lg border p-3">
          <p className="flex-1 text-sm text-muted-foreground">Nobody has started on this yet.</p>
          <Button size="sm" disabled={busy} onClick={() => act(() => api(`tickets/${id}/start`, { method: "POST" }))}>Start work on it</Button>
        </div>
      )}
      {ticket.status === "approval" && (
        <p className="rounded-lg border p-3 text-sm text-muted-foreground">The plan is with the project&apos;s owner for approval. Work starts once they approve it.</p>
      )}
      {me.can.delete && ticket.mine && ticket.status !== "building" && (
        <p className="text-right">
          <button
            type="button"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-destructive hover:underline"
            disabled={busy}
            onClick={() => {
              if (!confirm("Delete this request, with its messages and files? This can't be undone.")) return;
              void act(async () => {
                await api(`tickets/${id}`, { method: "DELETE" });
                onDeleted();
              });
            }}
          >
            <Trash2 className="size-3.5" /> Delete this request
          </button>
        </p>
      )}

      <section className="space-y-3">
        {ticket.comments.map((c) =>
          c.progress ? (
            <Progress key={c.id} body={c.body} live={ticket.status === "building"} />
          ) : (
            <div key={c.id} className={cn("rounded-lg border p-3", c.mine && "bg-muted/40")}>
              <p className="mb-1 text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">{c.who}</span> · {formatRelativeTime(c.at)}
              </p>
              {/* (breaks: a message's line breaks stay, the answers to the planning's questions one a line) */}
              <div className="text-sm"><Markdown source={c.body} breaks /></div>
              <Files api={api} files={c.files} />
            </div>
          ),
        )}
        {ticket.planning?.stage === "asking" && (
          <Planning
            // (a new turn's questions start blank)
            key={ticket.planning.pending.map((q) => q.n).join(",")}
            planning={ticket.planning}
            canAnswer={me.can.comment}
            canSkip={ticket.mine}
            busy={busy}
            onAnswer={(text) =>
              act(async () => {
                const form = new FormData();
                form.set("body", text);
                await api(`tickets/${id}/comments`, { method: "POST", body: form });
              })
            }
            onSkip={() => act(() => api(`tickets/${id}/discovery`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "skip" }) }))}
          />
        )}
      </section>

      {error && <p className="text-sm text-destructive">{error}</p>}
      {me.can.comment && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <Textarea value={body} onChange={(e) => setBody(e.target.value)} onPaste={onPaste} maxLength={5000} rows={3} placeholder="Add a message… (paste a screenshot here too)" aria-label="Your message" />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <FilePicker files={files} setFiles={setFiles} />
            <Button type="submit" size="sm" disabled={busy || (!body.trim() && !files.length)}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />} Send
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

/**
 * The planning conversation's open end: Claude's questions as buttons (one pick per question, a note of one's own
 * optional; the picks go as one message on the request), the wait while it writes its next turn, and for the person
 * who filed the request a way to go without the questions ("build it as written").
 */
function Planning({ planning, canAnswer, canSkip, busy, onAnswer, onSkip }: { planning: NonNullable<Ticket["planning"]>; canAnswer: boolean; canSkip: boolean; busy: boolean; onAnswer: (text: string) => Promise<void>; onSkip: () => Promise<void> }) {
  const [picks, setPicks] = useState<Record<number, string>>({});
  const [note, setNote] = useState("");
  const text = answersComment(planning.pending, picks, note);
  const waiting = planning.busy || (planning.round === 0 && !planning.failed);
  return (
    <div className="space-y-3 rounded-lg border border-dashed p-3">
      {waiting ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="relative flex size-2.5"><span className="absolute inline-flex size-full animate-ping rounded-full bg-violet-400 opacity-75" /><span className="relative inline-flex size-2.5 rounded-full bg-violet-500" /></span>
          {planning.round === 0 ? "Claude is looking at the project and writing its first questions…" : "Claude is thinking about your answer…"}
        </p>
      ) : planning.pending.length > 0 && canAnswer ? (
        <>
          <p className="text-xs text-muted-foreground">Pick an answer to each (or write your own below), then send.</p>
          {planning.pending.map((q) => (
            <div key={q.n} className="space-y-1.5">
              <p className="text-sm font-medium">{q.n}. {q.text}</p>
              <div className="flex flex-wrap gap-1.5">
                {q.options.map((o) => (
                  <button
                    key={o.key}
                    type="button"
                    disabled={busy}
                    onClick={() => setPicks((p) => ({ ...p, [q.n]: p[q.n] === o.key ? "" : o.key }))}
                    className={cn("rounded-md border px-2.5 py-1 text-left text-sm transition-colors hover:bg-accent", picks[q.n] === o.key && "border-foreground bg-accent")}
                  >
                    <span className="font-mono text-xs text-muted-foreground">{o.key})</span> {o.label}
                  </button>
                ))}
              </div>
              {q.note && <p className="text-xs text-muted-foreground">{q.note}</p>}
            </div>
          ))}
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={3000} placeholder="Anything to add? (optional)" aria-label="Your note" />
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" disabled={busy || !text.trim()} onClick={() => void onAnswer(text)}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />} Send answers
            </Button>
            {canSkip && (
              <button type="button" disabled={busy} onClick={() => void onSkip()} className="text-xs text-muted-foreground underline-offset-2 hover:underline">
                No more questions: build it as I wrote it
              </button>
            )}
          </div>
        </>
      ) : planning.failed ? (
        <p className="text-sm text-muted-foreground">Claude couldn&apos;t write its next turn just now. It tries again on your next message.</p>
      ) : (
        <p className="text-sm text-muted-foreground">Claude is planning this with the person who asked.</p>
      )}
    </div>
  );
}

/**
 * The request's progress (the note the admin keeps up to date every half minute while an agent is on it,
 * src/lib/portal/progress.ts): a line per step with when it began, the latest first; the one under way is marked while
 * the request is being built.
 */
function Progress({ body, live }: { body: string; live: boolean }) {
  const lines = progressLines(body);
  if (!lines.length) return null;
  const latest = lines[lines.length - 1];
  const since = latest.to ?? latest.from;
  const at = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = (iso: string) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
  const startDay = day(lines[0].from);
  return (
    <div className="rounded-lg border border-dashed p-3" aria-live="polite">
      <p className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
        {live && <span className="size-2 animate-pulse rounded-full bg-emerald-500" aria-hidden />}
        <span className="font-semibold text-foreground">Progress</span>
        <span>· {live ? `brought up to date ${formatRelativeTime(since)}` : `${startDay}, ${at(lines[0].from)} to ${at(since)}`}</span>
      </p>
      <ol className="space-y-1 text-sm">
        {[...lines].reverse().map((l, i) => (
          <li key={`${l.from}-${i}`} className={cn("flex gap-2", i > 0 && "text-muted-foreground")}>
            <span className="shrink-0 tabular-nums text-xs leading-5 text-muted-foreground" title={day(l.from) !== startDay ? day(l.from) : undefined}>
              {at(l.from)}
            </span>
            <span className="min-w-0 break-words">{l.text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * The chat, as a Spiridus bubble at the bottom right of every view: a click opens it in a floating panel, another
 * (or its X, or Escape) closes it; the conversation stays while the panel is closed.
 */
function AskBubble({ api, project }: { api: Api; project: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // as the admin's own: blinking at rest, flickering while it works, looking up when open
  const motion = busy ? "flicker" : open ? "look" : "blink";
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <>
      <div
        role="dialog"
        aria-label={`Ask about ${project}`}
        hidden={!open}
        className="fixed right-4 bottom-20 z-30 flex h-[min(70dvh,560px)] w-[min(420px,calc(100vw-2rem))] flex-col rounded-xl border bg-background shadow-xl"
      >
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <Wisp size={22} motion={motion} title="" />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">Ask about {project}</span>
          <Button variant="ghost" size="icon" className="size-7" aria-label="Close the chat" onClick={() => setOpen(false)}>
            <X className="size-4" />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3">
          <Chat api={api} project={project} active={open} onBusy={setBusy} />
        </div>
      </div>
      <button
        type="button"
        aria-label={open ? "Close the chat" : `Ask about ${project}`}
        aria-expanded={open}
        title="Ask a question about the project"
        onClick={() => setOpen((o) => !o)}
        className="fixed right-4 bottom-4 z-30 flex size-14 items-center justify-center rounded-full border bg-background shadow-lg transition hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Wisp size={34} motion={motion} title="" />
      </button>
    </>
  );
}

function Chat({ api, project, active, onBusy }: { api: Api; project: string; active: boolean; onBusy?: (busy: boolean) => void }) {
  const [messages, setMessages] = useState<{ role: "user" | "assistant"; text: string }[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (active) input.current?.focus();
  }, [active]);
  // (in a block: scrollIntoView returns a promise in current Chrome, which React would take for the effect's cleanup)
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages, busy]);

  const ask = async () => {
    const question = text.trim();
    if (!question || busy) return;
    const history = messages;
    setMessages([...history, { role: "user", text: question }]);
    setText("");
    setBusy(true);
    onBusy?.(true);
    let answer: string;
    try {
      answer = (await api<{ answer: string }>("chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question, history }) })).answer;
    } catch (e) {
      answer = (e as Error).message;
    }
    setMessages((m) => [...m, { role: "assistant", text: answer }]);
    setBusy(false);
    onBusy?.(false);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 space-y-3 pb-4">
        {!messages.length && (
          <p className="mt-6 text-center text-sm text-muted-foreground">
            Ask anything about {project}: what&apos;s being worked on, whether something is done, how a part of it works.
          </p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={cn("max-w-[85%] rounded-lg px-3 py-2 text-sm", m.role === "user" ? "ml-auto bg-primary text-primary-foreground" : "bg-muted")}>
            {m.role === "user" ? <p className="whitespace-pre-wrap">{m.text}</p> : <Markdown source={m.text} />}
          </div>
        ))}
        {busy && <div className="w-fit rounded-lg bg-muted px-3 py-2"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div>}
        <div ref={end} />
      </div>
      {note && <p className="pb-1 text-xs text-muted-foreground">{note}</p>}
      <form className="sticky bottom-0 flex gap-2 bg-background py-3" onSubmit={(e) => { e.preventDefault(); void ask(); }}>
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            if (!pastedFiles(e).length) return;
            e.preventDefault();
            setNote("The chat takes words only. A picture goes on a request: New request, then paste it there.");
          }}
          ref={input}
          maxLength={2000}
          placeholder="Your question"
          aria-label="Your question"
        />
        <Button type="submit" disabled={busy || !text.trim()} aria-label="Ask"><Send className="size-4" /></Button>
      </form>
    </div>
  );
}


/** The project's logs, as the owner shares them: the live site's (what its hosting reports) and the test version's. */
function Logs({ api, shared }: { api: Api; shared: { live: boolean; dev: boolean } }) {
  const [which, setWhich] = useState<"live" | "dev">(shared.live ? "live" : "dev");
  const tabs = [shared.live && (["live", "Live site"] as const), shared.dev && (["dev", "Test version"] as const)].filter(Boolean) as (readonly ["live" | "dev", string])[];
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        {tabs.map(([k, label]) => (
          <Button key={k} size="sm" variant={which === k ? "default" : "outline"} onClick={() => setWhich(k)}>
            {label}
          </Button>
        ))}
      </div>
      {/* (keyed: a new pane per log, so it starts empty and loads its own) */}
      <LogPane key={which} api={api} which={which} />
    </div>
  );
}

function LogPane({ api, which }: { api: Api; which: "live" | "dev" }) {
  const [log, setLog] = useState<Log | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let off = false;
    const load = () =>
      api<Log>(`logs?which=${which}`)
        .then((l) => !off && (setLog(l), setError(null)))
        .catch((e: Error) => !off && setError(e.message));
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 10_000);
    return () => {
      off = true;
      clearInterval(t);
    };
  }, [api, which]);
  if (error) return <p className="text-sm text-destructive">{error}</p>;
  if (!log) return <Loader2 className="mx-auto mt-10 size-5 animate-spin text-muted-foreground" />;
  return (
    <>
      <p className="text-xs text-muted-foreground">{log.source ? `From ${log.source}.` : "Nothing reported yet."} Refreshes by itself.</p>
      {log.lines.length > 0 ? (
        <pre className="max-h-[70dvh] overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words">{log.lines.join("\n")}</pre>
      ) : (
        <p className="mt-6 text-center text-sm text-muted-foreground">{which === "live" ? "No problems reported from the live site." : "The test version hasn't written anything yet."}</p>
      )}
    </>
  );
}


/** The others with access to the project: a click opens the conversation with them. */
function People({ people, onOpen }: { people: Person[]; onOpen: (p: Person) => void }) {
  if (!people.length) return <p className="mt-10 text-center text-sm text-muted-foreground">Nobody else has access to this project yet.</p>;
  return (
    <div className="space-y-2">
      <h2 className="text-base font-semibold">People on this project</h2>
      <ul className="divide-y rounded-lg border">
        {people.map((p) => (
          <li key={p.id}>
            <button type="button" onClick={() => onOpen(p)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-muted/50">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{p.name}</span>
                <span className="block text-xs text-muted-foreground">
                  {p.role}
                  {p.lastSeenAt ? ` · last here ${formatRelativeTime(p.lastSeenAt)}` : ""}
                </span>
              </span>
              {p.unread > 0 && <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground">{p.unread} new</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The conversation with one person: their messages and mine, refreshed every 10 s; a message is text only. */
function Thread({ api, withId, name }: { api: Api; withId: number; name: string }) {
  const [thread, setThread] = useState<Thread | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const load = useCallback(
    () =>
      api<Thread>(`messages?with=${withId}`)
        .then((t) => setThread(t))
        .catch((e: Error) => setError(e.message)),
    [api, withId],
  );
  useEffect(() => {
    void load();
    const t = setInterval(() => document.visibilityState === "visible" && void load(), 10_000);
    return () => clearInterval(t);
  }, [load]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [thread?.messages.length]);

  const send = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api("messages", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: withId, body }) });
      setText("");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <h2 className="mb-3 text-base font-semibold">{name}</h2>
      <div className="flex-1 space-y-2 pb-4">
        {!thread && !error && <Loader2 className="mx-auto mt-10 size-5 animate-spin text-muted-foreground" />}
        {thread && !thread.messages.length && <p className="mt-6 text-center text-sm text-muted-foreground">Nothing yet. Write the first message.</p>}
        {thread?.messages.map((m) => (
          <div key={m.id} className={cn("max-w-[85%] rounded-lg px-3 py-2 text-sm", m.mine ? "ml-auto bg-primary text-primary-foreground" : "bg-muted")}>
            <p className="whitespace-pre-wrap break-words">{m.body}</p>
            <p className={cn("mt-1 text-[10px]", m.mine ? "text-primary-foreground/70" : "text-muted-foreground")}>{formatRelativeTime(m.at)}</p>
          </div>
        ))}
        <div ref={end} />
      </div>
      {error && <p className="pb-1 text-sm text-destructive">{error}</p>}
      <form
        className="sticky bottom-0 flex gap-2 bg-background py-3"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          maxLength={2000}
          rows={2}
          placeholder={`Write to ${name}… (Enter sends, Shift+Enter for a new line)`}
          aria-label={`Your message to ${name}`}
          autoFocus
        />
        <Button type="submit" disabled={busy || !text.trim()} aria-label="Send">
          {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
        </Button>
      </form>
    </div>
  );
}

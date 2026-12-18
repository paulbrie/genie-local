"use client";

import { ArrowLeft, Camera, Check, ChevronDown, ChevronLeft, ChevronRight, Loader2, Paperclip, Play, Plus, RotateCw, ScrollText, Search, Send, Trash2, Users, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Wisp } from "@/components/brand/wisp";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MenuLayer } from "@/components/ui/menu-layer";
import { Textarea } from "@/components/ui/textarea";
import { BASE_PATH } from "@/lib/config";
import { formatBytes, formatRelativeTime } from "@/lib/format";
import { type Account, accountLabel, ACCOUNTS_KEY, addAccount, dropAccount, LEGACY_TOKEN_KEY, nameAccount, parseAccounts, tokenIn } from "@/lib/portal/accounts";
import { PLAIN_STATUS_LABELS, type PlainStatus } from "@/lib/portal/core";
import { answersComment, type Question } from "@/lib/portal/discovery-core";
import { progressLines } from "@/lib/portal/progress-core";
import { cn } from "@/lib/utils";

// The project portal's page (/portal): what someone outside the server sees of a project. Requests (the project's
// tickets, in plain words) and a chat about the project, all through /api/portal with the token of their invitation
// link. Someone on several projects has a link for each: the page keeps every one opened or pasted on the device
// (src/lib/portal/accounts.ts) and switches between the projects from its header. Inside the Spiridush Portal
// extension's side panel (admin/portal-extension) it also takes the page the person is on (address, title,
// screenshot) onto a new request.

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
/** `asks`: the planning conversation has questions waiting for the person (the row says so). */
type TicketLine = { id: number; title: string; status: PlainStatus; comments: number; mine: boolean; asks: boolean; updatedAt: string };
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
  get: (): Account[] => {
    try {
      const legacy = localStorage.getItem(LEGACY_TOKEN_KEY);
      const list = parseAccounts(localStorage.getItem(ACCOUNTS_KEY), legacy);
      if (legacy) {
        // (the single token of before becomes the list, at once: a second read must find it there)
        store.set(list);
        localStorage.removeItem(LEGACY_TOKEN_KEY);
      }
      return list;
    } catch {
      return []; // storage is off in this frame: the invitations live for this visit
    }
  },
  set: (list: Account[]) => {
    try {
      if (list.length) localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list));
      else localStorage.removeItem(ACCOUNTS_KEY);
    } catch {
      /* as above */
    }
  },
};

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
 * page drops that invitation through `onAuthLost` (told which, since the person may have moved on to another project
 * meanwhile) rather than polling on with it, which would count against the address until it's turned away.
 */
function useApi(token: string | null, onAuthLost: (message: string, token: string) => void) {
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
        if (res.status === 401 && token) onAuthLost(message, token);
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
  // the device's invitations, the one in use first; undefined: not looked yet (the first render, the server's too)
  const [accounts, setAccounts] = useState<Account[] | undefined>(undefined);
  const [me, setMe] = useState<Me | null>(null);
  // what went wrong with signing in (shown on the Join form, or in place of the page)
  const [error, setError] = useState<string | null>(null);
  // an invitation that ended while others remain: said once on the next project
  const [notice, setNotice] = useState<string | null>(null);
  const token = accounts?.[0]?.token ?? null;
  // (the list as it stands, for the callbacks the api keeps across renders)
  const held = useRef<Account[]>([]);
  const keep = useCallback((list: Account[]) => {
    held.current = list;
    store.set(list);
    setAccounts(list);
  }, []);
  const authLost = useCallback(
    (message: string, lost: string) => {
      const next = dropAccount(held.current, lost);
      if (next.length) setNotice(message);
      else setError(message);
      setMe(null);
      keep(next);
    },
    [keep],
  );
  const api = useApi(token, authLost);

  useEffect(() => {
    // a token in the address (an invitation link, or the extension's panel) joins the device's invitations and is
    // the one in use; then it leaves the address bar (and the history)
    const fromHash = () => {
      const t = tokenIn(window.location.hash);
      if (!t) return null;
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      return t;
    };
    const first = fromHash();
    const list = first ? addAccount(store.get(), first) : store.get();
    // (kept at once: in development the effect runs twice, and the second run finds the address bar empty)
    if (first) store.set(list);
    const timer = setTimeout(() => keep(list), 0);
    // (the extension's panel changes the frame's fragment for another link; same document, so only this fires)
    const onHash = () => {
      const t = fromHash();
      if (t) {
        setMe(null);
        keep(addAccount(held.current, t));
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("hashchange", onHash);
    };
  }, [keep]);

  useEffect(() => {
    if (!token) return;
    let off = false;
    api<Me>("me")
      .then((m) => {
        if (off) return;
        setMe(m);
        setError(null);
        keep(nameAccount(held.current, token, m.project.name, m.user.name));
      })
      .catch((e: ApiError) => {
        if (off || e.status === 401) return; // (a 401 dropped the invitation already)
        setError(e.message);
      });
    return () => {
      off = true;
    };
  }, [token, api, keep]);

  /** Use this invitation (one just pasted, or another of the device's): the page starts over on its project. */
  const use = (t: string) => {
    if (t === token) return;
    setMe(null);
    setError(null);
    keep(addAccount(held.current, t));
  };

  if (accounts === undefined) return <Centered><Loader2 className="size-5 animate-spin text-muted-foreground" /></Centered>;
  if (!token) return <Join error={error} onToken={use} />;
  if (!me) return <Centered>{error ? <p className="text-sm text-destructive">{error}</p> : <Loader2 className="size-5 animate-spin text-muted-foreground" />}</Centered>;
  return (
    <Signed
      key={token}
      me={me}
      api={api}
      accounts={accounts}
      notice={notice}
      onNoticeSeen={() => setNotice(null)}
      onUse={use}
      onLeave={() => {
        keep([]);
        setMe(null);
      }}
    />
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-dvh items-center justify-center p-6">{children}</div>;
}

function Join({ error, onToken }: { error: string | null; onToken: (t: string) => void }) {
  return (
    <Centered>
      <LinkForm error={error} onToken={onToken} title="Spiridush Portal" lead="Open the invitation link you were sent, or paste it here." />
    </Centered>
  );
}

/** Where an invitation link is pasted: the first one (Join), or another project's from the header. */
function LinkForm({ error, onToken, title, lead, onCancel }: { error: string | null; onToken: (t: string) => void; title: string; lead: string; onCancel?: () => void }) {
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);
  return (
    <form
      className="w-full max-w-sm space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        const t = tokenIn(text);
        if (t) onToken(t);
        else setBad(true);
      }}
    >
      <h1 className="text-lg font-semibold">{title}</h1>
      <p className="text-sm text-muted-foreground">{lead}</p>
      <Input value={text} onChange={(e) => { setText(e.target.value); setBad(false); }} placeholder="https://…/portal#…" aria-label="Invitation link" autoFocus />
      {(bad || error) && <p className="text-sm text-destructive">{bad ? "That doesn't look like an invitation link." : error}</p>}
      <div className="flex gap-2">
        <Button type="submit" className={onCancel ? "" : "w-full"}>Continue</Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/**
 * The header's project: its name, and with more than one invitation on the device (or to add one) a menu to move
 * to another project or paste another link.
 */
function ProjectSwitch({ me, accounts, onUse, onAdd }: { me: Me; accounts: Account[]; onUse: (t: string) => void; onAdd: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div className="relative min-w-0">
      <button
        type="button"
        className="flex max-w-full items-center gap-1 rounded-sm text-left text-base font-semibold hover:text-foreground/80"
        aria-haspopup="menu"
        aria-expanded={open}
        title={accounts.length > 1 ? "Your other projects" : "Add another project's invitation"}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
      >
        <span className="truncate">{me.project.name}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
      </button>
      {open && (
        <div role="menu" className="absolute left-0 top-full z-20 mt-1 min-w-52 rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md" onClick={(e) => e.stopPropagation()}>
          {accounts.map((a, i) => (
            <button
              key={a.token}
              type="button"
              role="menuitemradio"
              aria-checked={i === 0}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted"
              onClick={() => {
                setOpen(false);
                onUse(a.token);
              }}
            >
              <Check className={cn("size-4 shrink-0", i === 0 ? "" : "invisible")} />
              <span className="min-w-0 flex-1 truncate">{i === 0 ? me.project.name : accountLabel(a)}</span>
              {a.user && a.user !== me.user.name && <span className="truncate text-xs text-muted-foreground">as {a.user}</span>}
            </button>
          ))}
          <div className="my-1 border-t" />
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted"
            onClick={() => {
              setOpen(false);
              onAdd();
            }}
          >
            <Plus className="size-4 shrink-0" /> Add a project…
          </button>
        </div>
      )}
    </div>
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

function Signed({ me, api, accounts, notice, onNoticeSeen, onUse, onLeave }: { me: Me; api: Api; accounts: Account[]; notice: string | null; onNoticeSeen: () => void; onUse: (t: string) => void; onLeave: () => void }) {
  const [view, setView] = useState<View>({ at: "list" });
  // pasting another project's invitation link (the header's menu)
  const [adding, setAdding] = useState(false);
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
          <h1 className="min-w-0">
            <ProjectSwitch me={me} accounts={accounts} onUse={onUse} onAdd={() => setAdding(true)} />
          </h1>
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
        {notice && (
          <div className="mb-4 flex items-start gap-2 rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200" role="status">
            <span className="flex-1">One of your invitations stopped working, so you are on {me.project.name} now. {notice}</span>
            <button type="button" className="shrink-0 rounded-sm p-0.5 hover:bg-amber-200/60 dark:hover:bg-amber-500/20" onClick={onNoticeSeen} aria-label="Dismiss">
              <X className="size-4" />
            </button>
          </div>
        )}
        {adding && (
          <div className="mb-4 rounded-md border p-4">
            <LinkForm
              error={null}
              title="Add a project"
              lead="Paste the invitation link you were sent for another project. It joins this one on this device."
              onToken={(t) => {
                setAdding(false);
                onUse(t);
              }}
              onCancel={() => setAdding(false)}
            />
          </div>
        )}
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
          <button type="button" className="underline-offset-2 hover:underline" onClick={() => confirm(accounts.length > 1 ? "Forget your invitations on this device? You'll need the links again." : "Forget your invitation on this device? You'll need the link again.") && onLeave()}>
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
  const menuRef = useRef<HTMLDivElement>(null);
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
  // the menu closes on any click elsewhere, Escape, or scrolling away (not the menu's own scroll, in a short window)
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const onScroll = (e: Event) => !menuRef.current?.contains(e.target as Node) && close();
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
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

  // (the requests being planned first: those are waiting on the person's answers; then with the owner, then the rest)
  const groups: PlainStatus[] = ["planning", "approval", "building", "requested", "done"];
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
                        {t.status === "planning" && t.asks && <span className="text-violet-700 dark:text-violet-300"> · Claude has questions for you</span>}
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
        <MenuLayer
          ref={menuRef}
          at={menu}
          role="menu"
          className="min-w-40 rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md"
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
        </MenuLayer>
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
  // The answers just sent to the planning's questions (their numbers, and whether the last turn had failed then):
  // Claude's next turn starts a moment after the server takes them, so until the ticket shows it under way (busy,
  // the questions changed, the stage moved on, or a failure that wasn't there before) the page says it is thinking
  // rather than offering the same questions again.
  const [answered, setAnswered] = useState<{ key: string; failed: boolean } | null>(null);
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
  const pendingKey = ticket?.planning?.pending.map((q) => q.n).join(",") ?? "";
  const awaitingTurn = !!answered && !!ticket?.planning && ticket.planning.stage === "asking" && answered.key === pendingKey && !(ticket.planning.failed && !answered.failed);
  // (every 10 s; every 3 s while Claude writes its next turn of the planning)
  const thinking = (!!ticket?.planning && ticket.planning.stage === "asking" && (ticket.planning.busy || ticket.planning.round === 0)) || awaitingTurn;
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
            sent={awaitingTurn}
            canAnswer={me.can.comment}
            canSkip={ticket.mine}
            busy={busy}
            onAnswer={(text) => {
              // (thinking from the tap on, not from the next poll)
              setAnswered({ key: pendingKey, failed: ticket.planning?.failed ?? false });
              return act(async () => {
                const form = new FormData();
                form.set("body", text);
                try {
                  await api(`tickets/${id}/comments`, { method: "POST", body: form });
                } catch (e) {
                  setAnswered(null);
                  throw e;
                }
              });
            }}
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
function Planning({ planning, sent, canAnswer, canSkip, busy, onAnswer, onSkip }: { planning: NonNullable<Ticket["planning"]>; /** the answers to these questions were just sent: Claude's turn is coming */ sent: boolean; canAnswer: boolean; canSkip: boolean; busy: boolean; onAnswer: (text: string) => Promise<void>; onSkip: () => Promise<void> }) {
  const [picks, setPicks] = useState<Record<number, string>>({});
  const [note, setNote] = useState("");
  const text = answersComment(planning.pending, picks, note);
  const waiting = sent || planning.busy || (planning.round === 0 && !planning.failed);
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
 * The chat, as a Spiridush bubble at the bottom right of every view: a click opens it in a floating panel, another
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

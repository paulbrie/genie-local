"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Bot, ChevronDown, LogOut, MemoryStick, PanelLeftClose, PanelLeftOpen, FolderPlus, Workflow, X } from "lucide-react";
import { useSubject } from "subjecto/react";

import { DeskNavLink, DeskVsCodeLink } from "@/components/desktop/desktop";
import { SpiridushMenu } from "@/components/desktop/desktop-menu";
import { ChiefRow } from "@/components/chief-of-staff-row";
import { fmtTokens, memoryTitle, shortBytes, termLabel, TermDot } from "@/components/nav-status";
import { isActive, NAV, NAV_HREFS, type NavItem } from "@/components/nav-items";
import { NewProjectDialog } from "@/components/new-project-dialog";
import { ProjectContextMenu } from "@/components/project-context-menu";
import { ProjectStarButton } from "@/components/project-star";
import { ThemeToggle } from "@/components/theme-toggle";
import { TerminalContextMenu } from "@/components/terminal-context-menu";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { StatusDot } from "@/components/ui/status-dot";
import { sidebarTerminals } from "@/lib/chief-of-staff";
import { BASE_PATH } from "@/lib/config";
import type { ProjectNavItem } from "@/lib/dashboard-metrics";
import { navShown, SIDEBAR_ICON, sidebarWidth, sideGlyph, VSCODE_NAV } from "@/lib/desktop";
import { sidebarProjects } from "@/lib/project-stars-core";
import { useIsMobile } from "@/lib/use-is-mobile";
import { useNavBadges } from "@/lib/use-nav-badges";
import { desk, liveWin, loadDesk, raisePath } from "@/store/desktop";
import { memoryOf, projectMemory } from "@/store/project-memory";
import { hydrateRecentBoards, recentBoards, syncRecentBoards } from "@/store/recent-boards";
import { projectStars, starredOf, syncStars } from "@/store/project-stars";
import { openRun } from "@/store/runs";
import { mobileNav } from "@/store/ui";
import { openTerminal } from "@/store/terminals";

const STORAGE_KEY = "admin.sidebar.collapsed";
/** The nav groups folded shut (by href); open by default. */
const GROUPS_KEY = "admin.sidebar.closedGroups";
/** "1" when the projects past the starred ones are unfolded; folded by default. */
const MORE_KEY = "admin.sidebar.moreProjects";

// (this browser's choice, read where it's drawn: the server draws it folded, as it was)
const moreListeners = new Set<() => void>();
function subscribeMore(fn: () => void) {
  moreListeners.add(fn);
  window.addEventListener("storage", fn);
  return () => {
    moreListeners.delete(fn);
    window.removeEventListener("storage", fn);
  };
}
function readMore(): boolean {
  try {
    return localStorage.getItem(MORE_KEY) === "1";
  } catch {
    return false;
  }
}
function writeMore(on: boolean) {
  try {
    localStorage.setItem(MORE_KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
  for (const fn of moreListeners) fn();
}

/**
 * The sidebar's rows: their icons' size (Settings: desk.sidebarSize), the indent that puts a sub-item under its
 * heading's name, and how a page (a project's, a board) opens from them: inline, unless it's popped out, when its
 * window comes to the front instead (raisePath).
 */
type Side = { size: number; sub: React.CSSProperties; openPage: (href: string, e: { preventDefault: () => void }) => void };
const SideContext = createContext<Side>({ size: SIDEBAR_ICON.default, sub: {}, openPage: () => {} });

/**
 * Collapsible left navigation rail. Holds every top-level route plus the global
 * theme + logout controls. Collapsed/expanded state persists in localStorage.
 * Its header is the Spiridush lockup (the wisp alone on the rail), which opens
 * the Spiridush menu (desktop-menu.tsx), and the collapse toggle. Settings →
 * General picks which items it shows (desk.hiddenNav, this browser's: Home and
 * Settings always) and its size; an item's right-click hides it too. Lit is the
 * page inline (Home at "/", or while the page floats over it, live), a dot by
 * the apps popped out as windows (desktop.tsx's DeskNavLink).
 */
export function AppSidebar() {
  const pathname = usePathname();
  const [live] = useSubject(liveWin);
  // what's lit: the page inline; Home while the page floats over it, live
  const current = live && live.path.split("?")[0] === pathname ? "/" : pathname;
  const [{ sidebarSize, hiddenNav }] = useSubject(desk);
  // (what this browser chose)
  useEffect(() => loadDesk(NAV_HREFS), []);
  const size = sidebarSize ?? SIDEBAR_ICON.default;
  // the items it shows, a group's children too (a group with none left is a plain item)
  const nav = useMemo(
    () =>
      NAV.filter((i) => navShown(hiddenNav, i.href)).map((i) =>
        i.children ? { ...i, children: i.children.filter((c) => navShown(hiddenNav, c.href)) } : i,
      ),
    [hiddenNav],
  );
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen] = useSubject(mobileNav);
  const isMobile = useIsMobile();
  // The icon-rail collapse is a desktop affordance; on mobile the sidebar is a
  // full-width off-canvas drawer, so it never uses the rail.
  const rail = collapsed && !isMobile;
  const closeMobile = () => mobileNav.next(false);
  const { dockerStats, liveRuns, terms, badgeOf } = useNavBadges(pathname);
  // Under Terminals: the Chief of Staff on its own row, whatever it's doing, then the others at work (chief-of-staff.ts)
  const termRows = useMemo(() => sidebarTerminals(terms), [terms]);
  const termCount = (termRows.chief ? 1 : 0) + termRows.others.length;
  const side = useMemo<Side>(
    () => ({
      size,
      // (28 px in at the default size)
      sub: { paddingLeft: sideGlyph(size) + 13 },
      openPage: (href, e) => {
        if (raisePath(href)) e.preventDefault();
      },
    }),
    [size],
  );
  const [boards] = useSubject(recentBoards);
  // The boards last opened on this browser, as sub-items under Boards: their
  // names refreshed (and archived ones dropped) from the board list.
  useEffect(() => {
    hydrateRecentBoards();
    fetch(`${BASE_PATH}/api/boards`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((list) => Array.isArray(list) && syncRecentBoards(list))
      .catch(() => {});
  }, []);

  const [closedGroups, setClosedGroups] = useState<string[]>([]);

  // Restore persisted state after mount (avoids SSR/client mismatch).
  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(STORAGE_KEY) === "1");
      const g = JSON.parse(localStorage.getItem(GROUPS_KEY) ?? "[]");
      if (Array.isArray(g)) setClosedGroups(g.filter((x): x is string => typeof x === "string"));
    } catch {
      /* private mode / no storage — keep default */
    }
  }, []);

  const toggleGroup = (href: string) =>
    setClosedGroups((cur) => {
      const next = cur.includes(href) ? cur.filter((h) => h !== href) : [...cur, href];
      try {
        localStorage.setItem(GROUPS_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });

  function toggle() {
    setCollapsed((c) => {
      const next = !c;
      try {
        localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }

  async function logout() {
    await fetch(`${BASE_PATH}/api/logout`, { method: "POST" }).catch(() => {});
    window.location.assign(`${BASE_PATH}/login`);
  }

  // The login page renders without app chrome.
  if (pathname === "/login") return null;

  return (
    <SideContext value={side}>
      {/* Scrim behind the mobile drawer (below md only). */}
      {mobileOpen && (
        <div
          onClick={closeMobile}
          aria-hidden
          className="fixed inset-0 z-40 bg-black/50 md:hidden"
        />
      )}
      <aside
        // (as wide as its icons need; a layer over the content area's. The Spiridush menu opens in the menus' layer, over
        // the terminal windows too: desktop-menu.tsx)
        style={{ "--side-w": `${sidebarWidth(size, rail)}px` } as React.CSSProperties}
        className={`fixed inset-y-0 left-0 z-50 flex h-screen w-60 shrink-0 flex-col border-r bg-background/95 transition-transform duration-200 md:static md:z-40 md:w-(--side-w) md:transition-[width] ${
          mobileOpen ? "translate-x-0" : "-translate-x-full md:translate-x-0"
        }`}
      >
        <div className={`flex h-10 shrink-0 items-center gap-2 border-b ${rail ? "justify-center px-2" : "px-3"}`}>
          {/* The Spiridush lockup (the wisp alone on the rail), opening the Spiridush menu. */}
          <SpiridushMenu rail={rail} onPick={closeMobile} />
          {/* Collapse toggle — not on the phone's drawer (on the rail, the footer's expands). */}
          <button
            onClick={toggle}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand" : "Collapse"}
            className={`ml-auto text-muted-foreground transition-colors hover:text-foreground ${rail ? "hidden" : "hidden md:block"}`}
          >
            {collapsed ? (
              <PanelLeftOpen className="size-4" />
            ) : (
              <PanelLeftClose className="size-4" />
            )}
          </button>
          {/* Close — mobile drawer only. */}
          <button
            onClick={closeMobile}
            aria-label="Close navigation"
            className="ml-auto text-muted-foreground transition-colors hover:text-foreground md:hidden"
          >
            <X className="size-5" />
          </button>
        </div>

      {/* Scrollbar hidden at rest, shown on hover (globals.css scrollbar-hover). */}
      <nav className="scrollbar-hover flex flex-1 flex-col gap-px overflow-x-hidden overflow-y-auto p-1.5">
        {nav.map((item) => {
          if (item.href === "/projects")
            return (
              <ProjectsGroup
                key={item.href}
                item={item}
                pathname={current}
                rail={rail}
                open={!closedGroups.includes(item.href) || current.startsWith("/projects/")}
                onToggle={() => toggleGroup(item.href)}
                onNavigate={closeMobile}
              />
            );
          if (item.children?.length)
            return (
              <NavGroup
                key={item.href}
                item={item}
                pathname={current}
                rail={rail}
                // a group with the page you're on stays open
                open={!closedGroups.includes(item.href) || item.children.some((c) => isActive(c, current))}
                onToggle={() => toggleGroup(item.href)}
                onNavigate={closeMobile}
              />
            );
          const active = isActive(item, current);
          // Numeric count drives the collapsed-rail pill; Docker also gets a
          // wider text badge (count · memory) in the expanded sidebar.
          const badge = badgeOf(item.href);
          const badgeText =
            item.href === "/docker" && dockerStats?.running
              ? `${dockerStats.running} · ${fmtBytes(dockerStats.memBytes)}`
              : badge;
          // Boards and Terminals fold their sub-items like Projects (the same remembered closedGroups)
          const subCount =
            item.href === "/boards" ? boards.length : item.href === "/terminals" ? termCount : 0;
          const foldable = !rail && subCount > 0;
          const folded = foldable && closedGroups.includes(item.href);
          return (
            <div key={item.href}>
              <div className="flex items-center">
              <DeskNavLink item={item} size={size} rail={rail} active={active} badge={badge} onClick={closeMobile}>
                {/* a foldable group counts what it lists, plainly, as Projects does; the pill is for live counts on plain rows and the rail */}
                {foldable && <span className="ml-auto text-xs tabular-nums opacity-60">{subCount}</span>}
                {badge != null && !foldable && (
                  <span className="ml-auto flex h-5 min-w-5 items-center justify-center rounded-full bg-primary/15 px-1.5 text-xs font-medium whitespace-nowrap text-primary">
                    {badgeText}
                  </span>
                )}
              </DeskNavLink>
              {foldable && (
                <button
                  type="button"
                  onClick={() => toggleGroup(item.href)}
                  aria-expanded={!folded}
                  aria-label={`${folded ? "Unfold" : "Fold"} ${item.label}`}
                  title={folded ? "Unfold" : "Fold"}
                  className="mr-1 rounded p-0.5 text-muted-foreground opacity-70 hover:bg-accent hover:opacity-100"
                >
                  <ChevronDown className={`size-3.5 transition-transform ${folded ? "-rotate-90" : ""}`} />
                </button>
              )}
              </div>

              {/* Live agent/pipeline runs, as sub-items under Agents. Clicking
                  opens (or un-minimizes) the run's window in the global dock. */}
              {item.href === "/agents" && !rail && liveRuns.length > 0 && (
                <div className="mt-px flex flex-col gap-px">
                  {liveRuns.map((r) => {
                    const KindIcon = r.kind === "pipeline" ? Workflow : Bot;
                    return (
                      <button
                        key={r.runId}
                        type="button"
                        onClick={() => {
                          openRun(r.runId);
                          closeMobile();
                        }}
                        title={`Open ${r.name}${
                          r.kind === "pipeline"
                            ? ` — ${r.stepsDone}/${r.stepsTotal}`
                            : ""
                        }`}
                        style={side.sub}
                        className="flex items-center gap-2 rounded-md py-0.5 pr-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                      >
                        <StatusDot color="bg-emerald-500" pulse size="sm" />
                        <KindIcon className="size-3 shrink-0 opacity-70" />
                        <span className="truncate">{r.name}</span>
                        {r.kind === "pipeline" && r.stepsTotal > 0 && (
                          <span className="ml-auto shrink-0 tabular-nums opacity-70">
                            {r.stepsDone}/{r.stepsTotal}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* The boards last opened here, as sub-items under Boards. */}
              {item.href === "/boards" && !rail && !folded && boards.length > 0 && (
                <div className="mt-px flex flex-col gap-px">
                  {boards.map((b) => {
                    const here = current === `/boards/${b.id}`;
                    return (
                      <Link
                        key={b.id}
                        href={`/boards/${b.id}`}
                        onClick={closeMobile}
                        onNavigate={(e) => side.openPage(`/boards/${b.id}`, e)}
                        aria-current={here ? "page" : undefined}
                        title={b.title}
                        style={side.sub}
                        className={`flex items-center gap-2 rounded-md py-0.5 pr-2 text-xs transition-colors ${
                          here
                            ? "font-medium text-foreground"
                            : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                        }`}
                      >
                        <span className="truncate">{b.title}</span>
                      </Link>
                    );
                  })}
                </div>
              )}

              {/* Currently-working terminals, as sub-items under Terminals, the
                  Chief of Staff first on a row of its own whatever it's doing.
                  Clicking opens (or un-minimizes) the tmux window in the dock;
                  right-click: Open / Set as or Remove as Chief of Staff / Delete. */}
              {item.href === "/terminals" &&
                !rail &&
                !folded &&
                termCount > 0 && (
                  <div className="mt-px flex flex-col gap-px">
                    {termRows.chief && (
                      <ChiefRow
                        t={termRows.chief}
                        padLeft={side.sub.paddingLeft}
                        listed={!isMobile || mobileOpen}
                        onOpen={() => {
                          openTerminal(termRows.chief!.name);
                          closeMobile();
                        }}
                        onNavigate={closeMobile}
                      />
                    )}
                    {termRows.others.map((t) => (
                      <TerminalContextMenu
                        key={t.name}
                        name={t.name}
                        claude={t.status.startsWith("claude")}
                        onNavigate={closeMobile}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            openTerminal(t.name);
                            closeMobile();
                          }}
                          title={
                            (t.tokens
                              ? `Open ${t.name} — ${termLabel(t.status)}${t.background ? ` (${t.background})` : ""} · ↑ ${t.tokens.input.toLocaleString()} / ↓ ${t.tokens.output.toLocaleString()} tokens this session`
                              : `Open ${t.name} — ${termLabel(t.status)}${t.background ? ` (${t.background})` : ""}`) +
                            (t.memBytes ? ` · ${shortBytes(t.memBytes)} in memory` : "")
                          }
                          style={side.sub}
                          className="flex w-full min-w-0 items-center gap-2 rounded-md py-0.5 pr-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                        >
                          <TermDot status={t.status} />
                          <span className="min-w-0 truncate">{t.name}</span>
                          {t.tokens && t.tokens.total > 0 && (
                            <span className="ml-auto shrink-0 font-mono tabular-nums opacity-70">
                              {fmtTokens(t.tokens.total)}
                            </span>
                          )}
                          {/* what it and everything it started have in memory (PSS) */}
                          {!!t.memBytes && (
                            <span
                              className={`flex shrink-0 items-center gap-0.5 font-mono text-[10px] tabular-nums opacity-70 ${t.tokens && t.tokens.total > 0 ? "" : "ml-auto"}`}
                              data-testid={`terminal-mem-${t.name}`}
                            >
                              <MemoryStick className="size-2.5" />
                              {shortBytes(t.memBytes)}
                            </span>
                          )}
                        </button>
                      </TerminalContextMenu>
                    ))}
                  </div>
                )}
            </div>
          );
        })}

        {/* VS Code (code-server) — lives outside the /admin basePath, so a raw
            <a> (Next <Link> would prefix it with basePath). Gated by the admin
            session cookie in nginx. */}
        {navShown(hiddenNav, VSCODE_NAV) && <DeskVsCodeLink size={size} rail={rail} onClick={closeMobile} />}
      </nav>

        <div
          className={`flex shrink-0 items-center gap-1 border-t p-1.5 ${
            rail ? "flex-col" : ""
          }`}
        >
          <ThemeToggle />
          <button
            onClick={logout}
            title="Logout"
            className={`flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px] leading-5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground ${
              rail ? "justify-center" : "flex-1"
            }`}
          >
            <LogOut className="size-[15px] shrink-0" />
            {!rail && <span>Logout</span>}
          </button>
          {/* Expand — on the rail, where the header has only the wisp (it opens the menu). */}
          {rail && (
            <button
              onClick={toggle}
              aria-label="Expand sidebar"
              title="Expand"
              className="hidden rounded-md px-2.5 py-1.5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground md:block"
            >
              <PanelLeftOpen className="size-[15px]" />
            </button>
          )}
        </div>
      </aside>
    </SideContext>
  );
}

/** Compact byte size for the Docker badge: 1_610_612_736 → "1.5 GB". */
function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/**
 * A collapsible nav group: its row links to the group's own page (Team → the
 * Teams page), the chevron folds it, and its sub-items sit under it, the one
 * you're on highlighted. On the icon rail the sub-items show as icons.
 */
function NavGroup({
  item,
  pathname,
  rail,
  open,
  onToggle,
  onNavigate,
}: {
  item: NavItem;
  pathname: string;
  rail: boolean;
  open: boolean;
  onToggle: () => void;
  onNavigate: () => void;
}) {
  const side = useContext(SideContext);
  // (its apps are the sidebar's like any, a group's items set in)
  const row = (it: NavItem, sub: boolean) => (
    <div key={it.href} className="flex">
      <DeskNavLink
        item={it}
        size={side.size}
        rail={rail}
        active={isActive(it, pathname)}
        indent={sub && !rail ? sideGlyph(side.size) + 3 : 0}
        onClick={onNavigate}
      />
    </div>
  );
  if (rail)
    return (
      <div className="flex flex-col gap-px">
        {row(item, false)}
        {item.children!.map((c) => row(c, true))}
      </div>
    );
  return (
    <div>
      <div className="flex items-center">
        <DeskNavLink item={item} size={side.size} rail={false} active={isActive(item, pathname)} onClick={onNavigate} />
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-label={`${open ? "Fold" : "Unfold"} ${item.label}`}
          title={open ? "Fold" : "Unfold"}
          className="mr-1 rounded p-0.5 text-muted-foreground opacity-70 hover:bg-accent hover:opacity-100"
        >
          <ChevronDown className={`size-3.5 transition-transform ${open ? "" : "-rotate-90"}`} />
        </button>
      </div>
      {open && <div className="mt-px flex flex-col gap-px">{item.children!.map((c) => row(c, true))}</div>}
    </div>
  );
}

/**
 * Projects, with the projects as its sub-items (like the terminals under
 * Terminals): a dot when one of its apps is running, and its tickets to do.
 * The list comes from /api/projects, refreshed on navigation and every 30 s.
 * The starred ones come first, then a row ("31 more") that unfolds the rest,
 * folded unless this browser unfolded it (project-stars-core.ts sidebarProjects);
 * the project open now stays in sight. A row's star is in its left margin.
 */
function ProjectsGroup({
  item,
  pathname,
  rail,
  open,
  onToggle,
  onNavigate,
}: {
  item: NavItem;
  pathname: string;
  rail: boolean;
  open: boolean;
  onToggle: () => void;
  onNavigate: () => void;
}) {
  const side = useContext(SideContext);
  const [list, setList] = useState<ProjectNavItem[] | null>(null);
  const [memory] = useSubject(projectMemory);
  const [stars] = useSubject(projectStars);
  const more = useSyncExternalStore(subscribeMore, readMore, () => false);
  // the project open now (its page inline or popped out live), kept in sight while the rest is folded
  const here = usePathname().match(/^\/projects\/([^/]+)/)?.[1];
  // Bumped after a script is started / stopped from a project's menu, or a project is created.
  const [reload, setReload] = useState(0);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const askedAt = Date.now();
        const res = await fetch(`${BASE_PATH}/api/projects`, { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as { projects: ProjectNavItem[] };
        syncStars(json.projects, askedAt);
        if (active) setList(json.projects);
      } catch {
        /* ignore: keep the last list */
      }
    };
    void load();
    // After a start / stop: now, and again once the server has bound its port.
    const soon = reload ? setTimeout(load, 2500) : undefined;
    const id = setInterval(load, 30_000);
    return () => {
      active = false;
      clearInterval(id);
      clearTimeout(soon);
    };
  }, [pathname, reload]);

  const active = isActive(item, pathname);

  // The app's own row (its right-click has New project… too), and the fold; the icon rail has no room for a dozen
  // names: just the Projects page, lit for any project's.
  const head = (
    <>
      <div className="flex items-center">
        <DeskNavLink
          item={item}
          size={side.size}
          rail={rail}
          active={rail ? active || pathname.startsWith("/projects/") : active}
          onClick={onNavigate}
          menu={
            <ContextMenuItem onClick={() => setCreating(true)}>
              <FolderPlus /> New project…
            </ContextMenuItem>
          }
        >
          {list && <span className="ml-auto text-xs tabular-nums opacity-60">{list.length}</span>}
        </DeskNavLink>
        {!rail && (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            aria-label={`${open ? "Fold" : "Unfold"} ${item.label}`}
            title={open ? "Fold" : "Unfold"}
            className="mr-1 rounded p-0.5 text-muted-foreground opacity-70 hover:bg-accent hover:opacity-100"
          >
            <ChevronDown className={`size-3.5 transition-transform ${open ? "" : "-rotate-90"}`} />
          </button>
        )}
      </div>
      {creating && <NewProjectDialog onClose={() => setCreating(false)} onCreated={() => setReload((n) => n + 1)} />}
    </>
  );
  if (rail) return head;

  // The starred first; the rest behind the "N more" row (none with nothing starred: the whole list as ever).
  const starred = (slug: string) => starredOf(stars, slug, list?.find((p) => p.slug === slug)?.starred);
  const groups = list
    ? sidebarProjects(list, starred, { expanded: more, open: list.find((p) => encodeURIComponent(p.slug) === here)?.slug ?? null })
    : null;
  // (the star sits in the margin left of the row's dot, under the heading's icon)
  const starLeft = Math.max(0, (Number(side.sub.paddingLeft) || 28) - 22);

  const row = (p: ProjectNavItem) => {
    const href = `/projects/${encodeURIComponent(p.slug)}`;
    const on = pathname === href || pathname.startsWith(`${href}/`);
    // what it has in memory now (store/project-memory), red past its limit
    const mem = memoryOf(memory, p.slug);
    const limit = memory?.limits[p.slug];
    const over = !!mem && !!limit && mem.bytes > limit * 1024 * 1024;
    const memText = mem && mem.bytes > 0 ? shortBytes(mem.bytes) : null;
    return (
      // Right-click: the project's tabs, and its scripts.
      <ProjectContextMenu
        key={p.slug}
        slug={p.slug}
        ports={p.ports ?? []}
        starred={p.starred}
        onNavigate={onNavigate}
        onChanged={() => setReload((n) => n + 1)}
      >
        <div className="star-row">
          <Link
            href={href}
            onClick={onNavigate}
            onNavigate={(e) => side.openPage(href, e)}
            aria-current={on ? "page" : undefined}
            style={side.sub}
            title={`${p.slug}${p.running ? ` · running${(p.ports ?? []).length ? ` on :${(p.ports ?? []).join(", :")}` : ""}` : ""}${mem ? ` · ${memoryTitle(mem)}${limit ? ` (limit ${shortBytes(limit * 1024 * 1024)})` : ""}` : ""} · ${p.openTasks} ticket${p.openTasks === 1 ? "" : "s"} to do${p.inProgress ? ` (${p.inProgress} in progress)` : ""}`}
            className={`flex items-center gap-2 rounded-md py-0.5 pr-2 text-xs transition-colors ${
              on ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
            }`}
          >
            <StatusDot
              color={p.running ? "bg-emerald-500" : "bg-muted-foreground/30"}
              pulse={p.running}
              size="sm"
              label={p.running ? "Running" : "Not running"}
            />
            <span className="truncate">{p.slug}</span>
            {(p.ports ?? []).length > 0 && (
              <span className="ml-auto shrink-0 font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                :{(p.ports ?? []).join(" :")}
              </span>
            )}
            {memText && (
              <span
                className={`shrink-0 font-mono text-[10px] tabular-nums ${(p.ports ?? []).length > 0 ? "" : "ml-auto"} ${over ? "font-semibold text-destructive" : "opacity-70"}`}
                data-testid={`project-mem-${p.slug}`}
              >
                {memText}
              </span>
            )}
            {p.openTasks > 0 && (
              <span className={`shrink-0 tabular-nums opacity-70 ${(p.ports ?? []).length > 0 || memText ? "" : "ml-auto"}`}>
                {p.openTasks}
              </span>
            )}
          </Link>
          {/* (beside the link, not in it: a click here stars, it doesn't go there) */}
          <ProjectStarButton slug={p.slug} starred={p.starred} variant="row" left={starLeft} />
        </div>
      </ProjectContextMenu>
    );
  };

  return (
    <div>
      {head}
      {open && groups && (
        <div className="mt-px flex flex-col gap-px">
          {/* (one keyed list: a row starred or unstarred moves, rather than being drawn anew, so it keeps the focus) */}
          {[
            ...groups.top.map(row),
            groups.folds && (
              <button
                key="more"
                type="button"
                onClick={() => writeMore(!more)}
                aria-expanded={more}
                title={more ? `Fold the other ${groups.more} away` : `Show the other ${groups.more}${groups.moreRunning ? `, ${groups.moreRunning} running` : ""}`}
                style={side.sub}
                className="star-more"
              >
                <ChevronDown className="star-more-chevron" aria-hidden />
                <span>{groups.more} more</span>
                {/* (folded: whether any of them runs, as their dots would say) */}
                {!more && groups.moreRunning > 0 && (
                  <span className="star-more-running">
                    <StatusDot color="bg-emerald-500" size="sm" />
                    {groups.moreRunning} running
                  </span>
                )}
              </button>
            ),
            ...groups.below.map(row),
          ]}
        </div>
      )}
    </div>
  );
}

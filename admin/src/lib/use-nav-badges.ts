"use client";

import { useCallback, useEffect, useState } from "react";
import { useSubject } from "subjecto/react";

import type { WispMotion } from "@/brand/spiridus";
import { BASE_PATH } from "@/lib/config";
import { usePeerBadge } from "@/lib/use-peer-badge";
import { activeRuns } from "@/store/runs";
import { liveTerminals } from "@/store/terminals";

/** The window event the /chief page sends with the count of decisions waiting, each time it reads them. */
export const CHIEF_WAITING_EVENT = "spiridus:chief-waiting";
/** The window event the /chief page sends once this person looked at a stream: the tab's count asked again now. */
export const CHIEF_RECOUNT_EVENT = "spiridus:chief-recount";

/**
 * The live counts the sidebar shows on its items (its pills, in either
 * interface): running Chrome instances, running containers and their memory,
 * active agent runs, terminals at work (and every terminal, `terms`, for the
 * sidebar's list), the Chief of Staff's decisions waiting for an answer, the
 * outside agents' messages unanswered (and whether this viewer may see Agent to
 * Agent at all). Polls off the login page, afresh on each navigation.
 */
export function useNavBadges(pathname: string) {
  const [chromeCount, setChromeCount] = useState<number | null>(null);
  const [dockerStats, setDockerStats] = useState<{
    running: number;
    memBytes: number;
  } | null>(null);
  const [runs] = useSubject(activeRuns);
  // Currently-active runs (kept fresh by <RunDock>), shown as sub-items.
  const liveRuns = runs.filter(
    (r) => r.running || r.state === "running" || r.state === "starting",
  );
  const [terms] = useSubject(liveTerminals);
  // "Currently working" = anything not sitting idle at a shell prompt.
  const workingTerms = terms.filter((t) => t.status !== "idle");

  // Live count of running Chrome instances, shown as a badge on the nav item.
  useEffect(() => {
    if (pathname === "/login") return;
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(`${BASE_PATH}/api/chrome`, {
          cache: "no-store",
        });
        if (!res.ok) return;
        const json = await res.json();
        if (active) setChromeCount((json.instances ?? []).length);
      } catch {
        /* ignore */
      }
    };
    void load();
    const id = setInterval(load, 7000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [pathname]);

  // Live running-container count + memory, shown as a badge on the Docker item.
  // `docker stats` is slower than a plain list, so this polls on its own timer.
  useEffect(() => {
    if (pathname === "/login") return;
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(`${BASE_PATH}/api/docker/stats`, {
          cache: "no-store",
        });
        if (!res.ok) {
          if (active) setDockerStats(null);
          return;
        }
        const json = await res.json();
        if (active)
          setDockerStats({
            running: json.running ?? 0,
            memBytes: json.memBytes ?? 0,
          });
      } catch {
        /* ignore */
      }
    };
    void load();
    const id = setInterval(load, 10000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [pathname]);

  // The Chief of Staff's decisions waiting for an answer (open, not put off), on its item (/api/chief/count; the
  // /chief page says it at once, CHIEF_WAITING_EVENT, as it reads them every 5 s). The same answer gives the browser
  // tab's count (title-badge.ts): the chief's chat answers to this person not looked at, and whether they're an admin.
  // Asked in a hidden tab too, as the tab's count is for when one is elsewhere (browsers space a hidden tab's timers:
  // within a second at first, about once a minute after five minutes hidden in Chrome).
  const [chiefWaiting, setChiefWaiting] = useState(0);
  const [chiefAnswers, setChiefAnswers] = useState(0);
  const [chiefAdmin, setChiefAdmin] = useState<boolean | null>(null);
  useEffect(() => {
    const told = (e: Event) => setChiefWaiting(Number((e as CustomEvent<number>).detail) || 0);
    window.addEventListener(CHIEF_WAITING_EVENT, told);
    return () => window.removeEventListener(CHIEF_WAITING_EVENT, told);
  }, []);
  useEffect(() => {
    if (pathname === "/login") return;
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(`${BASE_PATH}/api/chief/count`, { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as { waiting?: number; answers?: number; admin?: boolean };
        if (!active) return;
        setChiefWaiting(json.waiting ?? 0);
        setChiefAnswers(json.answers ?? 0);
        setChiefAdmin(typeof json.admin === "boolean" ? json.admin : null);
      } catch {
        /* ignore */
      }
    };
    void load();
    const id = setInterval(load, 15000);
    const again = () => void load();
    window.addEventListener(CHIEF_RECOUNT_EVENT, again);
    return () => {
      active = false;
      clearInterval(id);
      window.removeEventListener(CHIEF_RECOUNT_EVENT, again);
    };
  }, [pathname]);

  // outside agents' messages with no answer yet (Agent to Agent; the item only for the server's admins)
  const peer = usePeerBadge(pathname);

  /** The numeric count an item shows, or null. */
  const badgeOf = (href: string): number | null =>
    href === "/chief" && chiefWaiting
      ? chiefWaiting
      : href === "/agent-to-agent"
      ? peer.unanswered
      : href === "/chrome" && chromeCount
      ? chromeCount
      : href === "/agents" && liveRuns.length
        ? liveRuns.length
        : href === "/terminals" && workingTerms.length
          ? workingTerms.length
          : href === "/docker" && dockerStats?.running
            ? dockerStats.running
            : null;

  /** Whether the sidebar may list an item: Agent to Agent only once its badge's answer says this is an admin. */
  const peerAllowed = peer.allowed;
  const navAllowed = useCallback((href: string): boolean => href !== "/agent-to-agent" || peerAllowed, [peerAllowed]);

  return { dockerStats, liveRuns, workingTerms, terms, badgeOf, navAllowed, chief: { waiting: chiefWaiting, answers: chiefAnswers, admin: chiefAdmin } };
}

/**
 * The wisp's state (brand motion): looking for you while an agent waits on
 * you, flickering while one works, else idle blinking; a wink on hover.
 */
export function useWispState() {
  const [terms] = useSubject(liveTerminals);
  const waitingOn = terms.filter((t) => t.status === "claude-input").length;
  // (work running in the background after the turn counts as working)
  const working = terms.filter((t) => t.status === "claude-working" || t.status === "claude-background").length;
  const [winking, setWinking] = useState(false);
  const wink = () => {
    if (winking) return;
    setWinking(true);
    setTimeout(() => setWinking(false), 900);
  };
  const motion: WispMotion = winking ? "wink" : waitingOn ? "look" : working ? "flicker" : "blink";
  const title = waitingOn
    ? `${waitingOn} agent${waitingOn === 1 ? " is" : "s are"} waiting for you`
    : working
      ? `${working} agent${working === 1 ? "" : "s"} working`
      : "All quiet";
  return { motion, title, wink };
}

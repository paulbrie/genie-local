"use client";

import { useEffect, useState } from "react";

import { BASE_PATH } from "@/lib/config";
import { PAGE_LIMITS } from "@/lib/peers/threads-view";

/**
 * The Agent to Agent item's badge (use-nav-badges.ts): how many of the outside agents' messages have no answer from
 * the Chief of Staff yet (a revoked key's left out: nothing can answer it). Asked every 30 s and on each navigation,
 * never on the login page; none before the peers' migration. The item is for the server's admins only: `allowed` once
 * the count is answered, not after a 403 (a member) or before the first answer, so a member never sees the item.
 */
export function usePeerBadge(pathname: string): { unanswered: number | null; allowed: boolean } {
  const [count, setCount] = useState<number | null>(null);
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    if (pathname === "/login") return;
    let active = true;
    const load = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch(`${BASE_PATH}/api/agent-to-agent?view=badge`, { cache: "no-store" });
        if (res.status === 401 || res.status === 403) {
          if (active) {
            setAllowed(false);
            setCount(null);
          }
          return;
        }
        if (!res.ok) return;
        const json = (await res.json()) as { unanswered?: number };
        if (!active) return;
        setAllowed(true);
        setCount(typeof json.unanswered === "number" && json.unanswered > 0 ? json.unanswered : null);
      } catch {
        /* ignore */
      }
    };
    void load();
    const id = setInterval(load, PAGE_LIMITS.badgeEveryMs);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [pathname]);
  return { unanswered: count, allowed };
}

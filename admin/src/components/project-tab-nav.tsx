"use client";

import Link from "next/link";
import { useRouter, useSelectedLayoutSegment } from "next/navigation";
import { useEffect, useRef } from "react";

const storageKey = (slug: string) => `admin:project-tab:${slug}`;

/**
 * The project's tabs as links (/projects/<slug>/scripts, /tasks, /notes,
 * /git), styled like the tab list. The tab in use is remembered per project so
 * /projects/<slug> reopens it (ProjectTabRedirect). On a phone the strip is wider
 * than the screen: it scrolls sideways (no scrollbar, bleeding into the page's
 * gutters so it runs edge to edge) and the tab in use is brought into view.
 */
export function ProjectTabNav({
  slug,
  tabs,
}: {
  slug: string;
  tabs: { id: string; label: string }[];
}) {
  const segment = useSelectedLayoutSegment();
  const active = tabs.some((t) => t.id === segment) ? segment : null;
  const strip = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;
    try {
      localStorage.setItem(storageKey(slug), active);
    } catch {
      /* storage blocked: the tab just isn't remembered */
    }
  }, [slug, active]);

  // The tab in use centred in the strip when the strip overflows (a phone); nothing to do when it fits.
  useEffect(() => {
    const el = strip.current;
    const tab = el?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!el || !tab || el.scrollWidth <= el.clientWidth) return;
    el.scrollTo({ left: tab.offsetLeft - (el.clientWidth - tab.offsetWidth) / 2 });
  }, [active]);

  return (
    <div
      ref={strip}
      className="-mx-6 flex overflow-x-auto [scrollbar-width:none] md:mx-0 md:overflow-visible [&::-webkit-scrollbar]:hidden"
    >
      <nav
        aria-label="Project sections"
        className="mx-6 inline-flex h-8 w-max shrink-0 items-center rounded-lg bg-muted p-[3px] text-muted-foreground md:mx-0"
      >
        {tabs.map((t) => (
          <Link
            key={t.id}
            href={`/projects/${encodeURIComponent(slug)}/${t.id}`}
            aria-current={t.id === active ? "page" : undefined}
            className={`inline-flex h-full items-center rounded-md px-2 text-sm font-medium whitespace-nowrap transition-colors hover:text-foreground ${
              t.id === active ? "bg-background text-foreground shadow-sm" : ""
            }`}
          >
            {t.label}
          </Link>
        ))}
      </nav>
    </div>
  );
}

/** /projects/<slug>: go to the tab used last on this project (Scripts at first). */
export function ProjectTabRedirect({ slug, tabs }: { slug: string; tabs: string[] }) {
  const router = useRouter();
  useEffect(() => {
    let tab: string | null = null;
    try {
      tab = localStorage.getItem(storageKey(slug));
    } catch {
      /* storage blocked */
    }
    router.replace(
      `/projects/${encodeURIComponent(slug)}/${tab && tabs.includes(tab) ? tab : tabs[0]}`,
    );
  }, [router, slug, tabs]);
  return null;
}

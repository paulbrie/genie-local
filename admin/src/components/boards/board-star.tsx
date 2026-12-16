"use client";

import Link from "next/link";
import { Star } from "lucide-react";
import { useSubject } from "subjecto/react";

// (the toggle's look and the sidebar row's are the project stars', project-star.css; the rest is board-star.css)
import "@/components/project-star.css";
import "./board-star.css";

import type { SidebarBoard } from "@/lib/board-stars-core";
import { boardStars, boardStarredOf, setBoardStar } from "@/store/board-stars";

/** Whether a board is starred, live (store/board-stars.ts); `fallback` until a list has said. */
export function useBoardStarred(id: number, fallback = false): boolean {
  const [stars] = useSubject(boardStars);
  return boardStarredOf(stars, id, fallback);
}

const VARIANT = { row: "star-row-toggle", card: "board-card-star", tab: "board-tab-star" } as const;

/**
 * The star that stars or unstars a board (a toggle: its pressed state is whether it's starred): on its sidebar row
 * (`row`, in the margin left of the row, `left` px from its edge), on its card on the Boards page (`card`), or in its
 * tab, the open board's header (`tab`).
 */
export function BoardStarButton({
  id,
  title,
  starred: fallback = false,
  variant,
  left,
}: {
  id: number;
  title: string;
  /** What the page was rendered with, until a list has said. */
  starred?: boolean;
  variant: keyof typeof VARIANT;
  left?: number;
}) {
  const starred = useBoardStarred(id, fallback);
  return (
    <button
      type="button"
      aria-pressed={starred}
      aria-label={`Star ${title}`}
      title={starred ? `Starred: listed first. Click to unstar ${title}` : `Star ${title}: list it first, always in the sidebar`}
      onClick={(e) => {
        // (a sibling of the row's or card's link, never in it: this alone)
        e.preventDefault();
        e.stopPropagation();
        const el = e.currentTarget;
        const focused = document.activeElement === el;
        void setBoardStar(id, title, !starred);
        // (a card or a row that moves for it keeps the keyboard's focus on its star)
        if (focused)
          requestAnimationFrame(() => {
            if (el.isConnected && document.activeElement !== el) el.focus({ preventScroll: true });
          });
      }}
      style={left == null ? undefined : { left }}
      className={`star-toggle ${VARIANT[variant]}`}
      data-testid={`board-star-${variant}-${id}`}
    >
      <Star aria-hidden />
    </button>
  );
}

/**
 * The sidebar's rows under Boards (store/recent-boards.ts): the starred boards, then the ones opened lately. A row's
 * star is in its left margin, as a project's: on hover and keyboard focus, always once starred.
 */
export function SidebarBoards({
  boards,
  current,
  sub,
  openPage,
  onNavigate,
}: {
  boards: readonly SidebarBoard[];
  /** The path lit in the sidebar. */
  current: string;
  /** The sub-items' indent (the sidebar's). */
  sub: React.CSSProperties;
  openPage: (href: string, e: { preventDefault: () => void }) => void;
  onNavigate: () => void;
}) {
  // (the star sits in the margin left of the row's name, under the heading's icon)
  const starLeft = Math.max(0, (Number(sub.paddingLeft) || 28) - 22);
  return (
    <div className="mt-px flex flex-col gap-px">
      {boards.map((b) => {
        const href = `/boards/${b.id}`;
        const here = current === href;
        return (
          <div key={b.id} className="star-row">
            <Link
              href={href}
              onClick={onNavigate}
              onNavigate={(e) => openPage(href, e)}
              aria-current={here ? "page" : undefined}
              title={b.title}
              style={sub}
              className={`flex items-center gap-2 rounded-md py-0.5 pr-2 text-xs transition-colors ${
                here ? "font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
              }`}
            >
              <span className="truncate">{b.title}</span>
            </Link>
            {/* (beside the link, not in it: a click here stars, it doesn't go there) */}
            <BoardStarButton id={b.id} title={b.title} starred={b.starred} variant="row" left={starLeft} />
          </div>
        );
      })}
    </div>
  );
}

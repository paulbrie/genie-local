"use client";

import { Star } from "lucide-react";
import { useSubject } from "subjecto/react";

import "./project-star.css";

import { projectStars, setStar, starredOf } from "@/store/project-stars";

/** Whether a project is starred, live (store/project-stars.ts); `fallback` until a list has said. */
export function useStarred(slug: string, fallback = false): boolean {
  const [stars] = useSubject(projectStars);
  return starredOf(stars, slug, fallback);
}

/**
 * The star that stars or unstars a project (a toggle: its pressed state is whether it's starred). On a sidebar row
 * (`row`, in the margin left of the row, `left` px from its edge) or in the project's header (`head`).
 */
export function ProjectStarButton({
  slug,
  starred: fallback = false,
  variant,
  left,
}: {
  slug: string;
  /** What the page was rendered with, until a list has said. */
  starred?: boolean;
  variant: "row" | "head";
  left?: number;
}) {
  const starred = useStarred(slug, fallback);
  return (
    <button
      type="button"
      aria-pressed={starred}
      aria-label={`Star ${slug}`}
      title={starred ? `Starred: listed first. Click to unstar ${slug}` : `Star ${slug}: list it first`}
      onClick={(e) => {
        // (a sibling of the row's link, never in it: this alone)
        e.preventDefault();
        e.stopPropagation();
        void setStar(slug, !starred);
      }}
      style={left == null ? undefined : { left }}
      className={`star-toggle ${variant === "row" ? "star-row-toggle" : "star-head-toggle"}`}
    >
      <Star aria-hidden />
    </button>
  );
}

/** A starred project's mark in a list that only shows it (the Projects widget, the /projects page). */
export function StarMark() {
  return (
    <span className="star-mark" role="img" aria-label="Starred" title="Starred">
      <Star aria-hidden />
    </span>
  );
}

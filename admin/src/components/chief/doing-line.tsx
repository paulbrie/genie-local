"use client";

import { CornerDownRight, Sparkle } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { doingTip, type DoingView } from "@/lib/chief/doing-core";
import { ageWords, compactAge } from "@/lib/chief/tickets-core";

/** The line in words for a screen reader (the rail's row is named by it, after where it stands). */
export const doingWords = (d: DoingView, now: string) => `now: ${d.text} (${d.source === "muse" ? "written by Muse" : "the latest staff line"}, ${ageWords(d.at, now)} ago)`;

/**
 * What a working thread is doing now, one line (doing-core.ts DoingView): Muse's, after a tiny quiet sparkle, or the
 * latest staff line, after a quiet arrow (the agent's own line, or the chief's note on a staffer); its age beside it
 * once it is over 30 minutes old. In the rail it is one line with an ellipsis, under the title across the row; in the
 * open thread, whole. The shared tooltip has the whole line, who wrote it, how long ago and, for a staff line, why it
 * isn't Muse's.
 */
export function DoingLine({ doing, now, place }: { doing: DoingView; now: string; place: "rail" | "thread" }) {
  const Mark = doing.source === "muse" ? Sparkle : CornerDownRight;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="chf-doing" data-place={place} data-source={doing.source} data-old={doing.old ? "" : undefined} />}>
        <Mark className="chf-doing-mark" aria-hidden />
        <span className="chf-doing-text">{doing.text}</span>
        {doing.old && (
          <span className="chf-doing-age" aria-hidden>
            · {compactAge(doing.at, now)}
          </span>
        )}
        {place === "thread" && <span className="sr-only"> ({doing.source === "muse" ? "written by Muse" : "the latest staff line"}, {ageWords(doing.at, now)} ago)</span>}
      </TooltipTrigger>
      <TooltipContent side="top" className="chf-doing-tip">
        <span className="chf-doing-tip-text">{doing.text}</span>
        <span className="chf-doing-tip-meta">{doingTip(doing, ageWords(doing.at, now))}</span>
      </TooltipContent>
    </Tooltip>
  );
}

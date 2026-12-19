"use client";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { LAYOUT_LABEL, LAYOUT_TIP, LAYOUTS, type ChiefLayout } from "@/lib/chief/layout-core";

import "./chief-chat.css";

/**
 * The page's columns on a wide screen (layout-core.ts), two small buttons in the header: "Main chat in the middle" (as
 * before) and "Thread in the middle". Each is a toggle button (`aria-pressed`) named in words, the shared tooltip saying
 * what it does; shown from 1280 px only, where there are three columns (chief-chat.css). The choice is the page's
 * (remembered per person in this browser).
 */
export function LayoutSwitch({ value, onChange }: { value: ChiefLayout; onChange: (l: ChiefLayout) => void }) {
  return (
    <div className="chf-layout" role="group" aria-label="Columns">
      {LAYOUTS.map((l) => (
        <Tooltip key={l}>
          <TooltipTrigger render={<button type="button" className="chf-layout-btn" aria-pressed={value === l} aria-label={LAYOUT_LABEL[l]} onClick={() => onChange(l)} />}>
            <LayoutGlyph layout={l} />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {LAYOUT_LABEL[l]}: {LAYOUT_TIP[l]}
            {value === l ? " (now)" : ""}
          </TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}

/**
 * Three columns in a frame: the rail with its picked row, the thread open (filled, as that row) and the main chat (two
 * lines of chat). In "Thread in the middle" the row runs into the filled column beside it.
 */
function LayoutGlyph({ layout }: { layout: ChiefLayout }) {
  const middle = layout === "thread-middle";
  // (the thread's column and the main chat's, by layout)
  const thread = middle ? { x: 5.5, w: 5 } : { x: 10.5, w: 3.5 };
  const chat = middle ? 10.5 : 5.5;
  const chatW = middle ? 3.5 : 5;
  return (
    <svg viewBox="0 0 16 16" className="chf-layout-glyph" aria-hidden>
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <rect x={thread.x} y="3.1" width={thread.w} height="9.8" fill="currentColor" opacity="0.55" />
      <rect x="2.1" y="5" width="3.4" height="2" fill="currentColor" opacity="0.55" />
      <path d={middle ? "M5.5 2.5v2.5M5.5 7v6.5M10.5 2.5v11" : "M5.5 2.5v11M10.5 2.5v11"} stroke="currentColor" strokeWidth="1" />
      <path d={`M${chat + 1} 6.5h${chatW - 2}M${chat + 1} 9.5h${chatW - 2.6}`} stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

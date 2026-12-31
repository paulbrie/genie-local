"use client";

import { Check, Copy } from "lucide-react";
import { Fragment, useContext, useEffect, useMemo, useRef, useState } from "react";

import { MentionChecks, MentionProject, MentionText, useMentionChecks } from "@/components/mentions/mention-chips";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { commandOfLine, copyTextOf, parseLight, type Inline } from "@/lib/chief/light-text";

/** Puts text on the clipboard: the async API, else a selected textarea and execCommand; true if either worked, never throws. */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const t = document.createElement("textarea");
      t.value = text;
      t.setAttribute("readonly", "");
      t.style.cssText = "position:fixed;top:0;left:0;opacity:0";
      document.body.appendChild(t);
      t.select();
      const ok = document.execCommand("copy");
      t.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/** The copy button of a proposed command: Copy, then a check for 1.5 s ("Copied"), or "Select and copy" if the browser refused. */
function CopyCommand({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const label = state === "copied" ? "Copied" : state === "failed" ? "Select and copy" : "Copy command";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="chf-copy"
            data-state={state}
            aria-label={label}
            onClick={async () => {
              const ok = await copyToClipboard(text);
              setState(ok ? "copied" : "failed");
              clearTimeout(timer.current);
              timer.current = setTimeout(() => setState("idle"), 1500);
            }}
          />
        }
      >
        {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

/** One line of marks; a proposed command gets its copy button right after it. */
function Line({ list }: { list: Inline[] }) {
  const cmd = commandOfLine(list);
  return cmd === null ? (
    <Inlines list={list} />
  ) : (
    <>
      <Inlines list={list} />
      <CopyCommand text={cmd} />
    </>
  );
}

function Inlines({ list }: { list: Inline[] }) {
  return list.map((x, i) =>
    x.t === "b" ? (
      <strong key={i}>{x.v}</strong>
    ) : x.t === "code" ? (
      <code key={i} className="chf-code">
        {x.v}
      </code>
    ) : x.t === "mention" ? (
      <MentionText key={i} raw={x.v} path={x.path} />
    ) : (
      <Fragment key={i}>{x.v}</Fragment>
    ),
  );
}

/**
 * A chat message in markdown-light (src/lib/chief/light-text.ts): paragraphs, lists, bold, inline code and code
 * blocks, drawn as React elements from plain strings. Never HTML: whatever was typed shows as typed.
 */
export function LightText({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => parseLight(text), [text]);
  // (the files it mentions that are there are chips: asked once, for the thread's project)
  const project = useContext(MentionProject);
  const paths = useMemo(() => {
    const all = new Set<string>();
    const each = (list: Inline[]) => list.forEach((x) => x.t === "mention" && all.add(x.path));
    for (const b of blocks) if (b.t === "p") b.lines.forEach(each); else if (b.t !== "pre") b.items.forEach(each);
    return [...all].slice(0, 50);
  }, [blocks]);
  const found = useMentionChecks(paths, project);
  return (
    <MentionChecks value={found}>
      <div className={className ?? "chf-light"}>
        {blocks.map((b, i) => {
          if (b.t === "pre")
            return (
              <div key={i} className="chf-prewrap">
                <pre className="chf-pre" data-lang={b.lang ?? undefined}>
                  <code>{b.text}</code>
                </pre>
                {copyTextOf(b.text) && <CopyCommand text={copyTextOf(b.text)} />}
              </div>
            );
          if (b.t === "ul")
            return (
              <ul key={i} className="chf-ul">
                {b.items.map((item, k) => (
                  <li key={k}>
                    <Line list={item} />
                  </li>
                ))}
              </ul>
            );
          if (b.t === "ol")
            return (
              <ol key={i} className="chf-ol" start={b.start}>
                {b.items.map((item, k) => (
                  <li key={k}>
                    <Line list={item} />
                  </li>
                ))}
              </ol>
            );
          return (
            <p key={i}>
              {b.lines.map((line, k) => (
                <Fragment key={k}>
                  {k > 0 && <br />}
                  <Line list={line} />
                </Fragment>
              ))}
            </p>
          );
        })}
      </div>
    </MentionChecks>
  );
}

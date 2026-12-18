"use client";

import { Fragment, useMemo } from "react";

import { parseLight, type Inline } from "@/lib/chief/light-text";

function Inlines({ list }: { list: Inline[] }) {
  return list.map((x, i) =>
    x.t === "b" ? (
      <strong key={i}>{x.v}</strong>
    ) : x.t === "code" ? (
      <code key={i} className="chf-code">
        {x.v}
      </code>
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
  return (
    <div className={className ?? "chf-light"}>
      {blocks.map((b, i) => {
        if (b.t === "pre")
          return (
            <pre key={i} className="chf-pre" data-lang={b.lang ?? undefined}>
              <code>{b.text}</code>
            </pre>
          );
        if (b.t === "ul")
          return (
            <ul key={i} className="chf-ul">
              {b.items.map((item, k) => (
                <li key={k}>
                  <Inlines list={item} />
                </li>
              ))}
            </ul>
          );
        if (b.t === "ol")
          return (
            <ol key={i} className="chf-ol" start={b.start}>
              {b.items.map((item, k) => (
                <li key={k}>
                  <Inlines list={item} />
                </li>
              ))}
            </ol>
          );
        return (
          <p key={i}>
            {b.lines.map((line, k) => (
              <Fragment key={k}>
                {k > 0 && <br />}
                <Inlines list={line} />
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}

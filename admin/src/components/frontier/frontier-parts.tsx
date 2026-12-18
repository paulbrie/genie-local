"use client";

// The Frontier page's small shared parts: a copyable block, a badge, running a server action with its toasts, a
// download of public text (a certificate), reading a picked file.

import { Download } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/mail-requests/mail-right";
import { Button } from "@/components/ui/button";

/** Text to copy: commands, a certificate, an address. */
export function CodeBlock({ text, label = "Copy" }: { text: string; label?: string }) {
  return (
    <pre className="fr-code">
      {text}
      <span className="fr-code-copy">
        <CopyButton text={text} label={label} />
      </span>
    </pre>
  );
}

export type Tone = "good" | "warn" | "bad" | "off";

export function Badge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span className="fr-badge" data-tone={tone}>
      {children}
    </span>
  );
}

type Result = { ok: true } | { ok: false; error: string };

/**
 * Run a server action: its refusal toasted in its words, a throw (no admin session any more, the server gone) in
 * ours; `then` gets the answer when it went through.
 */
export function useAct() {
  const [pending, start] = useTransition();
  const run = <T extends Result>(fn: () => Promise<T>, opts: { ok?: string; then?: (r: T & { ok: true }) => void } = {}) =>
    start(async () => {
      try {
        const r = await fn();
        if (!r.ok) {
          toast.error((r as { error: string }).error);
          return;
        }
        if (opts.ok) toast.success(opts.ok);
        opts.then?.(r as T & { ok: true });
      } catch {
        toast.error("That didn't go through: are you still signed in? Reload the page and try again.");
      }
    });
  return { pending, run };
}

/** Public text (a certificate) saved as a file. */
export function DownloadButton({ name, text, label }: { name: string; text: string; label?: string }) {
  const save = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "application/x-pem-file" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <Button type="button" size="sm" variant="outline" onClick={save}>
      <Download /> {label ?? name}
    </Button>
  );
}

/** A picked file's text (a PEM, 64 KB at most). */
export async function fileText(f: File | undefined | null): Promise<string | null> {
  if (!f) return null;
  if (f.size > 64 * 1024) {
    toast.error("That file is larger than a certificate or a key is.");
    return null;
  }
  return f.text();
}

/** "in 12 days", "3 days ago": the days left to a date. */
export function daysWords(days: number): string {
  if (days < 0) return `${-days} day${days === -1 ? "" : "s"} ago`;
  if (days === 0) return "today";
  return `in ${days} day${days === 1 ? "" : "s"}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A day as "17 Dec 2031", in UTC: the same on the server and in any browser (no hydration mismatch). */
export const shortDate = (iso: string | null) => {
  if (!iso) return "never";
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

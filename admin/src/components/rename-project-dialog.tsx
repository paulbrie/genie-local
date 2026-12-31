"use client";

import { Pencil } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BASE_PATH } from "@/lib/config";
import { NEW_NAME_RE, nameProblem, type Line } from "@/lib/project-rename-name";

type Preview =
  | { ok: true; from: string; to: string; changes: Line[]; leaves: Line[] }
  | { ok: false; refusals: string[] };
type Done = { ok: true; slug: string; warnings: string[] } | { ok: false; refusals?: string[]; error?: string };

const rows = (lines: Line[]) => (
  <ul className="space-y-1">
    {lines.map((l) => (
      <li key={l.what} className="text-xs">
        <span className="font-medium">{l.what}:</span> <span className="text-muted-foreground">{l.how}</span>
      </li>
    ))}
  </ul>
);

/**
 * Rename project…: the new name, what the rename will change and leave (asked of the server as the name is typed:
 * GET /api/projects/<slug>/rename?to=), the refusals in words, and the button. On success the page goes to the new
 * project. The server does the checks again when it renames.
 */
export function RenameProjectDialog({ slug, onClose }: { slug: string; onClose: () => void }) {
  const router = useRouter();
  const [name, setName] = useState(slug);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const to = name.trim();
  const local = to === slug ? null : nameProblem(to);
  const ask = to !== slug && NEW_NAME_RE.test(to);

  useEffect(() => {
    if (!ask) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      fetch(`${BASE_PATH}/api/projects/${encodeURIComponent(slug)}/rename?to=${encodeURIComponent(to)}`, { cache: "no-store", signal: ctl.signal })
        .then(async (res) => {
          if (res.status === 401 || res.status === 403) throw new Error((await res.json().catch(() => ({}))).error ?? "Not allowed.");
          setPreview((await res.json()) as Preview);
          setFailed(null);
        })
        .catch((e: unknown) => {
          if (!ctl.signal.aborted) setFailed(e instanceof Error ? e.message : String(e));
        });
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [ask, slug, to]);

  const current = ask && preview && !failed ? preview : null;

  async function rename() {
    if (!current?.ok || busy) return;
    setBusy(true);
    try {
      const res = await fetch(`${BASE_PATH}/api/projects/${encodeURIComponent(slug)}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to }),
      });
      const out = (await res.json().catch(() => ({ ok: false, error: `The server answered ${res.status}.` }))) as Done;
      if (!out.ok) {
        const why = out.error ?? out.refusals?.join(" ") ?? "Refused.";
        setPreview(out.refusals?.length ? { ok: false, refusals: out.refusals } : preview);
        setFailed(out.refusals?.length ? null : why);
        toast.error(why);
        return;
      }
      toast.success(`"${slug}" is now "${out.slug}"`);
      for (const w of out.warnings) toast.warning(w, { duration: 15000 });
      onClose();
      router.push(`/projects/${encodeURIComponent(out.slug)}`);
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-xl" data-testid="rename-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Pencil className="size-4" /> Rename project
          </DialogTitle>
          <DialogDescription>
            Renames the folder and the project together, so its tickets, notes, threads and stars stay with it.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void rename();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="rename-project-name">New name</Label>
            <Input
              id="rename-project-name"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
              className="font-mono"
              aria-invalid={!!local}
              autoComplete="off"
              spellCheck={false}
            />
            {local && <p className="text-xs text-destructive" data-testid="rename-refusal">{local}</p>}
            {to === slug && <p className="text-xs text-muted-foreground">Type the new name.</p>}
          </div>

          {failed && <p className="text-xs text-destructive" data-testid="rename-refusal">{failed}</p>}
          {current && !current.ok && (
            <ul className="list-disc space-y-1 pl-5 text-xs text-destructive" data-testid="rename-refusals">
              {current.refusals.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
          {current?.ok && (
            <div className="max-h-[40vh] space-y-3 overflow-y-auto rounded-md border p-3" data-testid="rename-preview">
              <div>
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide">Will change</div>
                {rows(current.changes)}
              </div>
              <div>
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide">Stays as it is</div>
                {rows(current.leaves)}
              </div>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={!current?.ok || busy} data-testid="rename-go">
              {busy ? "Renaming…" : "Rename"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The header's "Rename…" button. */
export function RenameProjectButton({ slug }: { slug: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)} data-testid="rename-open">
        <Pencil className="size-3.5" />
        Rename…
      </Button>
      {open && <RenameProjectDialog slug={slug} onClose={() => setOpen(false)} />}
    </>
  );
}

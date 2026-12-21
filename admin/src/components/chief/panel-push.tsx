"use client";

import { Upload } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { PushReviewDialog } from "@/components/review-progress";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { PanelGit } from "@/lib/chief/panel-core";
import type { LiveReview, ReviewResult } from "@/lib/code-review";
import { BASE_PATH } from "@/lib/config";
import { readPush } from "@/lib/push-client";

type Checkout = Extract<PanelGit, { state: "ok" }>;

export function PanelPush({ slug, git, refresh }: { slug: string; git: Checkout; refresh: () => void }) {
  // Freeze the confirmation while the panel continues polling.
  const [snapshot, setSnapshot] = useState<Checkout | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ live: LiveReview | null; result: ReviewResult | null; outcome: { title: string; text: string } | null } | null>(null);
  const g = snapshot ?? git;
  const sync = g.sync;
  const reason = !g.branch ? "Check out a branch before pushing."
    : !sync?.origin ? "Set up an origin remote on the Git page first."
    : !g.commits.length ? "Make a commit first."
    : sync.behind ? "Pull the remote changes on the Git page before pushing."
    : sync.onOrigin && !sync.ahead ? (g.changes ? "Commit your changes first. There are no outgoing commits." : "No commits to push.")
    : null;

  const push = async () => {
    if (busy || reason || !snapshot || !g.branch) return;
    setSnapshot(null);
    setBusy(true);
    setProgress({ live: null, result: null, outcome: null });
    try {
      const response = await fetch(`${BASE_PATH}/api/chief/project`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug, app: g.app, own: g.own, branch: g.branch, sha: g.commits[0].sha }),
      });
      const end = await readPush<{ branch: string; pushed: number; created: boolean }>(response, live =>
        setProgress(prev => prev && { ...prev, live }));
      const message = typeof end.error === "string" ? end.error :
        `Pushed ${end.pushed} commit${end.pushed === 1 ? "" : "s"} to origin/${end.branch}${end.created ? " (new branch)" : ""}`;
      if (end.error) toast.error(message);
      else toast.success(message);
      const review = end.review;
      if (review && (review.findings.length || review.verdict !== "passed")) {
        setProgress(prev => prev && { live: null, result: review, outcome: { title: end.error ? "Push failed" : "Pushed", text: message } });
      } else setProgress(null);
    } catch (e) {
      setProgress(null);
      toast.error(e instanceof Error ? e.message : "Check the Git page for the push result.");
    } finally {
      setBusy(false);
      refresh();
    }
  };

  return (
    <>
      <Dialog open={!!snapshot} onOpenChange={open => setSnapshot(open ? git : null)}>
        <DialogTrigger render={<Button size="xs" variant="outline" disabled={busy} />}>
          <Upload aria-hidden /> {busy ? "Pushing…" : "Push"}
        </DialogTrigger>
        <DialogContent className="max-h-[85dvh] overflow-y-auto [overflow-wrap:anywhere]">
          <DialogTitle>Push {g.branch ?? slug}</DialogTitle>
          <DialogDescription>{g.dir}</DialogDescription>
          {reason ? <p>{reason}</p> : sync && (
            <>
              <p>{sync.onOrigin ? `Push ${sync.ahead} commit${sync.ahead === 1 ? "" : "s"} to` : "Create"} <strong>origin/{g.branch}</strong> at {g.commits[0].sha}?</p>
              <p className="text-muted-foreground">Latest commit · {g.commits[0].subject}</p>
              {g.changes > 0 && <p>Uncommitted changes will stay local.</p>}
              <Button onClick={() => void push()}>Push to origin/{g.branch}</Button>
            </>
          )}
        </DialogContent>
      </Dialog>
      {progress && <PushReviewDialog branch={g.branch ?? ""} {...progress} onClose={() => setProgress(null)} />}
    </>
  );
}

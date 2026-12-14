"use client";

import { Bug, Lightbulb, Loader2, MessageSquareWarning } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useSubject } from "subjecto/react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { BASE_PATH } from "@/lib/config";
import { FEEDBACK_BODY_MAX, FEEDBACK_TITLE_MAX, type FeedbackKind } from "@/lib/feedback-core";
import { feedbackDialog } from "@/store/ui";

/** Opens the dialog (the top bar's icon, the Spiridush menu, ⌘K). */
export function openFeedback() {
  feedbackDialog.next(true);
}

/** The top bar's icon for it, always there (stats-toolbar.tsx), in the Search button's style. */
export function FeedbackButton() {
  return (
    <button
      type="button"
      onClick={openFeedback}
      aria-label="Report a bug or idea"
      title="Report a bug or idea"
      className="flex h-7 shrink-0 items-center rounded-md border bg-muted/40 px-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      <MessageSquareWarning className="size-3.5" />
    </button>
  );
}

/**
 * "Report a bug or idea": a kind, a title and the details, sent to POST /api/feedback, which files it in Genie's tracker
 * for this server and tells its admins. Mounted once (app/layout.tsx); opened through `feedbackDialog`.
 */
export function FeedbackDialog() {
  const [open] = useSubject(feedbackDialog);
  const [kind, setKind] = useState<FeedbackKind>("bug");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [can, setCan] = useState<boolean | null>(null);

  // Whether this server can send reports at all (Genie's tracker set up), asked once the dialog first opens.
  useEffect(() => {
    if (!open || can !== null) return;
    fetch(`${BASE_PATH}/api/feedback`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => setCan(j.ok === true))
      .catch(() => setCan(false));
  }, [open, can]);

  const close = () => feedbackDialog.next(false);
  const send = async () => {
    if (title.trim().length < 3) {
      toast.error("Give it a title.");
      return;
    }
    setSending(true);
    try {
      const res = await fetch(`${BASE_PATH}/api/feedback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, title: title.trim(), body, page: window.location.href, screen: `${window.innerWidth}×${window.innerHeight}` }),
      });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; ref?: string | null; notified?: boolean; error?: string };
      if (!res.ok || !j.ok) throw new Error(j.error || `Couldn't send it (${res.status}).`);
      toast.success(`Sent${j.ref ? ` as ${j.ref}` : ""}. Thank you.`, {
        description: j.notified ? "The admins have been told." : "Filed in Genie's tracker; the admins' notice couldn't be sent.",
      });
      setTitle("");
      setBody("");
      close();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't send it.");
    } finally {
      setSending(false);
    }
  };

  const kindBtn = (k: FeedbackKind, Icon: typeof Bug, label: string) => (
    <button
      type="button"
      onClick={() => setKind(k)}
      aria-pressed={kind === k}
      className={`flex flex-1 items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm transition-colors ${kind === k ? "border-foreground/40 bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/60"}`}
    >
      <Icon className="size-4" /> {label}
    </button>
  );

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? feedbackDialog.next(true) : close())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Report a bug or idea</DialogTitle>
          <DialogDescription>
            It goes to Genie as a ticket for this server, with the page you&apos;re on, the server&apos;s name and your email, and
            the server&apos;s admins are told.
          </DialogDescription>
        </DialogHeader>
        {can === false ? (
          <p className="text-sm text-muted-foreground">
            This server isn&apos;t connected to Genie&apos;s tracker (no <code>genie-tracker</code> in <code>/opt/project/.mcp.json</code>), so
            reports can&apos;t be sent from here.
          </p>
        ) : (
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <div className="flex gap-2">
              {kindBtn("bug", Bug, "Something's wrong")}
              {kindBtn("idea", Lightbulb, "An idea")}
            </div>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={FEEDBACK_TITLE_MAX}
              placeholder={kind === "bug" ? "What went wrong, in a line" : "What would you like, in a line"}
              autoFocus
              aria-label="Title"
            />
            <Textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              maxLength={FEEDBACK_BODY_MAX}
              rows={6}
              placeholder={kind === "bug" ? "What you did, what you expected, what happened instead." : "What it would do for you."}
              aria-label="Details"
            />
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={close} disabled={sending}>
                Cancel
              </Button>
              <Button type="submit" disabled={sending || can === null}>
                {sending ? <Loader2 className="size-4 animate-spin" /> : null} Send
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

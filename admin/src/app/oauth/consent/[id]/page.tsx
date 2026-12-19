import type { Metadata } from "next";

import { consentFor } from "@/lib/mcp";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Connect Claude" };

/**
 * /oauth/consent/<request id>: the Claude connector's consent (src/lib/mcp, AGENTS.md "The Claude connector"). Behind the
 * login like every page; drawn alone (the proxy marks it bare) and never in a frame. Only the server's owner, named
 * with `npm run mcp -- owner set <email>` and signed in with Genie, is asked; anyone else is told why not. Approve and
 * Deny are a plain same-origin form POST; the answer goes back to Claude with a code (60 s, one use) or a refusal.
 */
export default async function ConsentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const view = await consentFor(id);
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-md space-y-4 rounded-xl border bg-card p-6 text-card-foreground shadow-sm">
        <h1 className="text-lg font-semibold">Connect Claude to this server</h1>
        {view.state === "ask" ? (
          <>
            <p className="text-sm">
              <strong>{view.clientName}</strong> asks to connect to this server as you, <strong>{view.owner}</strong>. After you approve, you go
              back to <strong className="font-mono">{view.redirectHost}</strong>.
            </p>
            <div className="space-y-1 text-sm text-muted-foreground">
              <p>It will be able to read the projects&apos; names, the factory&apos;s state (the Chief of Staff, its threads, the decisions waiting, the tickets in progress, the staff at work), the threads&apos; messages and the tasks started by voice.</p>
              {view.write ? (
                <p className="font-medium text-foreground" data-testid="consent-write">
                  It will also post messages and open tasks as you, in the Chief of Staff&apos;s chat; it never answers decisions (those stay on the Chief of
                  Staff page).
                </p>
              ) : (
                <p data-testid="consent-read-only">It only reads: Claude asked for no more, so it won&apos;t post messages or open tasks.</p>
              )}
              <p>It runs nothing else on this server. It stays connected an hour at a time, renewed while it is used (60 days at most without use); end it with <span className="font-mono">npm run mcp -- revoke</span>.</p>
            </div>
            <form method="post" action={view.action} className="flex gap-2 pt-2">
              <button
                type="submit"
                name="decision"
                value="approve"
                className="h-9 flex-1 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                Approve
              </button>
              <button type="submit" name="decision" value="deny" className="h-9 flex-1 rounded-md border px-4 text-sm font-medium hover:bg-accent">
                Deny
              </button>
            </form>
            <p className="text-xs text-muted-foreground">This request expires at {new Date(view.expiresAt).toUTCString()}.</p>
          </>
        ) : (
          <p role="alert" className="text-sm">
            {view.words}
          </p>
        )}
      </div>
    </main>
  );
}

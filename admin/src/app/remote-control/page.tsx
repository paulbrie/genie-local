import { BrowsersPanel } from "@/components/browsers/browsers-panel";

export const dynamic = "force-dynamic";

/** Remote Control (the Browsers page of before: /browsers redirects here): people's own Chrome and computers, driven from here. */
export default function RemoteControlPage() {
  return (
    <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 p-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Remote Control</h1>
        <p className="text-sm text-muted-foreground">
          Your own Chrome and your computers, driven from here: pair a browser through the Spiridush Bridge extension,
          or a computer through Spiridush Desktop (macOS, Windows, Linux), then see them live, click and type in them,
          run JavaScript or commands, or let an agent do it through <span className="font-mono">/api/browsers</span> (or{" "}
          <span className="font-mono">scripts/browsers-mcp.mjs</span>).
        </p>
      </header>
      <BrowsersPanel />
    </main>
  );
}

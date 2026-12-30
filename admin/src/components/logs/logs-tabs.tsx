"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { LogsViewer } from "@/components/logs/logs-viewer";
import { ServerLogs } from "@/components/logs/server-logs";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

/**
 * The Logs page's two parts: App logs (the files under LOGS_ROOT and the agents' runs, as before; its deep links
 * `?file=` and `?filter=` land there) and Server logs (#971: the journal, /var/log, trims), `?view=server`.
 */
export function LogsTabs({ logsRoot }: { logsRoot: string }) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const view = params.get("view") === "server" && !params.get("file") ? "server" : "app";

  function go(v: string, extra?: Record<string, string>) {
    const p = new URLSearchParams();
    if (v === "server") p.set("view", "server");
    for (const [k, val] of Object.entries(extra ?? {})) p.set(k, val);
    const qs = p.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }

  return (
    <Tabs value={view} onValueChange={(v) => go(String(v))}>
      <TabsList>
        <TabsTrigger value="app">App logs</TabsTrigger>
        <TabsTrigger value="server">Server logs</TabsTrigger>
      </TabsList>
      <TabsContent value="app" className="space-y-2 pt-2">
        <p className="text-sm text-muted-foreground">
          Log files under <code className="font-mono">{logsRoot}</code> (the project apps&apos; run logs among them, in <code className="font-mono">projects/</code>) and the
          agents&apos; runs. Auto-tails the selected file.
        </p>
        <LogsViewer />
      </TabsContent>
      <TabsContent value="server" className="pt-2">
        <ServerLogs onAppLogs={() => go("app", { filter: "projects/" })} />
      </TabsContent>
    </Tabs>
  );
}

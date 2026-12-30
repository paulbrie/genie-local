import { LogsTabs } from "@/components/logs/logs-tabs";
import { LOGS_ROOT } from "@/lib/logs";

export const dynamic = "force-dynamic";

export default function LogsPage() {
  return (
    <main className="mx-auto w-full max-w-7xl flex-1 space-y-4 p-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Logs</h1>
        <p className="text-sm text-muted-foreground">
          The admin&apos;s and the project apps&apos; logs, and the server&apos;s own: the journal and <code className="font-mono">/var/log</code>, with what
          they take and a safe way to trim them.
        </p>
      </header>
      <LogsTabs logsRoot={LOGS_ROOT} />
    </main>
  );
}

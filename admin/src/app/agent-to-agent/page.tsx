import { Suspense } from "react";

import { AgentToAgent } from "@/components/agent-to-agent/agent-to-agent";
import { frontierViewer } from "@/lib/peers";

export const dynamic = "force-dynamic";

/**
 * /agent-to-agent: the conversations outside agents (src/lib/peers, an API key each) have with the Chief of Staff.
 * The server's admins only, as the Frontier page (frontierViewer: the shared login, or a user whose role is admin): the
 * proxy sends anyone signed out to the login, and a member gets one sentence and no data (the API answers 403 too).
 */
export default async function AgentToAgentPage() {
  const me = await frontierViewer();
  if (!me?.admin) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-10 text-sm text-muted-foreground">
        <h1 className="mb-2 text-xl font-semibold text-foreground">Agent to Agent</h1>
        The Agent to Agent page is for the admins of this server: it shows what outside agents and the Chief of Staff
        say to each other and pauses or revokes their keys. An admin can make you one in Settings → Users.
      </main>
    );
  }
  return (
    <Suspense>
      <AgentToAgent />
    </Suspense>
  );
}

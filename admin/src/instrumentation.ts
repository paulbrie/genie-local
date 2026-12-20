/**
 * Runs once when a server instance starts (Next's instrumentation hook), in the
 * same process as the app: that is where the Slack bot lives, so it can use the
 * terminal and task code directly (src/lib/slack/bot.ts), and where production
 * problems on Vercel are collected (src/lib/vercel-collector.ts).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Not while building, and only on prod by default: admin-dev reads the same
  // .env.local, and two sockets for one Slack app would split its events between them.
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  // Claude's memory out of the ~/.claude the box's Claude policy locks (src/lib/claude-memory-core.ts): once a start,
  // so every instance has it from its next deploy on.
  // Then the repo's .mcp.json servers (local-genie first of all) approved by name in the same settings, so an agent's
  // session loads them with nobody at its keyboard to say yes (one after the other: both edit the one file).
  const { ensureClaudeMemory, ensureMcpApproval } = await import("./lib/claude-memory");
  void ensureClaudeMemory()
    .then(
      (r) => (r.set || r.copied.length) && console.log(`[claude-memory] sessions keep their memory under ${r.base}${r.copied.length ? `; copied over: ${r.copied.join(", ")}` : ""}`),
      (e) => console.warn(`[claude-memory] ${e instanceof Error ? e.message : String(e)}`),
    )
    .then(() => ensureMcpApproval())
    .then(
      (r) => (r.registered || r.added.length) && console.log(`[claude-mcp] ${r.registered ? "local-genie added to the repo's .mcp.json; " : ""}project MCP servers approved for every session: ${r.added.join(", ") || "none new"}`),
      (e) => console.warn(`[claude-mcp] ${e instanceof Error ? e.message : String(e)}`),
    );
  // Production problems on Vercel (each project's Vercel tab): listened for all the time, by the live admin only
  // (the dev instance shares the database, and would count every error twice).
  if (process.env.NODE_ENV === "production" || process.env.VERCEL_COLLECT_ON_DEV === "1") {
    const { startVercelCollector } = await import("./lib/vercel-collector");
    startVercelCollector();
    // (and on Railway, read from its logs every few minutes: src/lib/railway-collector.ts)
    const { startRailwayCollector } = await import("./lib/railway-collector");
    startRailwayCollector();
  }
  // The WebSocket handshake guard in front of the projects' apps (src/lib/ws-guard.ts), kept up by the live admin
  // only, and the nginx include in line with it and with this build (WS_GUARD_ON_DEV=1 for a test instance).
  if (process.env.NODE_ENV === "production" || process.env.WS_GUARD_ON_DEV === "1") {
    const [{ startWsGuardKeeper }, { syncProjectsConf }] = await Promise.all([import("./lib/ws-guard"), import("./lib/nginx")]);
    startWsGuardKeeper(syncProjectsConf);
  }
  // The progress note on the requests that came from the portal, from the screens of the agents on them, every half
  // minute (src/lib/portal/progress.ts): the live admin's, the one whose terminals the agents run in.
  if (process.env.NODE_ENV === "production" || process.env.PORTAL_PROGRESS_ON_DEV === "1") {
    const { startPortalProgress } = await import("./lib/portal/progress");
    startPortalProgress();
  }
  // The planning turns on the requests from the portal (src/lib/portal/discovery.ts): the live admin's too, a
  // couple of Claude sessions at a time (PORTAL_PLANNING_ON_DEV=1 for a test instance).
  if (process.env.NODE_ENV === "production" || process.env.PORTAL_PLANNING_ON_DEV === "1") {
    const { startDiscoveryTicker } = await import("./lib/portal/discovery");
    startDiscoveryTicker();
  }
  // Requests by email (src/lib/mail-requests): the reader of the server's mailbox, the live admin's (a lease keeps it
  // to one even so; MAIL_REQUESTS_ON_DEV=1 for a test instance). It calls the manager only while switched on in
  // Settings → Email, and MAIL_REQUESTS=off stops it whatever the database says.
  if ((process.env.NODE_ENV === "production" || process.env.MAIL_REQUESTS_ON_DEV === "1") && process.env.MAIL_REQUESTS !== "off") {
    const { startMailPoller } = await import("./lib/mail-requests");
    startMailPoller();
  }
  // Peers (src/lib/peers): the sweep that tells the Chief of Staff of outside agents' messages, the live admin's, whose
  // terminals it types into (PEERS_ON_DEV=1 for a test instance; PEERS=off stops it).
  if ((process.env.NODE_ENV === "production" || process.env.PEERS_ON_DEV === "1") && process.env.PEERS !== "off") {
    const { startPeerSweeper } = await import("./lib/peers");
    startPeerSweeper();
    // (and their files: expiry, removal, the line to the chief for a received one; src/lib/peers/files-app.ts)
    const { startPeerFilesSweeper } = await import("./lib/peers/files-app");
    startPeerFilesSweeper();
  }
  // The Chief of Staff's decisions (src/lib/chief): the sweep that tells it, by one fixed line in its terminal, of the
  // answers given on the /chief page; the live admin's, whose terminals it types into (CHIEF_ON_DEV=1 for a test
  // instance; CHIEF_DECISIONS=off stops it).
  if ((process.env.NODE_ENV === "production" || process.env.CHIEF_ON_DEV === "1") && process.env.CHIEF_DECISIONS !== "off") {
    const { startChiefSweeper } = await import("./lib/chief");
    startChiefSweeper();
  }
  // What the working threads are doing now, a line each written by Muse (src/lib/chief/doing-run.ts): the live admin's,
  // one call at a time and only while an admin has the Chief of Staff page open (CHIEF_DOING_ON_DEV=1 for a test
  // instance, alone: it types nothing anywhere; CHIEF_DOING=off stops it; unset, on only where tools/muse is set up).
  if (process.env.NODE_ENV === "production" || process.env.CHIEF_DOING_ON_DEV === "1") {
    const { startChiefDoing } = await import("./lib/chief");
    startChiefDoing();
  }
  if (process.env.NODE_ENV !== "production" && process.env.SLACK_ON_DEV !== "1") return;
  // Should ws ever be bundled again (next.config.ts), its bufferutil stub would break every frame the bot sends:
  // this makes ws skip bufferutil altogether. Read when ws loads, so before the import.
  process.env.WS_NO_BUFFER_UTIL ??= "1";
  const { startSlackBot } = await import("./lib/slack/bot");
  // Don't hold up the server: the bot signs in and connects on its own.
  void startSlackBot();
}

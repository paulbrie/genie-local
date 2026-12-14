import { NextResponse } from "next/server";

import { getAgent, getTeam, listTeamSessions, sessionOfTerminal } from "@/lib/agent-team";

export const dynamic = "force-dynamic";

const noStore = { headers: { "Cache-Control": "no-store" } };

/**
 * A Claude session's agents, for the Agents overlay (agent-team-overlay.tsx; lib/agent-team.ts). Read-only, redacted,
 * capped: never a raw transcript line.
 *
 * GET /api/claude/team[?session=<id> | ?terminal=<name>]
 *   → { sessions, team }: the sessions that started agents (the latest first) and the asked one's agents (the
 *     terminal's session, else the latest when neither is given or the terminal's has none).
 * GET /api/claude/team?session=<id>&agent=<id>
 *   → { agent }: one agent with its brief, its last words (its report once done) and its latest steps.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const session = searchParams.get("session");
  const agent = searchParams.get("agent");

  if (agent) {
    const detail = session ? await getAgent(session, agent) : null;
    if (!detail) return NextResponse.json({ error: "No such agent" }, { status: 404, ...noStore });
    return NextResponse.json({ agent: detail }, noStore);
  }

  const sessions = await listTeamSessions();
  const terminal = searchParams.get("terminal");
  const fromTerminal = terminal ? await sessionOfTerminal(terminal) : null;
  const hasAgents = !!fromTerminal && sessions.some((s) => s.id === fromTerminal);
  const wanted = session ?? (hasAgents ? fromTerminal : null) ?? sessions[0]?.id ?? null;
  const team = wanted ? await getTeam(wanted) : null;
  if (session && !team) return NextResponse.json({ error: "No agents for that session", sessions, team: null }, { status: 404, ...noStore });
  // (asked for a terminal: whether its session was found and has agents, so the overlay can say why it shows another)
  return NextResponse.json({ sessions, team, ...(terminal ? { terminal: { name: terminal, session: fromTerminal, hasAgents } } : {}) }, noStore);
}

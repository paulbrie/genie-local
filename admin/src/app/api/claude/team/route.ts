import { NextResponse } from "next/server";

import { agentWithStory } from "@/lib/agent-story";
import { getAgent, getTeam, listTeamSessions, sessionOfTerminal } from "@/lib/agent-team";

export const dynamic = "force-dynamic";

const noStore = { headers: { "Cache-Control": "no-store" } };

/**
 * A Claude session's agents, for the Agents overlay (agent-team-overlay.tsx; lib/agent-team.ts). Read-only, redacted,
 * capped: never a raw transcript line.
 *
 * GET /api/claude/team[?session=<id> | ?terminal=<name>[&strict=1]]
 *   → { sessions, team }: the sessions that started agents (the latest first) and the asked one's agents (the
 *     terminal's session, else the latest when neither is given or the terminal's has none; with strict=1, none
 *     then: the sidebar's Chief of Staff group, chief-of-staff-row.tsx, shows that terminal's agents or nothing).
 * GET /api/claude/team?session=<id>&agent=<id>[&story=1]
 *   → { agent }: one agent with its brief, its last words (its report once done) and its latest steps; with story=1
 *     (its panel is open) also `agent.story`, the story of its work (lib/agent-story.ts): Claude's (Haiku), asked for
 *     at most once a minute while it runs and once when it ends, cached and shared, else its own notes and commands.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const session = searchParams.get("session");
  const agent = searchParams.get("agent");

  if (agent) {
    const detail = !session ? null : searchParams.get("story") === "1" ? await agentWithStory(session, agent) : await getAgent(session, agent);
    if (!detail) return NextResponse.json({ error: "No such agent" }, { status: 404, ...noStore });
    return NextResponse.json({ agent: detail }, noStore);
  }

  const sessions = await listTeamSessions();
  const terminal = searchParams.get("terminal");
  const fromTerminal = terminal ? await sessionOfTerminal(terminal) : null;
  const hasAgents = !!fromTerminal && sessions.some((s) => s.id === fromTerminal);
  const strict = !!terminal && searchParams.get("strict") === "1";
  const wanted = session ?? (hasAgents ? fromTerminal : null) ?? (strict ? null : (sessions[0]?.id ?? null));
  const team = wanted ? await getTeam(wanted) : null;
  if (session && !team) return NextResponse.json({ error: "No agents for that session", sessions, team: null }, { status: 404, ...noStore });
  // (asked for a terminal: whether its session was found and has agents, so the overlay can say why it shows another)
  return NextResponse.json({ sessions, team, ...(terminal ? { terminal: { name: terminal, session: fromTerminal, hasAgents } } : {}) }, noStore);
}

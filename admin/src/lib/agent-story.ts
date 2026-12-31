import "server-only";

import { STORY_SYSTEM, storyKeeper, type StoryView } from "@/lib/agent-story-core";
import { ownNow } from "@/lib/agent-team-core";
import { readAgent } from "@/lib/agent-team";
import { runClaudeData } from "@/lib/claude-cli";

/**
 * The story of an agent's work for its open details on the Chief of Staff page (pure parts and the rules in
 * agent-story-core.ts). The condensed layer is the box's own `claude` CLI on its own login, as the admin's other small
 * jobs (claude-cli.ts), with Haiku, no tools and our system prompt: nothing else is called, and no key is added.
 * `AGENT_STORY=off` leaves only the base layer; `AGENT_STORY_MODEL` picks another Claude model.
 */

const MODEL = process.env.AGENT_STORY_MODEL || "claude-haiku-4-5";
const TIMEOUT_MS = 45_000;

const keeper = storyKeeper({
  run: (prompt) => runClaudeData(prompt, { system: STORY_SYSTEM, model: MODEL, timeoutMs: TIMEOUT_MS }),
  off: process.env.AGENT_STORY === "off" ? "it is turned off on this server" : null,
});

/** The agent's detail with its story; a newer story is asked for when one is due, and shows on a later call. */
export async function agentWithStory(sessionId: string, agentId: string) {
  const read = await readAgent(sessionId, agentId);
  if (!read) return null;
  const { detail, parse, key } = read;
  const { view } = keeper.view(key, {
    title: detail.title,
    brief: detail.brief,
    state: detail.state,
    cwd: parse.cwd,
    events: parse.events,
    pos: parse.eventSeq,
    baseNow: ownNow(parse) ?? detail.doing,
  });
  return { ...detail, story: view satisfies StoryView };
}

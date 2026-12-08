import { z } from "zod";

import { runClaude } from "@/lib/claude-cli";
import { chatPrompt } from "@/lib/portal/core";
import { audit, PortalError, portalSession } from "@/lib/portal/db";
import { chatMaterial, portalRoute } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

const schema = z.object({
  question: z.string().trim().min(1).max(2000),
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(4000) })).max(20).default([]),
});

/**
 * A question about the project, answered by Claude with no tools at all (runClaude: it can't read a file or run
 * anything), from the project's README, its requests and its recent changes only. So a `.env` can't leak here.
 */
export const POST = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "chat");
    const parsed = schema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new PortalError(400, "Ask a question (2000 characters at most).");
    await audit(s, "chat", { detail: parsed.data.question });
    const prompt = chatPrompt({ project: s.project.name || s.project.slug, who: s.user.name, ...parsed.data, ...(await chatMaterial(s)) });
    try {
      const answer = (await runClaude(prompt, { model: "sonnet", timeoutMs: 90_000 })).trim();
      return { answer: answer || "I don't know. You could file a request about it." };
    } catch (e) {
      console.error("[portal] chat", e);
      throw new PortalError(503, "I couldn't answer just now. Try again in a moment.");
    }
  });

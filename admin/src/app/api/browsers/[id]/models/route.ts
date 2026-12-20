import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { browserBridge, parseBrowserId, type Chunk } from "@/lib/browsers/db";
import { afterTags, afterV1, precheck, stateSig, TAGS, V1_MODELS, type ModelsAnswer, type Reply } from "@/lib/browsers/local-models-core";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** A list answers within this, or the computer is taken as not answering. */
const ASK_MS = 15_000;
/** An answer is kept this long for the same computer in the same state: switching back and forth asks nothing. */
const KEEP_MS = 30_000;
/** More of a list than this is dropped: fifty models are a few KB. */
const MAX_BODY = 1024 * 1024;

const kept = new Map<number, { at: number; sig: string; answer: Promise<ModelsAnswer> }>();

/** One GET relayed to the computer's model server (Spiridush Desktop's `ollama` command), its whole body. */
async function ask(id: number, path: string, by: string): Promise<Reply> {
  const hub = browserBridge();
  if (!hub) return { refused: "the browser bridge runs only under server.mjs" };
  let head: Chunk["head"];
  let body = "";
  try {
    await hub.command(id, "ollama", { method: "GET", path, by }, ASK_MS, (c) => {
      if (c.head && !head) head = c.head;
      else if (c.data !== undefined && body.length < MAX_BODY) body += c.data;
    });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { refused: head ? `the answer to ${path} broke off (${why})` : why };
  }
  if (!head) return { refused: "the computer answered without a body" };
  return { status: head.status, body };
}

/**
 * A paired computer's local models, whichever API its server speaks (local-models-core.ts): Ollama's list
 * (`/api/tags`) first, as Spiridush Desktop's own state has it, and when that isn't spoken (a 404, or a body that
 * isn't Ollama's list) the OpenAI-style one (`/v1/models`). → `{state, dialect, models, url?, tried, error?,
 * checkedAt}`, 200 for every state (it is the computer's answer, not this route's). What the live state already
 * says (not connected, paused, models not shared) is answered without a call; an answer is kept 30 s for the same
 * state, `?fresh=1` asks again. Each call shows on the computer's screen ("asking your models"), so the page asks
 * once, again when the app's state changes, and on Check again: never on a timer.
 */
export async function GET(req: NextRequest, { params }: Ctx) {
  const id = parseBrowserId((await params).id);
  if (id === null) return NextResponse.json({ error: "bad id" }, { status: 400 });
  const hub = browserBridge();
  if (!hub) return NextResponse.json({ error: "the browser bridge runs only under server.mjs" }, { status: 503 });
  const live = hub.get(id);
  const headers = { "cache-control": "no-store" };
  const early = precheck(live);
  if (early || !live) return NextResponse.json({ ...(early ?? precheck(null)), checkedAt: Date.now() }, { headers });

  const sig = stateSig(live.state);
  const fresh = req.nextUrl.searchParams.get("fresh") === "1";
  const by = req.headers.get("x-spiridush-by")?.slice(0, 60) || "Spiridush";
  let k = kept.get(id);
  if (fresh || !k || k.sig !== sig || Date.now() - k.at > KEEP_MS) {
    const url = live.state.models?.url;
    const answer = (async () => {
      const tags = await ask(id, TAGS, by);
      return afterTags(tags, url) ?? afterV1(tags, await ask(id, V1_MODELS, by), url);
    })();
    k = { at: Date.now(), sig, answer };
    kept.set(id, k);
  }
  const entry = k;
  const a = await entry.answer;
  // a failure is asked again next time, not kept
  if ((a.state === "failed" || a.state === "offline") && kept.get(id) === entry) kept.delete(id);
  return NextResponse.json({ ...a, checkedAt: entry.at }, { headers });
}

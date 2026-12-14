import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { browserBridge, parseBrowserId } from "@/lib/browsers/db";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; path: string[] }> };
type Head = { ok: true; status: number; contentType: string } | { ok: false; error: string };

/** The app answers within this of its last piece: a model still writing is never cut off, one gone quiet is. */
const QUIET_MS = 180_000;

/**
 * A paired computer's local models (Ollama), through Spiridush Desktop. The path after `/ollama` is Ollama's own
 * (`/api/tags`, `/api/chat`, `/api/generate`, `/v1/chat/completions`…), so a client pointed at
 * `<admin>/api/browsers/<id>/ollama` talks to that computer's Ollama as if it ran here, with the admin's session or
 * the agents' key (proxy.ts) in front. The app relays only the calls that list, describe and answer (models.rs),
 * only when its owner allows the local models, and the answer comes back as the model writes it: the status and
 * content type first, then the body in pieces (an NDJSON line per token for Ollama's own API with `stream: true`).
 * A refusal, or a computer that isn't connected, is a 502 with `{ ok: false, error }`.
 */
async function relay(req: NextRequest, { params }: Ctx) {
  const { id: raw, path } = await params;
  const id = parseBrowserId(raw);
  if (id === null) return NextResponse.json({ error: "bad id" }, { status: 400 });
  const hub = browserBridge();
  if (!hub) return NextResponse.json({ error: "the browser bridge runs only under server.mjs" }, { status: 503 });
  let body: unknown;
  if (req.method === "POST") {
    const text = await req.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        return NextResponse.json({ error: "the body must be JSON" }, { status: 400 });
      }
    }
  }
  const target = `/${path.map(encodeURIComponent).join("/")}${req.nextUrl.search}`;
  const by = req.headers.get("x-spiridush-by")?.slice(0, 60) || "Spiridush";

  // The pieces go out as they come; those before the stream is read wait their turn.
  const enc = new TextEncoder();
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  let gone = false;
  const early: (string | null | Error)[] = [];
  const deliver = (piece: string | null | Error) => {
    if (gone) return;
    if (!ctrl) {
      early.push(piece);
      return;
    }
    try {
      if (piece === null) ctrl.close();
      else if (piece instanceof Error) ctrl.error(piece);
      else ctrl.enqueue(enc.encode(piece));
    } catch {
      gone = true;
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
      for (const piece of early.splice(0)) deliver(piece);
    },
    cancel() {
      // the reader left: the model may finish on its own on the computer; its pieces go nowhere
      gone = true;
    },
  });

  let settleHead: (h: Head) => void = () => {};
  const head = new Promise<Head>((resolve) => (settleHead = resolve));
  let headed = false;
  hub
    .command(id, "ollama", { method: req.method, path: target, body, by }, QUIET_MS, (c) => {
      if (c.head && !headed) {
        headed = true;
        settleHead({ ok: true, status: c.head.status, contentType: c.head.contentType });
      } else if (c.data !== undefined) deliver(c.data);
    })
    .then(
      () => {
        if (!headed) settleHead({ ok: false, error: "the computer answered without a body" });
        deliver(null);
      },
      (e: unknown) => {
        const error = e instanceof Error ? e.message : String(e);
        if (!headed) settleHead({ ok: false, error });
        deliver(new Error(error));
      },
    );
  const h = await head;
  if (!h.ok) return NextResponse.json({ ok: false, error: h.error }, { status: 502 });
  return new Response(stream, {
    status: h.status,
    headers: { "content-type": h.contentType, "cache-control": "no-store", "x-accel-buffering": "no" },
  });
}

export const GET = relay;
export const POST = relay;

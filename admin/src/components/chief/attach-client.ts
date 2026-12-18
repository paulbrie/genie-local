"use client";

// A picture or a video sent from the chat bar (paste, the paperclip, a drop): announced, sent in parts (File.slice,
// never read whole into memory; 3 at once, each retried on a network error), completed: an attachment ready for the
// next message, or the server's reason (its type is checked from its bytes there, not from its name or the browser's
// claim). See src/lib/chief/attach-api.ts.

import type { AttachmentView } from "@/lib/chief/attach-core";
import { BASE_PATH } from "@/lib/config";

const API = `${BASE_PATH}/api/chief/attachments`;
const PARALLEL = 3;

export class UploadFailed extends Error {}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

const reason = (j: Record<string, unknown>, status: number) => (typeof j.error === "string" ? j.error : `Not attached (${status}).`);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new DOMException("cancelled", "AbortError"));
      },
      { once: true },
    );
  });

/** Upload `file`; `onProgress` gets the share sent (0 to 1). Throws UploadFailed with the server's words. */
export async function uploadAttachment(file: File, opts: { signal: AbortSignal; onProgress: (share: number) => void; onStarted?: (id: string) => void }): Promise<AttachmentView> {
  const start = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: file.name || "pasted", size: file.size }), signal: opts.signal });
  const s = await jsonOf(start);
  if (!start.ok) throw new UploadFailed(reason(s, start.status));
  const id = String(s.id);
  const partSize = Number(s.partSize);
  const parts = Number(s.parts);
  opts.onStarted?.(id);
  const queue = Array.from({ length: parts }, (_, i) => i);
  let sent = 0;
  const send = async (n: number) => {
    const chunk = file.slice(n * partSize, Math.min(file.size, (n + 1) * partSize));
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${API}/${id}/parts/${n}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: chunk, signal: opts.signal });
      } catch (e) {
        if (opts.signal.aborted || attempt >= 4) throw e;
        await sleep(800 * 2 ** attempt, opts.signal);
        continue;
      }
      if (res.ok) {
        sent += chunk.size;
        opts.onProgress(file.size ? sent / file.size : 1);
        return;
      }
      const j = await jsonOf(res);
      // (a refusal won't change by trying again: a wrong type, too large, gone)
      if (res.status < 500 || attempt >= 4) throw new UploadFailed(reason(j, res.status));
      await sleep(800 * 2 ** attempt, opts.signal);
    }
  };
  opts.onProgress(0);
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, parts) }, async () => {
      for (let n = queue.shift(); n !== undefined; n = queue.shift()) await send(n);
    }),
  );
  const done = await fetch(`${API}/${id}/complete`, { method: "POST", signal: opts.signal });
  const j = await jsonOf(done);
  if (!done.ok) throw new UploadFailed(reason(j, done.status));
  return j.attachment as AttachmentView;
}

/** Drop an upload not sent (the server removes its bytes); never fails loudly. */
export function dropUpload(id: string): void {
  void fetch(`${API}/${id}`, { method: "DELETE" }).catch(() => {});
}

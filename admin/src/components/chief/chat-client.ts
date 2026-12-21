import { toast } from "sonner";

import { BASE_PATH } from "@/lib/config";

/** A JSON call to the admin; a network failure is a status 0 with words. */
export async function call(path: string, method: string, body?: unknown): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  try {
    const res = await fetch(`${BASE_PATH}${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, json };
  } catch {
    return { ok: false, status: 0, json: { error: "The admin can't be reached right now. Nothing was sent." } };
  }
}

export const errorOf = (r: { status: number; json: Record<string, unknown> }) => (typeof r.json.error === "string" ? r.json.error : `Not sent (${r.status}).`);

export const clientKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

/**
 * Send a message to a stream (null: the main chat), with the ids of uploads ready for it: its id, or null when it
 * wasn't (the reason said). The client key makes a retry of the same send one message.
 */
export async function sendMessage(threadId: number | null, body: string, attachments: readonly string[] = []): Promise<number | null> {
  const r = await call("/api/chief/chat", "POST", { thread: threadId, body, clientKey: clientKey(), ...(attachments.length ? { attachments } : {}) });
  if (!r.ok) {
    toast.error(errorOf(r));
    return null;
  }
  if (r.json.reopened) toast.success("The thread was closed: your message opened it again.");
  return ((r.json.message as { id?: number } | undefined)?.id ?? null) as number | null;
}

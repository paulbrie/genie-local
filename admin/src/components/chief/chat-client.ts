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

const clientKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

/**
 * Send a message to a stream (null: the main chat): its id, or null when it wasn't (the reason said). The client key
 * makes a retry of the same send one message.
 */
export async function sendMessage(threadId: number | null, body: string): Promise<number | null> {
  const r = await call("/api/chief/chat", "POST", { thread: threadId, body, clientKey: clientKey() });
  if (!r.ok) {
    toast.error(errorOf(r));
    return null;
  }
  if (r.json.reopened) toast.success("The thread was closed: your message opened it again.");
  return ((r.json.message as { id?: number } | undefined)?.id ?? null) as number | null;
}

/**
 * A pasted picture, kept where the terminals keep theirs (POST /api/terminals/<name>/image →
 * /tmp/admin-terminal-pastes/chief-page-<time>.png): its path on the server, or null (said why).
 */
export async function keepPicture(file: Blob): Promise<string | null> {
  try {
    const res = await fetch(`${BASE_PATH}/api/terminals/chief-page/image`, { method: "POST", headers: { "content-type": file.type }, body: file });
    const json = (await res.json().catch(() => ({}))) as { path?: string; error?: string };
    if (!res.ok || !json.path) {
      toast.error(`The picture wasn't kept: ${json.error ?? res.status}.`);
      return null;
    }
    return json.path;
  } catch {
    toast.error("The picture wasn't kept: the admin can't be reached.");
    return null;
  }
}

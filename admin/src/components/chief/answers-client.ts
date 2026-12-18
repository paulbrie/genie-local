import { toast } from "sonner";

import type { ItemResult } from "@/lib/chief/api";
import type { AnswerItem, AnswerVia } from "@/lib/chief/core";
import { BASE_PATH } from "@/lib/config";

/**
 * Answers sent from the page (the Decisions tab, a thread's card, the chat's "Needs you"): POST /api/chief/answers.
 * The results come back per decision (first answer wins), with why the chief can't be told now (null: it's being
 * told). A refusal of the whole request is said in a toast and gives null.
 */
export async function postAnswers(via: AnswerVia, items: AnswerItem[]): Promise<{ results: ItemResult[]; waitsFor: string | null } | null> {
  try {
    const res = await fetch(`${BASE_PATH}/api/chief/answers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ via, items, tzOffset: new Date().getTimezoneOffset() }),
    });
    const json = (await res.json().catch(() => ({}))) as { results?: ItemResult[]; waitsFor?: string | null; error?: string };
    if (!res.ok || !json.results) {
      toast.error(json.error ?? `Not recorded (${res.status}).`);
      return null;
    }
    return { results: json.results, waitsFor: json.waitsFor ?? null };
  } catch {
    toast.error("Not sent: the admin can't be reached. Nothing was recorded.");
    return null;
  }
}

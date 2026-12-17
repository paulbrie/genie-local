"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { lookUpMailbox, MailNotReady, switchMailOff, switchMailOn } from "@/lib/mail-requests";
import { signedInAs } from "@/lib/signed-in-as";

// Settings → Email: switching the reading of mail on and off, looking the address up. An admin session only (server
// actions take the session cookie, never an API key or a portal token); each change is in the pane's Changes.

type Result = { ok: true; address?: string } | { error: string };

const notReady = (e: unknown): Result | null => (e instanceof MailNotReady ? { error: e.message } : null);

export async function switchMailAction(on: boolean): Promise<Result> {
  const by = await signedInAs();
  const want = z.boolean().parse(on);
  try {
    if (want) {
      const r = await switchMailOn(by);
      revalidatePath("/settings/email");
      return r;
    }
    await switchMailOff(by);
    revalidatePath("/settings/email");
    return { ok: true };
  } catch (e) {
    const nr = notReady(e);
    if (nr) return nr;
    console.error("[mail-requests] switch:", e);
    return { error: "Couldn't change it (see the server log)." };
  }
}

export async function lookUpAddressAction(): Promise<Result> {
  const by = await signedInAs();
  try {
    const r = await lookUpMailbox(by);
    revalidatePath("/settings/email");
    return r;
  } catch (e) {
    const nr = notReady(e);
    if (nr) return nr;
    console.error("[mail-requests] look up:", e);
    return { error: "Couldn't look it up (see the server log)." };
  }
}

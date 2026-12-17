"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { chooseMailProject, lookUpMailbox, MailActNotReady, MailNotReady, setMailMode, setMailZone, switchMailOff, switchMailOn } from "@/lib/mail-requests";
import { signedInAs } from "@/lib/signed-in-as";
import { validZone } from "@/lib/viewer-tz.mjs";

// Settings → Email: switching the reading of mail on and off, only logging or acting, the time zone a question's days
// are counted in, looking the address up, giving a held mail its project. An admin session only (server actions take the session cookie, never an API key or a
// portal token); each change is in the pane's Changes.

type Result = { ok: true; address?: string } | { error: string };

const notReady = (e: unknown): Result | null => (e instanceof MailNotReady || e instanceof MailActNotReady ? { error: e.message } : null);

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

/**
 * Only log, or create requests and answer: for mail received from now on. Acting keeps the browser's time zone
 * (`zone`, an IANA name, checked here; anything else is left out) when none is kept yet.
 */
export async function setModeAction(act: boolean, zone?: string | null): Promise<Result> {
  const by = await signedInAs();
  const want = z.boolean().parse(act);
  try {
    await setMailMode(want, by, validZone(zone));
    revalidatePath("/settings/email");
    return { ok: true };
  } catch (e) {
    const nr = notReady(e);
    if (nr) return nr;
    console.error("[mail-requests] mode:", e);
    return { error: "Couldn't change it (see the server log)." };
  }
}

/** A general question's days are counted in this browser's time zone (`zone`, an IANA name) from now on. */
export async function setZoneAction(zone: string): Promise<Result> {
  const by = await signedInAs();
  const want = validZone(zone);
  if (!want) return { error: "That isn't a time zone this server knows." };
  try {
    await setMailZone(want, by);
    revalidatePath("/settings/email");
    return { ok: true };
  } catch (e) {
    const nr = notReady(e);
    if (nr) return nr;
    console.error("[mail-requests] zone:", e);
    return { error: "Couldn't change it (see the server log)." };
  }
}

/** A held mail becomes a request on the project chosen (one its sender may ask on); they get the reply naming it. */
export async function chooseProjectAction(requestId: number, projectId: number): Promise<Result> {
  const by = await signedInAs();
  const ids = z.object({ requestId: z.number().int().positive(), projectId: z.number().int().positive() }).safeParse({ requestId, projectId });
  if (!ids.success) return { error: "Choose a project." };
  try {
    const r = await chooseMailProject(ids.data.requestId, ids.data.projectId, by);
    revalidatePath("/settings/email");
    return r;
  } catch (e) {
    const nr = notReady(e);
    if (nr) return nr;
    console.error("[mail-requests] choose:", e);
    return { error: "Couldn't do it (see the server log)." };
  }
}

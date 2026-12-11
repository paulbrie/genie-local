import { PORTAL_TOKEN_RE } from "./core";

/**
 * The invitations a device holds for the portal (portal-app.tsx). An invitation is for one project (a portal_users
 * row, its token), so someone on several projects has one link for each: the page keeps every link opened or
 * pasted on the device, the one in use first, and switches between them from its header. Kept in localStorage
 * under ACCOUNTS_KEY as JSON; the key that held the single token before (LEGACY_TOKEN_KEY) is read into the list
 * once. The names are what /api/portal/me last said, so the switcher can show them before asking again.
 */
export type Account = { token: string; project: string | null; user: string | null };

export const ACCOUNTS_KEY = "spiridus-portal-accounts";
export const LEGACY_TOKEN_KEY = "spiridus-portal-token";

/** The token of an invitation link, or of the text someone pasted (the link, or the token alone). */
export function tokenIn(text: string): string | null {
  const t = text.trim().split("#").pop() ?? "";
  return PORTAL_TOKEN_RE.test(t) ? t : null;
}

const name = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);

/** The list as stored (anything that isn't one is nothing), with the single token of before added at the front. */
export function parseAccounts(raw: string | null | undefined, legacy?: string | null): Account[] {
  let list: Account[] = [];
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const a of parsed as { token?: unknown; project?: unknown; user?: unknown }[]) {
          if (a && typeof a.token === "string" && PORTAL_TOKEN_RE.test(a.token) && !list.some((x) => x.token === a.token)) list.push({ token: a.token, project: name(a.project), user: name(a.user) });
        }
      }
    } catch {
      /* not ours */
    }
  }
  if (legacy && PORTAL_TOKEN_RE.test(legacy)) list = addAccount(list, legacy);
  return list;
}

/** The token's account first (in use): added when new, kept with its names when known. */
export function addAccount(list: Account[], token: string): Account[] {
  const had = list.find((a) => a.token === token);
  return [had ?? { token, project: null, user: null }, ...list.filter((a) => a.token !== token)];
}

/** Without the token's account (its link ended, or the person left the project). */
export const dropAccount = (list: Account[], token: string): Account[] => list.filter((a) => a.token !== token);

/** The account with what the server says it is. */
export const nameAccount = (list: Account[], token: string, project: string, user: string): Account[] => list.map((a) => (a.token === token ? { ...a, project: name(project), user: name(user) } : a));

/** What to call an account in the switcher. */
export const accountLabel = (a: Account) => a.project ?? "Another project";

// The admin's HTTP API, as a local script uses it (scripts/boards-mcp.mjs does the same): straight to the app on the
// loopback, signed in with the admin's own ADMIN_USER / ADMIN_PASSWORD, read from the environment or from the admin's
// .env.local. The credentials and the session cookie stay inside this process: never printed, never written.

import { readFileSync } from "node:fs";

export type AdminOptions = {
  /** the admin's origin and basePath; prod listens on 127.0.0.1:3002 */
  base?: string;
  /** the env file to read ADMIN_USER / ADMIN_PASSWORD from */
  envFile?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export class AdminError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** One value out of an env file, or "". */
function fromEnvFile(file: string, name: string): string {
  try {
    const env = readFileSync(file, "utf8");
    return new RegExp(`^${name}=(.*)$`, "m").exec(env)?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
  } catch {
    return "";
  }
}

export function createAdmin(o: AdminOptions = {}) {
  const base = (o.base ?? process.env.COS_TUI_ADMIN_URL ?? "http://127.0.0.1:3002/admin").replace(/\/$/, "");
  const origin = new URL(base).origin;
  const envFile = o.envFile ?? process.env.COS_TUI_ADMIN_ENV ?? "/opt/project/admin/.env.local";
  const timeoutMs = o.timeoutMs ?? 10_000;
  const doFetch = o.fetch ?? fetch;
  let cookie: string | null = null;
  let signing: Promise<boolean> | null = null;

  async function signIn(): Promise<boolean> {
    const username = process.env.ADMIN_USER || fromEnvFile(envFile, "ADMIN_USER");
    const password = process.env.ADMIN_PASSWORD || fromEnvFile(envFile, "ADMIN_PASSWORD");
    if (!username || !password) return false;
    const res = await doFetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const set = res.headers.get("set-cookie") ?? "";
    cookie = res.ok && set.startsWith("admin_session=") ? set.split(";")[0] : null;
    return cookie !== null;
  }

  async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const send = () =>
      doFetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: { "Content-Type": "application/json", Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    let res: Response;
    try {
      res = await send();
      if (res.status === 401) {
        signing ??= signIn().finally(() => (signing = null));
        if (!(await signing)) throw new AdminError("can't sign in to the admin: no ADMIN_USER / ADMIN_PASSWORD, or they were refused", 401);
        res = await send();
      }
    } catch (e) {
      if (e instanceof AdminError) throw e;
      throw new AdminError(`the admin can't be reached at ${base} (${(e as Error).name === "TimeoutError" ? "timed out" : "no answer"})`, 0);
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const said = json && typeof json === "object" && "error" in json ? String((json as { error: unknown }).error).slice(0, 200) : "";
      throw new AdminError(`the admin answered ${res.status} to ${path.split("?")[0]}${said ? `: ${said}` : ""}`, res.status);
    }
    return json as T;
  }

  return { base, get: <T>(path: string) => call<T>(path), post: <T>(path: string, body: unknown) => call<T>(path, { method: "POST", body }) };
}

export type Admin = ReturnType<typeof createAdmin>;

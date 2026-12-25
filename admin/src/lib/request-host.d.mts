// Types for request-host.mjs (plain JS so server.mjs can import it).

export function requestHost(host: string | string[] | null | undefined): string;
export function publicHostsOf(env?: Record<string, string | undefined>): string[];
export function sameOriginHost(
  origin: string | null | undefined,
  host: string | string[] | null | undefined,
  publicHosts: readonly string[],
): boolean;

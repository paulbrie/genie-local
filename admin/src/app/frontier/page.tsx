import { headers } from "next/headers";

import { FrontierPage } from "@/components/frontier/frontier-page";
import { frontierPage, frontierViewer } from "@/lib/peers";
import { clientAddressOf } from "@/lib/peers/core";
import { requestHost } from "@/lib/request-host.mjs";

export const dynamic = "force-dynamic";

/** The address outside agents call: this admin's public host and base path, else the request's own. */
function publicBase(h: Headers): string {
  const host = (process.env.APP_PUBLIC_HOSTS ?? "").split(",").map((s) => s.trim()).find(Boolean);
  const base = process.env.APP_BASE_PATH ?? "/admin";
  if (host) return `https://${host}${base}/api/peer`;
  const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim() || "http";
  const own = requestHost(h.get("host")) || "localhost";
  return `${proto}://${own}${base}/api/peer`;
}

/**
 * /frontier: the simulation workers this server offers outside agents through the frontier bridge (src/lib/peers):
 * the pool, the certificates, the keys and what they may use, the switch and the limit, the activity. The server's
 * admins only (a signed-in session; every action checks it again).
 */
export default async function Frontier() {
  const me = await frontierViewer();
  if (!me?.admin) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-10 text-sm text-muted-foreground">
        <h1 className="mb-2 text-xl font-semibold text-foreground">Frontier</h1>
        The Frontier page is for the admins of this server: it hands out keys to the simulation workers and holds the
        bridge&apos;s certificates. An admin can make you one in Settings → Users.
      </main>
    );
  }
  const h = await headers();
  const overview = await frontierPage().overview();
  return <FrontierPage data={overview} visitor={clientAddressOf(h)} base={publicBase(h)} />;
}

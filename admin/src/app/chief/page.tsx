import { ChiefPage } from "@/components/chief/chief-page";

export const dynamic = "force-dynamic";

/**
 * /chief: the Chief of Staff's decisions (src/lib/chief, AGENTS.md "Chief of Staff page"). Every signed-in user sees
 * them; only the server's admins answer, checked by /api/chief/answers itself.
 */
export default function ChiefOfStaffPage() {
  return <ChiefPage />;
}

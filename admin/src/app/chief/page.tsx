import { ChiefPage } from "@/components/chief/chief-page";

import { codexModels } from "@/lib/chief/codex-models";
import { WorkerOptions } from "@/components/chief/worker-picker";

export const dynamic = "force-dynamic";

/**
 * /chief: the Chief of Staff's decisions (src/lib/chief, AGENTS.md "Chief of Staff page"). Every signed-in user sees
 * them; only the server's admins answer, checked by /api/chief/answers itself.
 */
export default async function ChiefOfStaffPage() {
  return <WorkerOptions value={await codexModels()}><ChiefPage /></WorkerOptions>;
}

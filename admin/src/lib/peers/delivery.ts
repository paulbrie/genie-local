// Peers, telling the chief (delivery.test.ts): for each live key with messages the chief wasn't told of, one fixed line
// typed into its terminal (core.ts nudgeLine: who and which ids, never the text), at most one every 2 minutes per key,
// several messages in one line. No chief, or a prompt on its screen (typeBrief refuses it), and they stay pending
// (`delivered: false` for the peer) until a later sweep gets through. The live admin sweeps every 30 s (./index.ts);
// the claim in the key's row, by the database's clock, keeps two admins on one database from both typing it.

import { nudgeLine, PEER_CLI } from "./core";
import { claimNudge, duePending, nudgeDone, nudgeFailed, type Db } from "./store";

export type DeliveryDeps = {
  db: Db;
  /** the Chief of Staff's terminal now, or null (chief-of-staff.ts chiefOf) */
  findChief: () => Promise<string | null>;
  /** type one line into a terminal and submit it, refusing at a prompt (task-delegate.ts sendBrief) */
  type: (terminal: string, line: string) => Promise<unknown>;
  cli?: string;
  log?: (line: string) => void;
};

export type SweepResult = { told: { name: string; ids: number[] }[]; waiting: { name: string; why: string }[] };

export class PeerDelivery {
  private lastWhy = new Map<number, string>();
  private running: Promise<SweepResult> | null = null;
  private again = false;

  constructor(private d: DeliveryDeps) {}

  /** One sweep, never two at once in a process: a call while one runs makes it go round once more after. */
  sweep(): Promise<SweepResult> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      let r: SweepResult;
      do {
        this.again = false;
        r = await this.once();
      } while (this.again);
      return r;
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async once(): Promise<SweepResult> {
    const out: SweepResult = { told: [], waiting: [] };
    const due = await duePending(this.d.db);
    if (!due.length) return out;
    let chief: string | null | undefined;
    for (const p of due) {
      if (!(await claimNudge(this.d.db, p.keyId))) continue;
      try {
        chief ??= await this.d.findChief();
        if (!chief) throw new Error("no Chief of Staff terminal");
        await this.d.type(chief, nudgeLine(p.name, p.ids, this.d.cli ?? PEER_CLI));
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        await nudgeFailed(this.d.db, p.keyId, why);
        out.waiting.push({ name: p.name, why });
        if (this.lastWhy.get(p.keyId) !== why) this.d.log?.(`[peers] ${p.name}: ${p.ids.length} message(s) wait: ${why}`);
        this.lastWhy.set(p.keyId, why);
        continue;
      }
      await nudgeDone(this.d.db, p.keyId, p.ids);
      this.lastWhy.delete(p.keyId);
      out.told.push({ name: p.name, ids: p.ids });
      this.d.log?.(`[peers] told the chief of ${p.name}'s message(s) ${p.ids.map((id) => `#${id}`).join(", ")}`);
    }
    return out;
  }
}

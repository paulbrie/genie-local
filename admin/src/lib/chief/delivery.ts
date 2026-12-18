// The Chief of Staff's decisions, telling the chief (store.test.ts runs it with a stand-in terminal): for the answers and
// questions recorded on the page that it wasn't told of, one fixed line typed into its terminal (core.ts answerLine:
// which decisions, who, the command that reads them; never an option or a comment), at most one every 20 s, everything
// pending folded into it. No chief, or a prompt on its screen (typeBrief refuses it), and they wait, the reason kept for
// the page, until a later sweep gets through. The claim in chief_delivery, by the database's clock, keeps two admins on
// one database from both typing it. Peers' delivery is the pattern (src/lib/peers/delivery.ts).

import { answerLine, COS_CLI } from "./core";
import { claimDelivery, deliveryDone, deliveryFailed, untold, type Db } from "./store";

export type ChiefDeliveryDeps = {
  db: Db;
  /** the Chief of Staff's terminal now, or null (chief-of-staff.ts chiefOf) */
  findChief: () => Promise<string | null>;
  /** type one line into a terminal and submit it, refusing at a prompt (task-delegate.ts sendBrief) */
  type: (terminal: string, line: string) => Promise<unknown>;
  cli?: string;
  log?: (line: string) => void;
};

export type ChiefSweep = { told: number[]; waiting: string | null };

export class ChiefDelivery {
  private lastWhy: string | null = null;
  private running: Promise<ChiefSweep> | null = null;
  private again = false;

  constructor(private d: ChiefDeliveryDeps) {}

  /** One sweep, never two at once in a process: a call while one runs makes it go round once more after. */
  sweep(): Promise<ChiefSweep> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      let r: ChiefSweep;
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

  private async once(): Promise<ChiefSweep> {
    const pending = await untold(this.d.db);
    if (!pending.length) return { told: [], waiting: null };
    if (!(await claimDelivery(this.d.db))) return { told: [], waiting: "spaced" };
    try {
      const chief = await this.d.findChief();
      if (!chief) throw new Error("no Chief of Staff terminal");
      await this.d.type(chief, answerLine(pending, this.d.cli ?? COS_CLI));
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      await deliveryFailed(this.d.db, why);
      if (this.lastWhy !== why) this.d.log?.(`[chief] ${pending.length} answer(s) wait: ${why}`);
      this.lastWhy = why;
      return { told: [], waiting: why };
    }
    await deliveryDone(this.d.db, pending.map((p) => p.eventId));
    this.lastWhy = null;
    const numbers = [...new Set(pending.map((p) => p.number))];
    this.d.log?.(`[chief] told the chief of ${numbers.map((n) => `D-${n}`).join(", ")}`);
    return { told: numbers, waiting: null };
  }
}

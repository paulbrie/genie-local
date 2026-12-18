// The Chief of Staff page, telling the chief (store.test.ts and chat-store.test.ts run it with a stand-in terminal): for
// the answers and questions recorded on the page and the people's chat messages it wasn't told of, one fixed line typed
// into its terminal (chat-core.ts deliveryLine: core.ts answerLine for the decisions, chatLine for the chat: which
// decisions, how many messages from whom and in which threads, the commands that read them; never an option, a comment,
// a message or a thread's title), at most one every 20 s, everything pending folded into it. No chief, or a prompt on
// its screen (typeBrief refuses it), and they wait, the reason kept for the page, until a later sweep gets through. The
// claim in chief_delivery, by the database's clock, keeps two admins on one database from both typing it. Before
// migration 0047 the chat isn't there and the decisions go on alone. Peers' delivery is the pattern
// (src/lib/peers/delivery.ts).

import { deliveryLine } from "./chat-core";
import { ChatNotReady, chatToldDone, untoldChat } from "./chat-store";
import { COS_CLI } from "./core";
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

/** What a sweep did: the decisions and the chat messages it told of, or why they wait. */
export type ChiefSweep = { told: number[]; chat: number[]; waiting: string | null };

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
    const chat = await untoldChat(this.d.db).catch((e) => {
      if (e instanceof ChatNotReady) return [];
      throw e;
    });
    if (!pending.length && !chat.length) return { told: [], chat: [], waiting: null };
    if (!(await claimDelivery(this.d.db))) return { told: [], chat: [], waiting: "spaced" };
    try {
      const chief = await this.d.findChief();
      if (!chief) throw new Error("no Chief of Staff terminal");
      await this.d.type(chief, deliveryLine(pending, chat, this.d.cli ?? COS_CLI));
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      await deliveryFailed(this.d.db, why);
      if (this.lastWhy !== why) this.d.log?.(`[chief] ${pending.length} answer(s) and ${chat.length} message(s) wait: ${why}`);
      this.lastWhy = why;
      return { told: [], chat: [], waiting: why };
    }
    await deliveryDone(this.d.db, pending.map((p) => p.eventId));
    await chatToldDone(this.d.db, chat.map((m) => m.id));
    this.lastWhy = null;
    const numbers = [...new Set(pending.map((p) => p.number))];
    const ids = chat.map((m) => m.id);
    this.d.log?.(`[chief] told the chief of ${[...numbers.map((n) => `D-${n}`), ...ids.map((n) => `M-${n}`)].join(", ")}`);
    return { told: numbers, chat: ids, waiting: null };
  }
}

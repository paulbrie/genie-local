// Peers, file transfers' sweep (files.test.ts with a store in memory, files-store.test.ts on a throwaway Postgres): an
// upload unfinished 24 hours after its announcement expires and its parts are removed; a check the admin never ended
// (a restart in it) may be asked for again; a received file nobody accepted in 30 days is removed, the peer's GET
// saying so; bytes whose removal failed are removed again; and, for each live key with received files the chief wasn't
// told of, one fixed line typed into its terminal (files-core.ts' fileNudgeLine: the key's name and the numbers, never
// the label, the note or the file), at most one every 2 minutes per key, held while there's no chief or a prompt is on
// its screen (sendBrief refuses it). The live admin sweeps every minute (./files-app.ts); the claim in the key's
// delivery row, by the database's clock, keeps two admins on one database from both typing it.

import { PEER_CLI } from "./core";
import { fileNudgeLine, type PeerFile } from "./files-core";
import { removeStored } from "./files-disk";
import type { FilesToTell } from "./files-store";

/** What the sweep needs of the database (files-store.ts' filesStoreOn). */
export type PeerFilesSweepStore = {
  expireUnfinished(): Promise<PeerFile[]>;
  releaseStuck(): Promise<number>;
  dropUnaccepted(): Promise<PeerFile[]>;
  leftovers(): Promise<PeerFile[]>;
  markRemoved(id: number): Promise<void>;
  dueToTell(): Promise<FilesToTell[]>;
  claimTell(keyId: number): Promise<boolean>;
  told(keyId: number, ids: number[]): Promise<void>;
  tellFailed(keyId: number, why: string): Promise<void>;
};

export type FilesSweepDeps = {
  store: PeerFilesSweepStore;
  /** the quarantine */
  root: string;
  /** the Chief of Staff's terminal now, or null (chief-of-staff.ts chiefOf) */
  findChief: () => Promise<string | null>;
  /** type one line into a terminal and submit it, refusing at a prompt (task-delegate.ts sendBrief) */
  type: (terminal: string, line: string) => Promise<unknown>;
  cli?: string;
  log?: (line: string) => void;
};

export type FilesSweepResult = {
  expired: number[];
  unaccepted: number[];
  released: number;
  removed: number[];
  told: { name: string; ids: number[] }[];
  waiting: { name: string; why: string }[];
};

export class PeerFilesSweeper {
  private lastWhy = new Map<number, string>();
  private running: Promise<FilesSweepResult> | null = null;
  private again = false;

  constructor(private d: FilesSweepDeps) {}

  /** One sweep, never two at once in a process: a call while one runs makes it go round once more after. */
  sweep(): Promise<FilesSweepResult> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      let r: FilesSweepResult;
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

  private async once(): Promise<FilesSweepResult> {
    const s = this.d.store;
    const out: FilesSweepResult = { expired: [], unaccepted: [], released: 0, removed: [], told: [], waiting: [] };
    out.expired = (await s.expireUnfinished()).map((f) => f.id);
    out.released = await s.releaseStuck();
    out.unaccepted = (await s.dropUnaccepted()).map((f) => f.id);
    for (const f of await s.leftovers()) {
      try {
        await removeStored(this.d.root, f.dir);
        await s.markRemoved(f.id);
        out.removed.push(f.id);
      } catch (e) {
        this.d.log?.(`[peers] files #${f.id}: not removed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (out.expired.length) this.d.log?.(`[peers] files expired unfinished: ${out.expired.map((id) => `#${id}`).join(", ")}`);
    if (out.unaccepted.length) this.d.log?.(`[peers] files removed after 30 days unaccepted: ${out.unaccepted.map((id) => `#${id}`).join(", ")}`);
    await this.tell(out);
    return out;
  }

  private async tell(out: FilesSweepResult): Promise<void> {
    const due = await this.d.store.dueToTell();
    let chief: string | null | undefined;
    for (const p of due) {
      if (!(await this.d.store.claimTell(p.keyId))) continue;
      try {
        chief ??= await this.d.findChief();
        if (!chief) throw new Error("no Chief of Staff terminal");
        await this.d.type(chief, fileNudgeLine(p.name, p.ids, this.d.cli ?? PEER_CLI));
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        await this.d.store.tellFailed(p.keyId, why);
        out.waiting.push({ name: p.name, why });
        if (this.lastWhy.get(p.keyId) !== why) this.d.log?.(`[peers] ${p.name}: ${p.ids.length} file(s) wait: ${why}`);
        this.lastWhy.set(p.keyId, why);
        continue;
      }
      await this.d.store.told(p.keyId, p.ids);
      this.lastWhy.delete(p.keyId);
      out.told.push({ name: p.name, ids: p.ids });
      this.d.log?.(`[peers] told the chief of ${p.name}'s file(s) ${p.ids.map((id) => `#${id}`).join(", ")}`);
    }
  }
}

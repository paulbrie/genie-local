import { promises as fs } from "node:fs";

import { ingestTermLine, newTermParse, termSince, type TermDelta, type TermParse } from "@/lib/agent-term-core";

/**
 * A staffer's terminal, read from its transcript's tail (the parse in agent-term-core.ts): the last TERM_TAIL_BYTES of
 * it the first time, then only what was appended. Bounded work per read: a file unchanged (inode, size, mtime) is not
 * read at all; one grown by more than TERM_TAIL_BYTES since, replaced or cut is read again from its tail (a new parse:
 * its cursors start over). Kept for the latest `kept` transcripts asked, whoever asks; two asks at once share one read.
 * Read-only. `resolve` finds an agent's transcript (index.ts: agent-team.ts agentFileOf, the tasks folder's link);
 * tested on files of its own (agent-term.test.ts).
 */

export const TERM_TAIL_BYTES = 1024 * 1024;

export type TermRead = { partial: boolean; delta: TermDelta };

type Tracked = {
  abs: string;
  ino: number;
  /** where the next read starts: just past the last whole line */
  offset: number;
  mtimeMs: number;
  /** read from its tail: what came before isn't in the parse */
  partial: boolean;
  parse: TermParse;
  used: number;
};

/** The whole lines between `from` and `to` (at most TERM_TAIL_BYTES), from the first newline when `skip` (a cut
 *  line); where the next read starts (a partial last line is read again next time). */
async function readTail(abs: string, from: number, to: number, skip: boolean, feed: (line: string) => void): Promise<number> {
  const handle = await fs.open(abs, "r");
  try {
    const buf = Buffer.alloc(to - from);
    const { bytesRead } = await handle.read(buf, 0, buf.length, from);
    let data = buf.subarray(0, bytesRead);
    let start = 0;
    if (skip) {
      const nl = data.indexOf(0x0a);
      if (nl === -1) return from + bytesRead;
      start = nl + 1;
    }
    const last = data.lastIndexOf(0x0a);
    if (last < start) return from + start;
    data = data.subarray(start, last);
    for (const line of data.toString("utf8").split("\n")) if (line) feed(line);
    return from + last + 1;
  } finally {
    await handle.close();
  }
}

export function termReader(resolve: (sessionId: string, agentId: string) => Promise<string | null>, opts: { kept?: number; tail?: number } = {}) {
  const kept = opts.kept ?? 32;
  const tail = opts.tail ?? TERM_TAIL_BYTES;
  const tracked = new Map<string, Tracked>();
  const inflight = new Map<string, Promise<Tracked | null>>();

  async function refresh(key: string, sessionId: string, agentId: string): Promise<Tracked | null> {
    let t = tracked.get(key);
    let abs = t?.abs ?? (await resolve(sessionId, agentId));
    let st = abs ? await fs.stat(abs).catch(() => null) : null;
    if (!st && t) {
      // (its link moved: looked up again)
      abs = await resolve(sessionId, agentId);
      st = abs ? await fs.stat(abs).catch(() => null) : null;
    }
    if (!abs || !st || !st.isFile()) {
      tracked.delete(key);
      return null;
    }
    if (!t || t.abs !== abs || t.ino !== st.ino || st.size < t.offset || st.size - t.offset > tail) {
      const from = Math.max(0, st.size - tail);
      t = { abs, ino: st.ino, offset: from, mtimeMs: -1, partial: from > 0, parse: newTermParse(from === 0), used: 0 };
      tracked.set(key, t);
      t.offset = await readTail(abs, from, st.size, from > 0, (line) => ingestTermLine(t!.parse, line));
    } else if (st.size !== t.offset || st.mtimeMs !== t.mtimeMs) {
      const tr = t;
      tr.offset = await readTail(abs, tr.offset, st.size, false, (line) => ingestTermLine(tr.parse, line));
    }
    t.mtimeMs = st.mtimeMs;
    t.used = Date.now();
    if (tracked.size > kept) {
      const old = [...tracked.entries()].sort((a, b) => a[1].used - b[1].used).slice(0, tracked.size - kept);
      for (const [k] of old) tracked.delete(k);
    }
    return t;
  }

  return {
    /**
     * One of a session's agents as its terminal shows it: the steps new or changed since `cursor` (all those kept,
     * `reset`, for none or another parse's), and whether its start was before the tail read. Null when its transcript
     * isn't there.
     */
    async read(sessionId: string, agentId: string, cursor: string | null): Promise<TermRead | null> {
      const key = `${sessionId}/${agentId}`;
      let p = inflight.get(key);
      if (!p) {
        p = refresh(key, sessionId, agentId).finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      const t = await p;
      return t ? { partial: t.partial, delta: termSince(t.parse, cursor) } : null;
    },
    /** how many transcripts are kept (for the tests) */
    size: () => tracked.size,
  };
}

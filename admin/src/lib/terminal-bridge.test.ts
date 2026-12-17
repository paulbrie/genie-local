/** The terminal socket's retries: spaced out, never piling up at one moment. And the pastes link's walk over wrapped rows. */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { SLOW_MS, retryDelay, wrappedRows } from "./terminal-bridge";

/**
 * A buffer as xterm's: getLine(i) reads a circular list (CircularList.get, `(start + i) % maxLength`), so past the last
 * row it hands back rows from the top again, never undefined. `wrapped[i]`: row i + 1 continues the row above it.
 * It counts its reads and throws past 50 a row, where a walk that doesn't stop at the end would go on for ever.
 */
function buffer(wrapped: boolean[]) {
  let reads = 0;
  return {
    length: wrapped.length,
    getLine(i: number) {
      if (++reads > 50 * wrapped.length) throw new Error(`getLine read ${reads} times: the walk went round the buffer`);
      return i < 0 ? undefined : { isWrapped: wrapped[i % wrapped.length] };
    },
  };
}

describe("wrappedRows", () => {
  it("finds a wrapped line's rows from any of them", () => {
    // rows 1-3 one line, 4-5 another, 6 alone
    const buf = buffer([false, true, true, false, true, false]);
    assert.deepEqual(wrappedRows(buf, 1, 100), [1, 3]);
    assert.deepEqual(wrappedRows(buf, 3, 100), [1, 3]);
    assert.deepEqual(wrappedRows(buf, 4, 100), [4, 5]);
    assert.deepEqual(wrappedRows(buf, 6, 100), [6, 6]);
  });

  it("stops at the buffer's last row when every row is wrapped", () => {
    // A pane drawn wider than the terminal (narrowed, tmux not yet redrawn at the new size): each row runs over into
    // the next, so every row of the screen is marked wrapped, the first too once it has scrolled. A hover asked for
    // links there, and the walk went round the buffer for ever: the page hung (2026-12-17).
    const buf = buffer(Array(24).fill(true));
    assert.deepEqual(wrappedRows(buf, 5, 100), [1, 24]);
    assert.deepEqual(wrappedRows(buf, 24, 100), [1, 24]);
  });

  it("goes at most `max` rows each way", () => {
    const buf = buffer(Array(10_000).fill(true));
    assert.deepEqual(wrappedRows(buf, 5000, 10), [4990, 5010]);
    assert.deepEqual(wrappedRows(buf, 3, 10), [1, 13]);
  });
});

describe("retryDelay", () => {
  it("starts at 1.5 s and doubles to 8 s", () => {
    assert.deepEqual([1, 2, 3, 4, 5, 20].map((n) => retryDelay(n, 0.5)), [1500, 3000, 6000, 8000, 8000, 8000]);
    assert.equal(retryDelay(0, 0.5), 1500);
  });

  it("spreads the terminals of a tab over ±20%", () => {
    assert.equal(retryDelay(1, 0), 1200);
    assert.equal(retryDelay(1, 1), 1800);
    assert.equal(retryDelay(9, 1), 9600);
  });

  it("calls a handshake slow after 5 s", () => {
    assert.equal(SLOW_MS, 5000);
  });
});

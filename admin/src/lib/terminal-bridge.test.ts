/** The terminal socket's retries: spaced out, never piling up at one moment. */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { SLOW_MS, retryDelay } from "./terminal-bridge";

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

import { test } from "node:test";
import assert from "node:assert/strict";
import { lineTotal } from "../src/cart.ts";

test("lineTotal is exported and rounds one line", () => {
  assert.equal(typeof lineTotal, "function");
  assert.equal(lineTotal({ price: 9.99, qty: 3, discount: 0.1 }), 26.97);
  assert.equal(lineTotal({ price: 2.5, qty: 4 }), 10);
  assert.equal(lineTotal({ price: 0.35, qty: 7 }), 2.45);
});

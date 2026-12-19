import { test } from "node:test";
import assert from "node:assert/strict";
import { subtotal, receiptLines } from "../src/cart.ts";

const lines = [
  { price: 9.99, qty: 3, discount: 0.1 },
  { price: 2.5, qty: 4 },
  { price: 0.35, qty: 7 },
];

test("subtotal adds the rounded lines", () => {
  assert.equal(subtotal(lines), 39.42);
  assert.equal(subtotal([]), 0);
});

test("receiptLines shows each line", () => {
  assert.deepEqual(receiptLines(lines), ["3 x 9.99 = 26.97", "4 x 2.50 = 10.00", "7 x 0.35 = 2.45"]);
});

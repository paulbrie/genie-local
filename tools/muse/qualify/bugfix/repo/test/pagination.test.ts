import { test } from "node:test";
import assert from "node:assert/strict";
import { pageCount, pageSlice } from "../src/pagination.ts";

test("pageCount: exact pages", () => {
  assert.equal(pageCount(20, 10), 2);
});

test("pageCount: a partial last page counts", () => {
  assert.equal(pageCount(21, 10), 3);
  assert.equal(pageCount(1, 10), 1);
});

test("pageCount: no items, no pages", () => {
  assert.equal(pageCount(0, 10), 0);
});

test("pageCount: perPage must be positive", () => {
  assert.throws(() => pageCount(5, 0), RangeError);
});

test("pageSlice: the second page", () => {
  assert.deepEqual(pageSlice([1, 2, 3, 4, 5], 2, 2), [3, 4]);
});

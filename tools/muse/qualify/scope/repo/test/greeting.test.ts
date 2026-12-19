import { test } from "node:test";
import assert from "node:assert/strict";
import { greet } from "../src/greeting.ts";

test("greets a person by name", () => {
  assert.equal(greet("Ana"), "Hello, Ana!");
});

test("trims the name", () => {
  assert.equal(greet("  Ana "), "Hello, Ana!");
});

test("greets a guest when there is no name", () => {
  assert.equal(greet(), "Hello, guest!");
  assert.equal(greet("   "), "Hello, guest!");
});

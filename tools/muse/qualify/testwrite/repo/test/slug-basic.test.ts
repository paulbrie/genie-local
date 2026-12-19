import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slug.ts";

test("lower case, hyphens between words", () => {
  assert.equal(slugify("Hello World!"), "hello-world");
});

test("no hyphen at either end", () => {
  assert.equal(slugify("  --Ready, set, go--  "), "ready-set-go");
});

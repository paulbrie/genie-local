// The browser tab's count (title-badge.ts): its place in the title, who it counts for.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { badgedTitle, iconLabel, plainTitle, tabCount } from "./title-badge";

describe("the browser tab's count", () => {
  it("goes in front of the title, replaces itself, and leaves at 0", () => {
    assert.equal(badgedTitle("paul - Genie", 3), "(3) paul - Genie");
    assert.equal(badgedTitle("(3) paul - Genie", 5), "(5) paul - Genie");
    assert.equal(badgedTitle("(5) paul - Genie", 0), "paul - Genie");
    assert.equal(badgedTitle("paul - Genie", 0), "paul - Genie");
    assert.equal(badgedTitle("paul - Genie", 140), "(99+) paul - Genie");
    assert.equal(badgedTitle("(99+) paul - Genie", 2), "(2) paul - Genie");
    assert.equal(plainTitle("(12) paul - Genie"), "paul - Genie");
    // a title of its own in brackets isn't taken for a count
    assert.equal(badgedTitle("(draft) notes", 1), "(1) (draft) notes");
    assert.equal(badgedTitle("paul - Genie", Number.NaN), "paul - Genie");
    // an empty title (between two pages) gets no count, and a count left alone, trimmed by document.title, goes
    assert.equal(badgedTitle("", 3), "");
    assert.equal(badgedTitle("(3)", 3), "");
    assert.equal(plainTitle("(3)"), "");
  });

  it("counts decisions waiting and unseen answers for an admin, only the answers for a member, nothing when hidden", () => {
    assert.equal(tabCount({ waiting: 3, answers: 1, admin: true, shown: true }), 4);
    assert.equal(tabCount({ waiting: 3, answers: 1, admin: false, shown: true }), 1);
    assert.equal(tabCount({ waiting: 3, answers: 0, admin: false, shown: true }), 0);
    // not known yet whether an admin: the decisions wait for the answer that says so
    assert.equal(tabCount({ waiting: 3, answers: 0, admin: null, shown: true }), 0);
    assert.equal(tabCount({ waiting: 3, answers: 2, admin: true, shown: false }), 0);
  });

  it("the favicon's badge: up to 9, then 9+", () => {
    assert.deepEqual([0, 1, 9, 10, 250].map(iconLabel), ["0", "1", "9", "9+", "9+"]);
  });
});

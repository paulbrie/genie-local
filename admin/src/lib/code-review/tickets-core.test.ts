import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { findingKey, findingTicket, markerKeys, ticketMarker } from "./tickets-core";

const finding = {
  severity: "low" as const,
  file: "scripts/railway-start.mjs",
  line: 32,
  title: "A failed spawn of the agent worker crashes the start script",
  detail: "The worker is started with node_modules/.bin/tsx, a devDependency.\n",
};
const review = { id: "2c798014", at: "2026-12-07T10:42:13.000Z", repo: "/opt/project/projects/acccess", branch: "main", head: "6cebafebcf46d176", commits: ["fix: one", "feat: two\n\nbody"] };

describe("a finding as a ticket", () => {
  it("is known by its file and title, not its line or wording's case and spacing", () => {
    const k = findingKey(finding);
    assert.match(k, /^[0-9a-f]{8}$/);
    assert.equal(findingKey({ ...finding, line: 40 } as typeof finding), k);
    assert.equal(findingKey({ file: " scripts/railway-start.mjs", title: "a failed  spawn of the agent worker crashes the start script " }), k);
    assert.notEqual(findingKey({ ...finding, file: "scripts/other.mjs" }), k);
    assert.notEqual(findingKey({ ...finding, title: "Something else" }), k);
  });

  it("says where it is, what's wrong, what was pushed, and ends with its marker", () => {
    const t = findingTicket(review, finding);
    assert.equal(t.title, "Review (low): A failed spawn of the agent worker crashes the start script");
    assert.match(t.description, /^The review before push found this in a push of `main` \(2 commits, head 6cebafeb\), 2026-12-07 10:42 UTC\. Severity: low\./);
    assert.match(t.description, /\*\*`scripts\/railway-start\.mjs:32`\*\* in `\/opt\/project\/projects\/acccess`/);
    assert.match(t.description, /a devDependency\.\n\nCommits reviewed:\n- fix: one\n- feat: two\n/);
    assert.ok(t.description.endsWith(ticketMarker("2c798014", findingKey(finding))));
  });

  it("finds the marker again in a ticket's description, and nothing in others", () => {
    const t = findingTicket(review, finding);
    assert.deepEqual(markerKeys(t.description), [findingKey(finding)]);
    assert.deepEqual(markerKeys("(From Spiridush's Vercel tab, issue #3.)"), []);
    assert.deepEqual(markerKeys(null), []);
  });

  it("keeps a long title within a ticket's", () => {
    assert.equal(findingTicket(review, { ...finding, title: "x".repeat(300) }).title.length, 200);
  });
});

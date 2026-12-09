import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { feedbackIssue, feedbackNotice, refOf, type FeedbackContext } from "./feedback-core";

const ctx: FeedbackContext = {
  who: "ana@x.io",
  page: "https://box.example/admin/projects/shop",
  server: "https://box.example",
  build: "2c4789d",
  browser: "Chrome on macOS",
  screen: "1440×900",
  when: new Date("2026-12-09T10:00:00Z"),
};

describe("feedbackIssue", () => {
  it("marks the kind, puts the words first and the context after, bugs to the board and ideas to the backlog", () => {
    const i = feedbackIssue("bug", "  Deploy  button\nhangs ", "Clicked Deploy, nothing.", ctx);
    assert.equal(i.title, "[Bug] Deploy button hangs");
    assert.equal(i.status, "todo");
    assert.ok(i.description.startsWith("Clicked Deploy, nothing.\n\n---\n"));
    assert.ok(i.description.includes("- **From:** ana@x.io"));
    assert.ok(i.description.includes("- **Page:** https://box.example/admin/projects/shop"));
    assert.ok(i.description.includes("- **Browser:** Chrome on macOS (1440×900)"));
    assert.ok(i.description.includes("- **Sent:** 2026-12-09T10:00:00.000Z"));
    assert.equal(feedbackIssue("idea", "Dark wallpaper", "", { ...ctx, who: null, page: null, browser: null }).status, "backlog");
  });
  it("says when there are no details and who the shared login is", () => {
    const i = feedbackIssue("idea", "Dark wallpaper", "   ", { ...ctx, who: null, page: null, browser: null });
    assert.ok(i.description.startsWith("(no details given)"));
    assert.ok(i.description.includes("**From:** the shared admin login"));
    assert.ok(!i.description.includes("**Page:**"));
    assert.ok(!i.description.includes("**Browser:**"));
  });
});

describe("refOf / feedbackNotice", () => {
  it("finds the ref in the tracker's answer", () => {
    assert.equal(refOf("Created issue TER-42 (todo)"), "TER-42");
    assert.equal(refOf('{"ref":"SPR-7"}'), "SPR-7");
    assert.equal(refOf("ok"), null);
  });
  it("tells the admins who, where and what", () => {
    const n = feedbackNotice("bug", "Deploy button hangs", "Clicked Deploy, nothing.", ctx, "TER-42");
    assert.equal(n.subject, "[Spiridush bug] Deploy button hangs");
    assert.ok(n.body.startsWith("A bug report from ana@x.io on https://box.example, filed as TER-42: Deploy button hangs\n\nClicked Deploy, nothing."));
    assert.ok(n.body.includes("Page: https://box.example/admin/projects/shop"));
    assert.equal(n.chat, "A bug report from ana@x.io on https://box.example, filed as TER-42: Deploy button hangs\n\nClicked Deploy, nothing.");
    assert.ok(feedbackNotice("idea", "x", "", { ...ctx, who: null, server: null }, null).chat.startsWith("An idea from the shared admin login on a Spiridush server: x"));
  });
});

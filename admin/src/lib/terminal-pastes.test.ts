import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pasteMime, pastePaths, pasteUrl } from "./terminal-pastes";

describe("terminal pastes", () => {
  it("knows a paste's file name and nothing else", () => {
    assert.equal(pasteMime("admin-1796960770014.png"), "image/png");
    assert.equal(pasteMime("armata-440-1.jpg"), "image/jpeg");
    assert.equal(pasteMime("../../etc/passwd"), null);
    assert.equal(pasteMime("x.svg"), null);
    assert.equal(pasteMime("a/b.png"), null);
    assert.equal(pasteMime(""), null);
  });
  it("finds the paths in a line of output, with where they are", () => {
    const line = "see /tmp/admin-terminal-pastes/admin-1.png and /tmp/admin-terminal-pastes/t-2.webp.";
    assert.deepEqual(pastePaths(line), [
      { start: 4, end: 42, file: "admin-1.png" },
      { start: 47, end: 82, file: "t-2.webp" },
    ]);
    assert.deepEqual(pastePaths("/tmp/admin-terminal-pastes/evil.sh"), []);
    assert.deepEqual(pastePaths("nothing here"), []);
  });
  it("opens under the admin's base path", () => {
    assert.equal(pasteUrl("/admin", "admin-1.png"), "/admin/api/terminals/pastes/admin-1.png");
  });
});

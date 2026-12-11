import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { accountLabel, addAccount, dropAccount, nameAccount, parseAccounts, tokenIn } from "./accounts";

const A = "A".repeat(43);
const B = "B".repeat(43);
const C = "C".repeat(43);

describe("the portal's accounts on a device", () => {
  it("reads the token out of a link, or the token alone", () => {
    assert.equal(tokenIn(`https://box.example/admin/portal#${A}`), A);
    assert.equal(tokenIn(` ${A} `), A);
    assert.equal(tokenIn("https://box.example/admin/portal"), null);
    assert.equal(tokenIn("short"), null);
  });
  it("reads the stored list, drops what isn't an account, and takes the single token of before in front", () => {
    const raw = JSON.stringify([{ token: A, project: "Armata", user: "Ana" }, { token: "bad" }, { token: A }, { token: B, project: 7 }, "x"]);
    assert.deepEqual(parseAccounts(raw), [{ token: A, project: "Armata", user: "Ana" }, { token: B, project: null, user: null }]);
    assert.deepEqual(parseAccounts(raw, C)[0], { token: C, project: null, user: null });
    assert.equal(parseAccounts(raw, C).length, 3);
    assert.deepEqual(parseAccounts(null, A), [{ token: A, project: null, user: null }]);
    assert.deepEqual(parseAccounts("{not json", null), []);
    assert.deepEqual(parseAccounts(null, "nope"), []);
  });
  it("puts the account in use first, new or known, and keeps its names", () => {
    const list = parseAccounts(JSON.stringify([{ token: A, project: "Armata", user: "Ana" }, { token: B, project: "Shop", user: "Ana" }]));
    assert.deepEqual(addAccount(list, B).map((a) => a.token), [B, A]);
    assert.equal(addAccount(list, B)[0].project, "Shop");
    assert.deepEqual(addAccount(list, C).map((a) => a.token), [C, A, B]);
    assert.deepEqual(addAccount(list, A), list);
  });
  it("drops and names", () => {
    const list = addAccount(addAccount([], A), B);
    assert.deepEqual(dropAccount(list, B).map((a) => a.token), [A]);
    assert.deepEqual(dropAccount(list, C), list);
    assert.deepEqual(nameAccount(list, A, "Armata", "Ana")[1], { token: A, project: "Armata", user: "Ana" });
    assert.equal(nameAccount(list, A, "Armata", "Ana")[0].project, null);
    assert.equal(accountLabel(list[0]), "Another project");
    assert.equal(accountLabel({ token: A, project: "Armata", user: null }), "Armata");
  });
});

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  answerLine,
  canAnswer,
  canWithdraw,
  checkOptions,
  dedupeKey,
  describeItem,
  firstAnswerWords,
  isOneByOne,
  itemRefusal,
  laterUntil,
  lineName,
  ONE_BY_ONE,
  outcomeRefusal,
  parseBatch,
  pickOption,
  titleRefusal,
  titleWords,
  viewState,
  yesToAll,
  type Answerable,
} from "./core";

describe("chief decisions: a title stands alone", () => {
  it("takes one that names the action and its target", () => {
    for (const t of [
      "Push acccess #964, invite links expire after 7 days, to origin/main?",
      "Deploy the admin with the blink fix to production?",
      "Send the reply to Ioana with the new signature",
      "Give the key frontier-lab the frontier scope",
      "Delete 3 finished worktrees of armata (2.1 GB)",
      "Which signature to keep for mail: Short, or With phone?",
      "Push this branch of cos-tui (questions stay visible) to origin/main?",
    ]) {
      assert.equal(titleRefusal(t), null, t);
    }
  });

  it("refuses one too short to say what and which", () => {
    assert.match(titleRefusal("Push it?")!, /25 at least/);
    assert.match(titleRefusal("Deploy the admin now?")!, /25 at least/);
    assert.match(titleRefusal("x".repeat(161))!, /160 characters at most/);
    assert.match(titleRefusal("Push acccess #964 to origin\nand deploy it")!, /one line/);
  });

  it("refuses a pronoun as the target, a bare go-ahead and a pointer back", () => {
    for (const t of [
      "Shall I do it now, before the evening deploy window?",
      "Shall I push it to origin/main for the acccess project?",
      "Should we go ahead with that now that the tests pass?",
      "Do it now: the tests pass and the review is clean",
      "Is that OK with you, given what the review found?",
      "Which one should I keep, the short or the long one?",
      "Should I proceed? Everything is green on the test box",
      "Deploy this to production now that it's all green?",
      "Go ahead with the plan for the admin and the portal?",
    ]) {
      assert.ok(titleRefusal(t), t);
      assert.match(titleRefusal(t)!, /names no target|stands alone/, t);
    }
    assert.match(titleRefusal("Push the change as discussed to origin/main?")!, /stands alone/);
    assert.match(titleRefusal("Deploy the above to the production port of evoplayground")!, /names no target|stands alone/);
  });
});

describe("chief decisions: the same ask is one decision", () => {
  it("keys on the kind and the ticket when there is one, whatever the words", () => {
    const a = dedupeKey({ kind: "push", title: "Push acccess #964, invite links expire, to origin/main?", project: "acccess", ticket: 964 });
    const b = dedupeKey({ kind: "push", title: "Push the invite link expiry (#964) of acccess to main", project: "acccess", ticket: 964 });
    assert.equal(a, b);
    assert.equal(a, "push|acccess|#964");
    assert.notEqual(a, dedupeKey({ kind: "deploy", title: "Deploy acccess with #964, invite links expire", project: "acccess", ticket: 964 }));
  });

  it("else on the kind, the project and the title's words, sorted, with the little words out", () => {
    assert.equal(titleWords("Deploy the admin with the blink fix?"), "admin blink deploy fix");
    const a = dedupeKey({ kind: "deploy", title: "Deploy the admin with the blink fix?", project: "admin" });
    const b = dedupeKey({ kind: "deploy", title: "Shall I deploy the blink fix of the admin now?", project: "admin" });
    assert.equal(a, b);
    assert.notEqual(a, dedupeKey({ kind: "deploy", title: "Deploy the admin with the canvas renderer fix?", project: "admin" }));
    assert.notEqual(a, dedupeKey({ kind: "deploy", title: "Deploy the admin with the blink fix?", project: "spiridush-web" }));
  });

  it("takes the chief's own key, normalised", () => {
    const a = dedupeKey({ kind: "push", title: "Push acccess #964 to main, the invite links", key: " Push:Acccess: T964 " });
    assert.equal(a, "push|key|push:acccess:-t964");
    assert.equal(a, dedupeKey({ kind: "push", title: "something else entirely, worded otherwise", key: "push:acccess:-t964" }));
  });
});

describe("chief decisions: options", () => {
  it("are Yes and No, or 2 to 6 of their own", () => {
    assert.deepEqual(checkOptions([]), []);
    assert.deepEqual(checkOptions([" Short ", "With  phone"]), ["Short", "With phone"]);
    assert.ok("error" in (checkOptions(["Only one"]) as object));
    assert.ok("error" in (checkOptions(["a", "A"]) as object));
    assert.ok("error" in (checkOptions(["Ask", "No"]) as object));
    assert.ok("error" in (checkOptions(["1", "2", "3", "4", "5", "6", "7"]) as object));
    assert.ok("error" in (checkOptions(["x".repeat(41), "y"]) as object));
  });

  it("a typed word picks one: y/n, a name, the start of only one", () => {
    assert.equal(pickOption("y", []), "Yes");
    assert.equal(pickOption("NO", []), "No");
    assert.equal(pickOption("short", ["Short", "With phone"]), "Short");
    assert.equal(pickOption("wi", ["Short", "With phone"]), "With phone");
    assert.ok(typeof pickOption("yes", ["Short", "With phone"]) === "object");
    assert.ok(typeof pickOption("s", ["Short", "Signature"]) === "object");
  });
});

describe("chief decisions: states", () => {
  it("snoozed is open with a time ahead", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    assert.equal(viewState("open", new Date("2026-12-18T13:00:00Z"), now), "snoozed");
    assert.equal(viewState("open", new Date("2026-12-18T11:00:00Z"), now), "open");
    assert.equal(viewState("answered", new Date("2026-12-18T13:00:00Z"), now), "answered");
  });

  it("only an open one is answered; open or answered withdrawn; done and failed need an answer", () => {
    assert.deepEqual(
      (["open", "answered", "done", "failed", "withdrawn"] as const).map((s) => [canAnswer(s), canWithdraw(s)]),
      [
        [true, true],
        [false, true],
        [false, false],
        [false, false],
        [false, false],
      ],
    );
    assert.equal(outcomeRefusal("answered", true), null);
    assert.equal(outcomeRefusal("open", false), null);
    assert.match(outcomeRefusal("open", true)!, /isn't answered yet/);
    assert.match(outcomeRefusal("done", false)!, /done already/);
    assert.match(outcomeRefusal("withdrawn", false)!, /withdrawn already/);
  });

  it("tells who answered first", () => {
    assert.equal(firstAnswerWords({ number: 41, answerOption: "Yes", answeredByName: "Mara", state: "answered" }), "Mara answered D-41 first (Yes); yours wasn't recorded");
    assert.equal(firstAnswerWords({ number: 41, answerOption: null, answeredByName: null, state: "withdrawn" }), "D-41 is withdrawn now; yours wasn't recorded");
  });
});

const D = (number: number, kind: Answerable["kind"], extra: Partial<Answerable> = {}): Answerable => ({ number, kind, title: `decision ${number} of kind ${kind}`, options: [], state: "open", ...extra });
const QUEUE: Answerable[] = [D(41, "push"), D(42, "deploy"), D(43, "send_email"), D(44, "other", { options: ["Short", "With phone"] }), D(45, "start_worker"), D(46, "close_ticket", { state: "answered" }), D(48, "delete")];

describe("chief decisions: the typed batch", () => {
  it("reads numbers, words and comments, commas inside a comment kept", () => {
    const plan = parseBatch("41 yes, 45 no: wait for the nginx change, then retry; 44 short, D-48 later 4h", QUEUE);
    assert.deepEqual(plan.items, [
      { number: 41, act: "answer", option: "Yes" },
      { number: 45, act: "answer", option: "No", comment: "wait for the nginx change, then retry" },
      { number: 44, act: "answer", option: "Short" },
      { number: 48, act: "later", later: "4h" },
    ]);
    assert.deepEqual(plan.left, []);
  });

  it("leaves the one-by-one kinds' answers out and says so; asking and later stay", () => {
    const plan = parseBatch("41 y, 42 yes, 43 no, 48 yes, 42 ask: why the 4 minutes?, 48 later tomorrow", QUEUE);
    assert.deepEqual(
      plan.items.map((i) => [i.number, i.act]),
      [
        [41, "answer"],
        [42, "ask"],
        [48, "later"],
      ],
    );
    assert.deepEqual(
      plan.left.map((l) => l.why),
      ["D-42 is a deploy: answered one by one, on its card", "D-43 is a send email: answered one by one, on its card", "D-48 is a delete: answered one by one, on its card"],
    );
    for (const k of ONE_BY_ONE) assert.ok(isOneByOne(k));
    for (const k of ["push", "start_worker", "close_ticket", "other"]) assert.ok(!isOneByOne(k));
  });

  it("says what it can't take: an unknown number, an answered one, a twice, a bad word, an empty question", () => {
    const plan = parseBatch("99 yes, 46 yes, 41 yes, 41 no, 44 maybe, 45 ask", QUEUE);
    assert.deepEqual(plan.items, [{ number: 41, act: "answer", option: "Yes" }]);
    assert.deepEqual(
      plan.left.map((l) => l.why),
      [
        "D-99 isn't waiting for an answer",
        "D-46 is answered already",
        "D-41 twice: the first is kept",
        '"maybe" isn\'t one of its options (Short, With phone)',
        "asking about D-45 needs the question",
      ],
    );
    // a text with no number isn't an answer (and one after a comma, with none, stays in the entry before it)
    assert.equal(parseBatch("hello", QUEUE).left[0].why, 'an answer starts with a decision\'s number: "41 yes"');
  });

  it("describes each for the preview", () => {
    const [a, b, c] = parseBatch("41 yes: squash it, 45 later, 42 ask: why now?", QUEUE).items;
    assert.equal(describeItem(a, QUEUE[0]), "D-41 push · Yes: squash it");
    assert.equal(describeItem(b, QUEUE[4]), "D-45 start worker · later, 1 h");
    assert.equal(describeItem(c, QUEUE[1]), "D-42 deploy · ask: why now?");
  });

  it("a card answers any kind; a batch or Yes to all never a one-by-one one", () => {
    const deploy = QUEUE[1];
    assert.equal(itemRefusal({ number: 42, act: "answer", option: "Yes" }, deploy, "card"), null);
    assert.match(itemRefusal({ number: 42, act: "answer", option: "Yes" }, deploy, "all")!, /one by one/);
    assert.equal(itemRefusal({ number: 42, act: "later", later: "1h" }, deploy, "batch"), null);
    assert.match(itemRefusal({ number: 44, act: "answer", option: "Yes" }, QUEUE[3], "card")!, /isn't one of D-44's options/);
    assert.match(itemRefusal({ number: 41, act: "answer", option: "Yes", comment: "x".repeat(2001) }, QUEUE[0], "card")!, /2000 at most/);
  });

  it("Yes to all takes the open Yes/No ones a batch may answer, not put off, and names the rest", () => {
    const { take, left } = yesToAll([...QUEUE, { ...D(49, "push"), snoozed: true }]);
    assert.deepEqual(take.map((d) => d.number), [41, 45]);
    assert.deepEqual(left.map((d) => d.number), [42, 43, 48]);
  });
});

describe("chief decisions: what the chief is told", () => {
  it("one line: which, who, where from, the command; never an answer or a comment", () => {
    assert.equal(
      answerLine([{ number: 12, act: "answer", by: "Paul" }]),
      'Decision D-12 answered by "Paul" (an admin of this server, on the Chief of Staff page). Read it with: npm --prefix /opt/project/admin run -s cos -- decide answers',
    );
    assert.equal(
      answerLine(
        [
          { number: 14, act: "answer", by: "Paul" },
          { number: 12, act: "answer", by: "Mara Ionescu" },
          { number: 15, act: "question", by: "Paul" },
          { number: 12, act: "question", by: "Paul" },
        ],
        "cos",
      ),
      'Decisions D-12, D-14 answered and D-15 asked about by "Paul" and "Mara Ionescu" (admins of this server, on the Chief of Staff page). Read them with: cos decide answers',
    );
  });

  it("folds many, and a name is only letters, digits, spaces and . ' -", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ number: i + 1, act: "answer" as const, by: "Paul" }));
    assert.match(answerLine(many, "cos"), /^Decisions D-1, D-2, D-3, D-4, D-5 and 4 more answered by "Paul"/);
    assert.equal(lineName('Paul "; rm -rf / #\u001b[31m'), "Paul rm -rf 31m");
    assert.equal(lineName("‮Mara\u0007"), "Mara");
    assert.equal(lineName(""), "a user");
    assert.equal(lineName("Ioana-Maria O'Neil Jr."), "Ioana-Maria O'Neil Jr.");
    assert.equal(lineName("x".repeat(60)).length, 40);
  });

  it("later: an hour, four, or tomorrow at 9 where the person is", () => {
    const now = new Date("2026-12-18T22:30:00Z");
    assert.equal(laterUntil("1h", now).toISOString(), "2026-12-18T23:30:00.000Z");
    assert.equal(laterUntil("4h", now).toISOString(), "2026-12-19T02:30:00.000Z");
    // UTC
    assert.equal(laterUntil("tomorrow", now, 0).toISOString(), "2026-12-19T09:00:00.000Z");
    // New York (getTimezoneOffset 300): it's 17:30 there, tomorrow 9:00 is 14:00 UTC
    assert.equal(laterUntil("tomorrow", now, 300).toISOString(), "2026-12-19T14:00:00.000Z");
    // Bucharest (−120): it's 00:30 on the 19th there, tomorrow is the 20th, 9:00 = 07:00 UTC
    assert.equal(laterUntil("tomorrow", now, -120).toISOString(), "2026-12-20T07:00:00.000Z");
  });
});

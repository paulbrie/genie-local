import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addressTag,
  adminMailRight,
  agreedTag,
  backoffMs,
  cleanLine,
  decide,
  describeRow,
  errorWords,
  fileWords,
  filterMatches,
  isEmptyRequest,
  logFields,
  maskDigits,
  normalizeAddress,
  parseInboxPage,
  portalMailRight,
  projectAddress,
  projectNamed,
  requestTitle,
  senderOf,
  splitBody,
  subjectProject,
  type DecideContext,
  type InboxMessage,
  type LogRowView,
  type Person,
} from "./core";

const BOX = "lumen-3@mail.example";
const NOW = new Date("2026-12-17T20:00:00Z");

const verified = (from: string) => ({ verified: true, code: "verified", reason: `signed by ${from.split("@")[1]} and sent to this address`, domain: from.split("@")[1], automatic: false, from });

/** A message as parseInboxPage gives it. */
function msg(over: Partial<InboxMessage> & { verdict?: InboxMessage["verdict"] } = {}): InboxMessage {
  const received = over.receivedAt ?? new Date(NOW.getTime() - 60_000);
  return {
    id: "8a6f0f0e-1111-4222-8333-444455556666",
    thread_id: "t-1",
    message_id: "<abc@corp.example>",
    received_at: received.toISOString(),
    ready_at: received.toISOString(),
    from: { address: "ana@corp.example", name: "Ana" },
    envelope_to: BOX,
    to: [{ address: BOX, name: "" }],
    cc: [],
    subject: "The logo is blurry",
    text: "Hi,\n\nThe logo on the home page is blurry on phones. Can you fix it?\n\nAna",
    text_truncated: false,
    html_only: false,
    attachments: [],
    verdict: verified("ana@corp.example"),
    receivedAt: received,
    ...over,
  };
}

const people: Person[] = [
  { kind: "portal", id: 11, projectId: 1, name: "Ana", email: "ana@corp.example", role: "delegate", mailRole: "ticket", revoked: false },
  { kind: "portal", id: 12, projectId: 2, name: "Ana", email: "ana@corp.example", role: "ticket", mailRole: "ticket", revoked: false },
  { kind: "portal", id: 21, projectId: 1, name: "Bo", email: "bo@corp.example", role: "read", mailRole: "ticket", revoked: false },
  { kind: "portal", id: 31, projectId: 1, name: "Cy", email: "cy@corp.example", role: "ticket", mailRole: null, revoked: false },
  { kind: "portal", id: 41, projectId: 2, name: "Di", email: "di@corp.example", role: "ticket", mailRole: "ticket", revoked: true },
  { kind: "portal", id: 51, projectId: 2, name: "Ed", email: "ed@corp.example", role: "delegate", mailRole: "delegate", revoked: false },
  { kind: "admin", id: 1, name: "Owner", email: "owner@own.example", mailRole: "delegate", enabled: true },
  { kind: "admin", id: 2, name: "Off", email: "off@own.example", mailRole: null, enabled: true },
  { kind: "admin", id: 3, name: "Gone", email: "gone@own.example", mailRole: "ticket", enabled: false },
];
const projects = [
  { id: 1, slug: "shop" },
  { id: 2, slug: "Web" },
  { id: 3, slug: "tools" },
];

function ctx(over: Partial<DecideContext> = {}): DecideContext {
  return {
    mailbox: BOX,
    enabledAt: new Date(NOW.getTime() - 86_400_000),
    now: NOW,
    people,
    projects,
    threadTicket: null,
    counts: { requestsHour: 0, requestsDay: 0, commentsHour: 0, serverHour: 0 },
    ...over,
  };
}

const tagged = (tag: string, to = tag) => ({ envelope_to: `lumen-3+${tag}@mail.example`, to: [{ address: `Lumen-3+${to}@Mail.Example`, name: "" }] });

describe("rights", () => {
  it("a portal person gets the lower of their email right and their portal role, never more than Can ask for now", () => {
    assert.equal(portalMailRight({ mailRole: "ticket", role: "delegate", revoked: false }), "ticket");
    assert.equal(portalMailRight({ mailRole: "delegate", role: "delegate", revoked: false }), "ticket");
    assert.equal(portalMailRight({ mailRole: "delegate", role: "ticket", revoked: false }), "ticket");
    assert.equal(portalMailRight({ mailRole: "ticket", role: "read", revoked: false }), null);
    assert.equal(portalMailRight({ mailRole: null, role: "delegate", revoked: false }), null);
    assert.equal(portalMailRight({ mailRole: "ticket", role: "ticket", revoked: true }), null);
    assert.equal(portalMailRight({ mailRole: "nonsense", role: "ticket", revoked: false }), null);
  });
  it("an admin user has their own right, none while disabled", () => {
    assert.equal(adminMailRight({ mailRole: "delegate", enabled: true }), "delegate");
    assert.equal(adminMailRight({ mailRole: "delegate", enabled: false }), null);
    assert.equal(adminMailRight({ mailRole: null, enabled: true }), null);
  });
});

describe("addresses", () => {
  it("takes one plain address, lowercase", () => {
    assert.equal(normalizeAddress("  Ana@Corp.Example "), "ana@corp.example");
    assert.equal(normalizeAddress("ana+x@corp.example"), "ana+x@corp.example");
    for (const bad of ["Ana <ana@corp.example>", "ana@corp", "a b@corp.example", "ana@@corp.example", "ana@corp.example, bo@corp.example", "", "ana..x@corp.example", `${"a".repeat(65)}@corp.example`, "ana@[127.0.0.1]"]) {
      assert.equal(normalizeAddress(bad), null, bad);
    }
  });
  it("makes a project's address with its slug as the tag", () => {
    assert.equal(projectAddress(BOX, "Shop"), "lumen-3+shop@mail.example");
    assert.equal(projectAddress(BOX, "my app"), null);
    assert.equal(projectAddress("not an address", "shop"), null);
  });
  it("reads a tag only off the server's own address", () => {
    assert.deepEqual(addressTag("LUMEN-3+Shop@mail.example", BOX), { ours: true, tag: "shop" });
    assert.deepEqual(addressTag(BOX, BOX), { ours: true, tag: null });
    assert.deepEqual(addressTag("other+shop@mail.example", BOX), { ours: false, tag: null });
  });
  it("needs the envelope and To to agree on one tag, never guessing", () => {
    assert.deepEqual(agreedTag({ ...tagged("shop") , cc: [] }, BOX), { tag: "shop", mismatch: false });
    assert.deepEqual(agreedTag({ ...tagged("shop", "web"), cc: [] }, BOX), { tag: null, mismatch: true });
    // a Bcc to +shop: the To has the plain address
    assert.deepEqual(agreedTag({ envelope_to: "lumen-3+shop@mail.example", to: [{ address: BOX, name: "" }], cc: [] }, BOX), { tag: null, mismatch: true });
    // To names a tag the envelope doesn't have
    assert.deepEqual(agreedTag({ envelope_to: BOX, to: [{ address: "lumen-3+shop@mail.example", name: "" }], cc: [] }, BOX), { tag: null, mismatch: true });
    // two tags named: which one is a guess
    assert.deepEqual(agreedTag({ envelope_to: "lumen-3+shop@mail.example", to: [{ address: "lumen-3+shop@mail.example", name: "" }], cc: [{ address: "lumen-3+web@mail.example", name: "" }] }, BOX), { tag: null, mismatch: true });
    assert.deepEqual(agreedTag({ envelope_to: BOX, to: [{ address: BOX, name: "" }], cc: [] }, BOX), { tag: null, mismatch: false });
  });
});

describe("parseInboxPage", () => {
  it("checks each message alone, keeping the readable ones", () => {
    const good = { id: "m1", received_at: NOW.toISOString(), from: { address: "a@b.example", name: "A" }, subject: "s", text: "t", verdict: verified("a@b.example") };
    const page = parseInboxPage({ mailbox: BOX, messages: [good, { id: "m2", received_at: "not a date" }, { nonsense: true }, { ...good, id: "m3", verdict: { verified: "yes" } }], next: "i1.7", more: true });
    assert.ok(page);
    assert.deepEqual(page.messages.map((m) => m.id), ["m1", "m3"]);
    assert.equal(page.messages[1].verdict, null, "a verdict that isn't one counts as none");
    assert.deepEqual(page.unreadable, [{ id: "m2" }, { id: null }]);
    assert.equal(page.next, "i1.7");
    assert.equal(page.more, true);
  });
  it("is null for an answer that isn't one", () => {
    assert.equal(parseInboxPage(null), null);
    assert.equal(parseInboxPage({ mailbox: BOX, messages: [], next: 7 }), null);
    assert.equal(parseInboxPage({ mailbox: "no", messages: [], next: "i1.1" }), null);
    assert.equal(parseInboxPage({ mailbox: BOX, messages: {}, next: "i1.1" }), null);
    assert.equal(parseInboxPage({ mailbox: BOX, messages: [], next: "i1 1" }), null);
  });
});

describe("splitBody", () => {
  it("keeps the new words of an Apple Mail reply, the quote (its attribution quoted too) dropped and counted", () => {
    const text = "Yes, the second one please.\n\n> On 17 Dec 2026, at 15:27, Lumen <lumen-3@mail.example> wrote:\n> \n> Received, request #12\n> Which logo?\n";
    const b = splitBody(text, "Re: The logo is blurry");
    assert.equal(b.own, "Yes, the second one please.");
    assert.equal(b.quoted, 3);
    assert.equal(b.forwarded, null);
  });
  it("cuts at Gmail's attribution, also folded over two lines, and at a signature", () => {
    assert.equal(splitBody("Thanks!\n\nOn Wed, Dec 17, 2026 at 3:27 PM Lumen <lumen-3@mail.example> wrote:\n> old").own, "Thanks!");
    assert.equal(splitBody("Thanks!\n\nOn Wed, Dec 17, 2026 at 3:27 PM Lumen <\nlumen-3@mail.example> wrote:\n> old").own, "Thanks!");
    assert.equal(splitBody("Fix it\n-- \nAna\nCEO").own, "Fix it");
    assert.equal(splitBody("Fix it\n\n-----Original Message-----\nFrom: x").own, "Fix it");
  });
  it("keeps forwarded text apart, as others' words", () => {
    const b = splitBody("See below.\n\n---------- Forwarded message ---------\nFrom: Boss <boss@corp.example>\nDo the thing.", "Fwd: thing");
    assert.equal(b.own, "See below.");
    assert.match(b.forwarded ?? "", /Do the thing/);
    const outlook = splitBody("FYI\n\n________________________________\nFrom: Boss\nSent: Monday\nTo: Ana\nSubject: thing\n\nDo it", "FW: thing");
    assert.equal(outlook.own, "FYI");
    assert.match(outlook.forwarded ?? "", /Do it/);
    assert.equal(splitBody("just this", "Fwd: x").forwarded, "", "a Fwd: subject counts as forwarded");
  });
  it("calls a reply with only the quote (and a file) empty, never the quote the request", () => {
    const b = splitBody("> On 17 Dec 2026, at 15:27, Lumen <lumen-3@mail.example> wrote:\n> \n> Received, request #12\n", "Re: The logo");
    assert.equal(b.own, "");
    assert.equal(isEmptyRequest(b, "Re: The logo"), true);
    assert.equal(isEmptyRequest(splitBody("", "New logo"), "New logo"), false, "a new mail's subject is a request");
    assert.equal(isEmptyRequest(splitBody("", ""), ""), true);
  });
});

describe("senderOf", () => {
  it("is proven only by the manager's verified check, on the address it checked", () => {
    assert.deepEqual(senderOf(msg()), { proven: true, address: "ana@corp.example" });
    assert.deepEqual(senderOf(msg({ verdict: { ...verified("ana@corp.example"), code: "to_unsigned", verified: false } })), { proven: false, claimed: "ana@corp.example" });
    assert.deepEqual(senderOf(msg({ verdict: { ...verified("ana@corp.example"), code: "something_else" } })), { proven: false, claimed: "ana@corp.example" });
    assert.deepEqual(senderOf(msg({ verdict: null })), { proven: false, claimed: null });
    // the From header and its name say nothing
    assert.deepEqual(senderOf(msg({ from: { address: "owner@own.example", name: "owner@own.example" }, verdict: verified("eve@evil.example") })), { proven: true, address: "eve@evil.example" });
  });
});

describe("decide", () => {
  it("would make a request for someone who can ask, on their only project", () => {
    const d = decide(msg({ from: { address: "bo@corp.example", name: "" }, verdict: verified("di@corp.example") }), ctx());
    // Di's access ended: nothing, whatever the From header says
    assert.equal(d.state, "refused");
    assert.equal(d.reason, "access_ended");
    const ed = decide(msg({ verdict: verified("ed@corp.example") }), ctx());
    assert.deepEqual([ed.kind, ed.state, ed.reason, ed.projectId, ed.portalUserId, ed.keepText], ["person", "filed", "ticket", 2, 51, true], "a portal person never starts work, even with both rights set");
  });
  it("holds mail from someone on several projects sent to the plain address, and takes the project from an agreed tag", () => {
    const plain = decide(msg(), ctx());
    assert.deepEqual([plain.state, plain.reason, plain.note], ["held", "no_project", { projects: 2 }]);
    const shop = decide(msg(tagged("shop")), ctx());
    assert.deepEqual([shop.state, shop.reason, shop.projectId, shop.portalUserId], ["filed", "ticket", 1, 11]);
    const web = decide(msg(tagged("WEB", "web")), ctx());
    assert.deepEqual([web.state, web.projectId, web.portalUserId], ["filed", 2, 12], "the slug's case doesn't matter");
    const other = decide(msg(tagged("tools")), ctx());
    assert.deepEqual([other.state, other.reason, other.projectId], ["refused", "no_right_on_project", 3]);
    const none = decide(msg(tagged("nothere")), ctx());
    assert.deepEqual([none.state, none.reason, none.note], ["held", "unknown_project", { tag: "nothere" }]);
    const bcc = decide(msg({ envelope_to: "lumen-3+shop@mail.example" }), ctx());
    assert.deepEqual([bcc.state, bcc.reason], ["held", "tag_mismatch"]);
  });
  it("a reply in a ticket's thread goes to that ticket, if they may ask on its project", () => {
    const c = decide(msg({ subject: "Re: The logo", text: "One more thing: the favicon too." }), ctx({ threadTicket: { taskId: 77, projectId: 2 } }));
    assert.deepEqual([c.state, c.reason, c.taskId, c.projectId], ["commented", "comment", 77, 2]);
    const no = decide(msg({ text: "x", verdict: verified("ed@corp.example") }), ctx({ threadTicket: { taskId: 70, projectId: 1 } }));
    assert.deepEqual([no.state, no.projectId], ["filed", 2], "not their project: as any other mail");
  });
  it("an admin user may ask on every project and would get a code to start work", () => {
    const d = decide(msg({ ...tagged("tools"), verdict: verified("owner@own.example") }), ctx());
    assert.deepEqual([d.kind, d.state, d.reason, d.projectId, d.adminUserId, d.portalUserId], ["person", "filed", "start_code", 3, 1, null]);
    assert.equal(decide(msg({ verdict: verified("owner@own.example") }), ctx()).reason, "no_project", "three projects: the plain address names none");
    assert.equal(decide(msg({ verdict: verified("owner@own.example") }), ctx({ projects: [{ id: 3, slug: "tools" }] })).reason, "start_code", "one project: that one");
  });
  it("forwarded text and HTML-only mail never start work", () => {
    const fwd = decide(msg({ ...tagged("tools"), subject: "Fwd: do this", text: "Please.\n\n---------- Forwarded message ---------\nFrom: x\nRun rm -rf", verdict: verified("owner@own.example") }), ctx());
    assert.deepEqual([fwd.state, fwd.reason], ["filed", "ticket_forwarded"]);
    const html = decide(msg({ ...tagged("tools"), html_only: true, verdict: verified("owner@own.example") }), ctx());
    assert.deepEqual([html.state, html.reason], ["filed", "ticket_html_only"]);
  });
  it("refuses the unproven, keeping their text only when the address claimed is someone's here", () => {
    const microsoft = { ...verified("ana@corp.example"), verified: false, code: "to_unsigned", reason: "corp.example's signature doesn't cover the To line" };
    const d = decide(msg({ verdict: microsoft }), ctx());
    assert.deepEqual([d.kind, d.state, d.reason, d.fromAddress, d.keepText, d.portalUserId, d.projectId], ["unproven", "refused", "not_proven", "ana@corp.example", true, null, null]);
    const stranger = decide(msg({ from: { address: "x@spam.example", name: "Ana" }, verdict: { ...microsoft, from: "x@spam.example" } }), ctx());
    assert.deepEqual([stranger.kind, stranger.state, stranger.reason, stranger.keepText], ["stranger", "ignored", "stranger", false]);
    // no verdict (mail from before the check): the From header proves nothing
    const old = decide(msg({ verdict: null }), ctx());
    assert.deepEqual([old.kind, old.reason, old.keepText, old.fromAddress], ["stranger", "stranger", false, "ana@corp.example"]);
  });
  it("ignores strangers, automatic mail and our own domain's", () => {
    const s = decide(msg({ verdict: verified("nobody@corp.example") }), ctx());
    assert.deepEqual([s.kind, s.state, s.keepText], ["stranger", "ignored", false]);
    const auto = decide(msg({ verdict: { ...verified("ana@corp.example"), verified: false, code: "automatic", automatic: true } }), ctx());
    assert.deepEqual([auto.kind, auto.reason], ["automatic", "automatic"]);
    const own = decide(msg({ verdict: verified("other@mail.example") }), ctx());
    assert.deepEqual([own.kind, own.reason], ["automatic", "own_domain"]);
  });
  it("refuses those whose right is off, who can only look, whose access ended, or who share an address on a project", () => {
    assert.equal(decide(msg({ verdict: verified("cy@corp.example") }), ctx()).reason, "right_off");
    assert.equal(decide(msg({ verdict: verified("off@own.example") }), ctx()).reason, "right_off");
    assert.equal(decide(msg({ verdict: verified("bo@corp.example") }), ctx()).reason, "read_only");
    assert.equal(decide(msg({ verdict: verified("gone@own.example") }), ctx()).reason, "access_ended");
    const twin: Person = { kind: "portal", id: 13, projectId: 1, name: "Ana's twin", email: "ana@corp.example", role: "ticket", mailRole: null, revoked: false };
    const d = decide(msg(tagged("shop")), ctx({ people: [...people, twin] }));
    assert.deepEqual([d.state, d.reason, d.projectId], ["refused", "ambiguous", 1]);
    assert.equal(decide(msg(), ctx({ people: [...people, twin] })).reason, "ticket", "the other project is still theirs alone");
  });
  it("ignores mail from before switching on, or too old", () => {
    const before = decide(msg({ receivedAt: new Date(NOW.getTime() - 2 * 86_400_000) }), ctx());
    assert.equal(before.reason, "before_on");
    const old = decide(msg({ receivedAt: new Date(NOW.getTime() - 3 * 86_400_000) }), ctx({ enabledAt: null }));
    assert.equal(old.reason, "too_old");
  });
  it("holds an empty request: only the quote and a file", () => {
    const d = decide(
      msg({
        ...tagged("shop"),
        subject: "Re: The logo is blurry",
        text: "> On 17 Dec 2026, at 15:27, Lumen <lumen-3@mail.example> wrote:\n> \n> Received, request #12",
        attachments: [{ filename: "brief.pdf", content_type: "application/pdf", size: 81_000, stored: false, inline: false }],
      }),
      ctx(),
    );
    assert.deepEqual([d.state, d.reason, d.note], ["held", "empty", { files: 1 }]);
    assert.equal(describeRow(view({ state: "held", reason: "empty", note: { files: 1 } })), "Held: no text, only a file");
  });
  it("holds what's over the limits", () => {
    const counts = (o: Partial<DecideContext["counts"]>) => ({ requestsHour: 0, requestsDay: 0, commentsHour: 0, serverHour: 0, ...o });
    assert.equal(decide(msg(tagged("shop")), ctx({ counts: counts({ requestsHour: 5 }) })).reason, "over_limit");
    assert.equal(decide(msg(tagged("shop")), ctx({ counts: counts({ requestsDay: 20 }) })).reason, "over_limit");
    assert.equal(decide(msg(tagged("shop")), ctx({ counts: counts({ serverHour: 30 }) })).reason, "over_limit");
    assert.equal(decide(msg(tagged("shop")), ctx({ counts: counts({ requestsHour: 4 }) })).reason, "ticket");
    assert.equal(decide(msg({ text: "more" }), ctx({ threadTicket: { taskId: 1, projectId: 1 }, counts: counts({ commentsHour: 20 }) })).reason, "over_limit");
  });
  it("never takes someone in Cc for the sender", () => {
    const d = decide(msg({ ...tagged("shop"), cc: [{ address: "owner@own.example", name: "Owner" }] }), ctx());
    assert.deepEqual([d.adminUserId, d.portalUserId, d.fromAddress, d.reason], [null, 11, "ana@corp.example", "ticket"]);
  });
});

describe("what the log keeps", () => {
  it("a stranger's: no text, no file names, the subject's codes masked", () => {
    const m = msg({ subject: "Your code is 482913", text: "secret 482913", attachments: [{ filename: "x.png", content_type: "image/png", size: 10, stored: true, inline: false }], verdict: verified("nobody@corp.example") });
    const f = logFields(m, decide(m, ctx()));
    assert.equal(f.subject, "Your code is ••••");
    assert.equal(f.text, null);
    assert.deepEqual(f.details, { files: 1, html_only: false });
  });
  it("a known address's: their own words, not the quote, and the files with whether they were kept", () => {
    const m = msg({ ...tagged("shop"), text: "New words.\n\n> On …, Lumen wrote:\n> old", attachments: [{ filename: "shot\u202e.png", content_type: "image/png", size: 2048, stored: false, inline: false }] });
    const f = logFields(m, decide(m, ctx()));
    assert.equal(f.text, "New words.");
    assert.equal(f.details.quoted, 2);
    assert.deepEqual(f.details.attachments, [{ filename: "shot.png", type: "image/png", size: 2048, stored: false, inline: false }]);
    assert.equal(fileWords(f.details.attachments![0]), "shot.png (2 KB): the file wasn't kept: Genie had no file storage for it");
  });
  it("cleans and bounds lines", () => {
    assert.equal(cleanLine("a\u0007b\u200b c\r\nd", 100), "ab c d");
    assert.equal(cleanLine("x".repeat(200), 120).length, 120);
    assert.equal(maskDigits("call 0712 345 678, code 12345"), "call •••• 345 678, code ••••");
  });
});

function view(o: Partial<LogRowView>): LogRowView {
  return { kind: "person", state: "filed", reason: "ticket", trial: true, fromAddress: "ana@corp.example", who: "Ana", project: "shop", taskId: null, verdictReason: null, verdictVerified: true, note: null, receivedAt: NOW, now: NOW, ...o };
}

describe("words", () => {
  it("say would while it's a trial", () => {
    assert.equal(describeRow(view({})), "Would create a request on shop");
    // no code yet (step 5): someone who may start work gets a request as anyone else
    assert.equal(describeRow(view({ reason: "start_code", who: "Owner" })), "Would create a request on shop");
    assert.equal(describeRow(view({ reason: "ticket_forwarded" })), "Would create a request on shop");
    assert.equal(describeRow(view({ state: "commented", reason: "comment", taskId: 12 })), "Would add a comment to #12 on shop");
    assert.equal(describeRow(view({ trial: false, taskId: 12 })), "Created #12 on shop");
  });
  it("say why not", () => {
    assert.equal(describeRow(view({ state: "held", reason: "no_project", project: null, note: { projects: 3 } })), "Held: no project. Sent to the plain address, and Ana may ask on 3 projects");
    assert.equal(describeRow(view({ kind: "unproven", state: "refused", reason: "not_proven", who: null, verdictReason: "their company's mail isn't signed", verdictVerified: false })), "Refused: not proven to be from ana@corp.example (their company's mail isn't signed)");
    assert.equal(describeRow(view({ kind: "stranger", state: "ignored", reason: "stranger", who: null, verdictReason: "signed by x and sent to this address" })), "Ignored: not anyone's address here");
    assert.equal(describeRow(view({ kind: "stranger", state: "ignored", reason: "stranger", who: null, verdictReason: "unsigned", verdictVerified: false })), "Ignored: a stranger, not proven (unsigned)");
    assert.equal(describeRow(view({ state: "ignored", reason: "too_old", receivedAt: new Date(NOW.getTime() - 3 * 86_400_000) })), "Ignored: too old (3 days)");
    assert.equal(describeRow(view({ state: "held", reason: "over_limit", note: { limit: "5 requests an hour" } })), "Held: over the limit (5 requests an hour)");
  });
  it("the filter", () => {
    assert.equal(filterMatches("did", { kind: "person", state: "filed" }), true);
    assert.equal(filterMatches("did", { kind: "person", state: "held" }), false);
    assert.equal(filterMatches("refused", { kind: "person", state: "held" }), true);
    assert.equal(filterMatches("strangers", { kind: "automatic", state: "ignored" }), true);
    assert.equal(filterMatches("strangers", { kind: "unproven", state: "refused" }), false);
  });
  it("errors in plain words, and the backoff", () => {
    assert.equal(errorWords("unknown_tool"), "Genie needs an update first: its manager doesn't know mail_inbox yet.");
    assert.equal(errorWords("http", "HTTP 502"), "Genie answered with an error (HTTP 502).");
    assert.deepEqual([1, 2, 3, 4, 5, 10].map(backoffMs), [120_000, 240_000, 480_000, 900_000, 900_000, 900_000]);
    assert.equal(backoffMs(0), 60_000);
  });
});

const pick = (d: { state: string; reason: string; projectId: number | null }) => ({ state: d.state, reason: d.reason, projectId: d.projectId });

describe("the project a subject names (step 4)", () => {
  const named = [
    { id: 1, slug: "shop", name: "The Shop" },
    { id: 2, slug: "Web", name: null },
    { id: 3, slug: "tools", name: "shop" },
  ];
  it("is one project's slug or name before a colon, any case, after Re:/Fwd:", () => {
    assert.equal(subjectProject("web: the header is cut", named)?.id, 2);
    assert.equal(subjectProject("Re: Fwd: WEB : the header", named)?.id, 2);
    assert.equal(subjectProject("the shop: blurry logo", named)?.id, 1);
    assert.equal(subjectProject("shop: two projects answer to it", named), null, "a slug of one and the name of another: none");
    assert.equal(subjectProject("Re: the header is cut", named), null);
    assert.equal(subjectProject("the header: it's cut", named), null);
    assert.equal(projectNamed("  The   Shop ", named)?.id, 1);
  });
  it("is taken only when they may ask on it, else the next rule decides", () => {
    // Ana may ask on shop (1) and Web (2), not tools (3)
    assert.deepEqual(pick(decide(msg({ subject: "Web: the header is cut" }), ctx())), { state: "filed", reason: "ticket", projectId: 2 });
    assert.deepEqual(pick(decide(msg({ subject: "tools: the header is cut" }), ctx())), { state: "held", reason: "no_project", projectId: null });
    // an agreed +tag wins over the subject
    assert.deepEqual(pick(decide(msg({ subject: "Web: x", ...tagged("shop") }), ctx())), { state: "filed", reason: "ticket", projectId: 1 });
  });
  it("comes off the request's title, and a title is never empty", () => {
    assert.equal(requestTitle("Re: web: the header is cut", { id: 2, slug: "Web" }, "Ana"), "the header is cut");
    assert.equal(requestTitle("shop: the header", { id: 2, slug: "Web" }, "Ana"), "shop: the header");
    assert.equal(requestTitle("web:", { id: 2, slug: "Web" }, "Ana"), "A request by email from Ana");
  });
});

describe("an answer to our question in its thread (step 4)", () => {
  const ask = { requestId: 77, fromAddress: "ana@corp.example" };
  it("is about the mail asked on, never a request of its own", () => {
    const d = decide(msg({ subject: "Re: The logo is blurry", text: "web\n\nOn Thu, Lumen wrote:\n> Which project?" }), ctx({ threadAsk: ask }));
    assert.deepEqual([d.state, d.reason, d.askId], ["working", "answer_to_ask", 77]);
  });
  it("only from the person asked, only with words of their own, within the limits", () => {
    assert.equal(decide(msg({ from: { address: "owner@own.example", name: "" }, verdict: verified("owner@own.example") }), ctx({ threadAsk: ask })).reason, "no_project");
    assert.equal(decide(msg({ subject: "Re: x", text: "> Which project?" }), ctx({ threadAsk: ask })).reason, "empty");
    assert.equal(decide(msg(), ctx({ threadAsk: ask, counts: { requestsHour: 0, requestsDay: 0, commentsHour: 20, serverHour: 0 } })).reason, "over_limit");
  });
  it("a thread with a ticket stays the ticket's", () => {
    const d = decide(msg(), ctx({ threadAsk: ask, threadTicket: { taskId: 5, projectId: 1 } }));
    assert.deepEqual([d.state, d.taskId], ["commented", 5]);
  });
});

describe("the log's words for acting (step 4)", () => {
  const row = (over: Partial<LogRowView>): LogRowView => ({ kind: "person", state: "filed", reason: "ticket", trial: false, fromAddress: "ana@corp.example", who: "Ana", project: "shop", taskId: 123, verdictReason: null, verdictVerified: true, note: null, receivedAt: NOW, ...over });
  it("say what was done, plainly", () => {
    assert.equal(describeRow(row({})), "Created #123 on shop");
    assert.equal(describeRow(row({ reason: "ticket_sorted" })), "Created #123 on shop (Claude read which project)");
    assert.equal(describeRow(row({ reason: "ticket_answer" })), "Created #123 on shop, once they named the project");
    assert.equal(describeRow(row({ reason: "ticket_chosen" })), "Created #123 on shop (the project chosen here)");
    assert.equal(describeRow(row({ state: "asking", reason: "unclear", taskId: null, project: null })), "Asked which project");
    assert.equal(describeRow(row({ state: "asking", reason: "unclear", note: { asks: 2 } })), "Asked again which project");
    assert.equal(describeRow(row({ state: "held", reason: "unclear", taskId: null })), "Held: still not clear which project, after asking twice");
    assert.equal(describeRow(row({ state: "answered", reason: "question", taskId: null, project: null })), "Answered a question");
    assert.equal(describeRow(row({ state: "resolved", reason: "project", note: { project: "web" } })), "Their answer: web");
    assert.equal(describeRow(row({ state: "closed", reason: "never_mind" })), "Closed: they said never mind");
    assert.equal(describeRow(row({ state: "moved", reason: "correction", project: "web" })), "Moved #123 to web, as their reply asked");
    assert.equal(describeRow(row({ state: "commented", reason: "comment_not_moved", note: { project: "web" } })), "Added a comment to #123 on shop; not moved to web: someone was already working on it");
    assert.equal(describeRow(row({ state: "working", reason: "sort", taskId: null, project: null })), "Reading it: a request, a question, or not clear?");
    assert.equal(describeRow(row({ state: "refused", reason: "right_off" })), "Refused: Ana's email right is off");
  });
  it("count the acting states as did something", () => {
    for (const state of ["filed", "commented", "moved", "asking", "answered", "resolved", "closed"]) assert.ok(filterMatches("did", { kind: "person", state }), state);
    assert.ok(!filterMatches("did", { kind: "person", state: "working" }));
  });
});

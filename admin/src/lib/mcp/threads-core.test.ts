import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { threadTitleRefusal } from "../chief/chat-core";
import {
  asksSomething,
  AWAITING_RULE,
  awaitingOwner,
  CALL_WINDOW_MS,
  callKeys,
  closedProjects,
  cutAtSentence,
  cutAtWord,
  DEFAULT_CLOSED_PROJECTS,
  fingerprint,
  messageText,
  parseThreadArg,
  projectKey,
  resolveProject,
  shortTitle,
  taskTitle,
  type AwaitingFacts,
} from "./threads-core";

// The thread tools' pure parts: references, the awaiting rule, titles, projects, a message for a screen, call keys.

describe("which thread a reference names", () => {
  it("T-12, t12, T 12, #12, 12, the number 12, 'fil 12'; main, General and 'chat principal'", () => {
    for (const v of ["T-12", "t12", "T 12", "t-12", "#12", "12", " 12 ", "fil 12", "Thread T-12", "le fil 12"]) assert.deepEqual(parseThreadArg(v), { kind: "thread", id: 12 }, v);
    assert.deepEqual(parseThreadArg(12), { kind: "thread", id: 12 });
    for (const v of ["main", "Main", "main chat", "chat principal", "Le chat principal", "principal", "General", "général", "le fil Général", "fil general", "the General thread", "thread general"]) assert.deepEqual(parseThreadArg(v), { kind: "main" }, v);
  });
  it("anything else is no thread", () => {
    for (const v of ["", "T-", "T-0", "0", "-3", "12a", "T-12; drop", "M-12", "D-12", 0, -1, 1.5, null, undefined, {}, "1234567890"]) assert.equal(parseThreadArg(v), null, String(v));
  });
});

describe("whether a thread waits for the owner (AWAITING_RULE)", () => {
  const t0 = new Date("2026-12-19T10:00:00Z");
  const at = (min: number) => new Date(t0.getTime() + min * 60_000);
  const base: AwaitingFacts = { closed: false, waitingDecisions: 0, state: "working", stateAt: t0, ownerLast: null, chiefLast: null };

  it("a decision waiting: yes, whatever was said (decisions are answered on the page)", () => {
    assert.equal(awaitingOwner({ ...base, waitingDecisions: 1, ownerLast: { id: 9, at: at(5) } }), true);
  });
  it("marked needs you: yes until the owner writes in it after", () => {
    const f = { ...base, state: "needs_you" as const, stateAt: at(1) };
    assert.equal(awaitingOwner(f), true);
    assert.equal(awaitingOwner({ ...f, ownerLast: { id: 3, at: at(0) } }), true, "written before it was marked");
    assert.equal(awaitingOwner({ ...f, ownerLast: { id: 9, at: at(2) } }), false, "answered since");
  });
  it("the chief's latest message newer than the owner's and asking something: yes; answered: no", () => {
    const asked = { ...base, chiefLast: { id: 7, body: "Je déploie la version 2 ce soir ?" } };
    assert.equal(awaitingOwner(asked), true);
    assert.equal(awaitingOwner({ ...asked, ownerLast: { id: 5, at: at(-1) } }), true);
    assert.equal(awaitingOwner({ ...asked, ownerLast: { id: 8, at: at(3) } }), false);
    assert.equal(awaitingOwner({ ...base, chiefLast: { id: 7, body: "C'est déployé." } }), false, "no question");
    assert.equal(awaitingOwner({ ...base, chiefLast: { id: 7, body: "Voir https://x.example/a?b=1 pour le détail." } }), false, "a URL's query is no question");
  });
  it("closed: never; the main chat: the chief's question only", () => {
    assert.equal(awaitingOwner({ ...base, closed: true, waitingDecisions: 2, state: "needs_you" }), false);
    const main = { ...base, state: null, stateAt: null };
    assert.equal(awaitingOwner(main), false);
    assert.equal(awaitingOwner({ ...main, chiefLast: { id: 4, body: "On garde **l'ancienne API** ?\n\nDis-moi." } }), true);
    assert.match(AWAITING_RULE, /decisions? waits/);
    assert.match(AWAITING_RULE, /question mark/);
  });
  it("a question: a '?' ending a phrase", () => {
    for (const s of ["On y va ?", "On y va?", "Lequel (A ou B?) te va", "« vraiment ? »", "ok? oui"]) assert.equal(asksSomething(s), true, s);
    for (const s of ["https://a.b/c?d=1", "x?y", "Fini."]) assert.equal(asksSomething(s), false, s);
  });
});

describe("titles", () => {
  it("short: 40 characters at most, cut at a word with …", () => {
    assert.equal(shortTitle("Passerelle vocale"), "Passerelle vocale");
    const s = shortTitle("Brancher la passerelle vocale sur le serveur de production et vérifier");
    assert.ok(s.length <= 40, s);
    assert.equal(s, "Brancher la passerelle vocale sur le…");
    assert.equal(shortTitle("x".repeat(60)).length, 40);
    assert.equal(shortTitle("Line\nbreak\u202Ehidden"), "Line breakhidden", "a line break a space, a hidden mark gone");
    assert.equal(cutAtWord("un, deux, trois, quatre", 12), "un, deux…");
  });
  it("a task's title satisfies the thread title rule: given, else the description's first sentence, else its start", () => {
    assert.equal(taskTitle("Passerelle vocale", "Peu importe."), "Passerelle vocale");
    assert.equal(taskTitle(null, "Ajoute un bouton d'export CSV. Ensuite, préviens Ioana."), "Ajoute un bouton d'export CSV");
    assert.equal(taskTitle("  ", "Corrige la page de connexion\net déploie"), "Corrige la page de connexion");
    assert.equal(taskTitle("ok", "Regarde les logs du portail."), "Regarde les logs du portail", "a given title too short");
    const long = taskTitle(null, `${"mot ".repeat(60)}fin.`);
    assert.ok(long.length <= 120 && long.endsWith("…"), long);
    assert.equal(taskTitle(null, "A. Puis le reste de la tâche."), "A. Puis le reste de la tâche.", "a first sentence too short: the description");
    for (const t of [taskTitle(null, "abc"), taskTitle("x".repeat(500), "abc"), taskTitle(null, "a\u0000b\u202Ec")]) assert.equal(threadTitleRefusal(t), null, t);
  });
});

describe("the project a dictated name means", () => {
  const projects = [
    { slug: "armata", name: "Armata" },
    { slug: "armata-clone", name: "Armata clone" },
    { slug: "evoplayground", name: "Evo Playground" },
    { slug: "spiridush-web", name: null },
    { slug: "portal", name: "Portail" },
  ];
  it("exact, but for case, accents and separators, on the folder or display name", () => {
    assert.equal(projectKey("Évo Playground"), "evoplayground");
    for (const [asked, slug] of [
      ["Armata", "armata"],
      ["armata clone", "armata-clone"],
      ["evo playground", "evoplayground"],
      ["EVOPLAYGROUND", "evoplayground"],
      ["Spiridush web", "spiridush-web"],
      ["portail", "portal"],
      ["PORTAL", "portal"],
    ]) {
      const m = resolveProject(asked, projects);
      assert.equal(m.kind === "one" && m.project.slug, slug, asked);
    }
  });
  it("a unique start (3 characters at least); several: many; none: every project", () => {
    const evo = resolveProject("evo", projects);
    assert.equal(evo.kind === "one" && evo.project.slug, "evoplayground");
    const arm = resolveProject("arm", projects);
    assert.equal(arm.kind, "many");
    assert.deepEqual(arm.kind === "many" && arm.candidates.map((p) => p.slug), ["armata", "armata-clone"]);
    assert.equal(resolveProject("ev", projects).kind, "none", "too short to be a start");
    const none = resolveProject("mecharena", projects);
    assert.equal(none.kind, "none");
    assert.equal(none.kind === "none" && none.candidates.length, 5);
    assert.equal(resolveProject("", projects).kind, "none");
    assert.equal(resolveProject("armata", [...projects, { slug: "other", name: "armata" }]).kind, "many", "two of that name");
  });
});

describe("a message for a screen", () => {
  it("plain text as the page shows it: marks dropped, an old picture's path hidden, secrets masked, 2,000 characters", () => {
    assert.equal(messageText("**Fait** : voir `src/app.ts`.\n```ts\nconst x = 1;\n```\nFin."), "Fait : voir src/app.ts.\n\nconst x = 1;\n\nFin.");
    assert.equal(messageText("voici [screenshot: /tmp/admin-terminal-pastes/p-1.png] et /tmp/admin-terminal-pastes/p-2.png"), "voici [picture] et [picture]");
    assert.match(messageText("la clé sk-" + "ant-api03-abcdefghijklmnopqrstuvwxyz ok"), /la clé \[masked\] ok/);
    assert.ok(!messageText("x\u202Ey\u0007z").match(/[\u202E\u0007]/));
    const long = messageText("a".repeat(2500));
    assert.ok(long.startsWith("a".repeat(1999)) && /… \(501 more characters on the page\)$/.test(long), long.slice(-40));
    const prose = messageText(`${"Une phrase de plus. ".repeat(110)}Fin`);
    assert.match(prose, /de plus\.… \([\d,]+ more characters on the page\)$/, "cut at a sentence's end");
    assert.ok(prose.length < 2000 + 50);
    assert.equal(cutAtSentence("Un. Deux trois quatre cinq six sept.", 20), "Un. Deux trois… (22 more characters on the page)", "no sentence's end far enough: at a word");
  });
});

describe("a call made again", () => {
  const seed = { family: "fam_x", rpcId: "7", tool: "reply_thread", parts: [6, "oui"] };
  it("the same call in the same or the next 10-minute window finds the first; another id, thread or text doesn't", () => {
    const t = 1_800_000_000_000;
    const a = callKeys(seed, t)!;
    assert.match(a.key, /^mcp-[0-9a-f]{32}-[0-9a-z]+$/);
    assert.ok(/^[\w-]{8,64}$/.test(a.key), "a client key the chat takes");
    assert.deepEqual(callKeys(seed, t), a);
    const later = callKeys(seed, t + CALL_WINDOW_MS)!;
    assert.ok(later.keys.includes(a.key), "the window after still finds it");
    assert.ok(!callKeys(seed, t + 2 * CALL_WINDOW_MS)!.keys.includes(a.key), "two windows on: a new message");
    for (const other of [{ ...seed, rpcId: "8" }, { ...seed, family: "fam_y" }, { ...seed, parts: [7, "oui"] }, { ...seed, parts: [6, "non"] }, { ...seed, tool: "create_task" }]) assert.ok(!callKeys(other, t)!.keys.includes(a.key), JSON.stringify(other));
    assert.equal(callKeys({ ...seed, rpcId: null }, t), null);
  });
  it("the audit keeps a hash and a length, never the words", () => {
    const f = fingerprint("oui, vas-y");
    assert.deepEqual(Object.keys(f), ["sha256", "length"]);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.equal(f.length, 10);
  });
});

describe("the projects closed to voice", () => {
  it("by folder name or display name, case, accents and separators aside; the payroll project and its old name by default", () => {
    assert.deepEqual([...DEFAULT_CLOSED_PROJECTS], ["evoplayground", "omv-prototype"]);
    const c = closedProjects(DEFAULT_CLOSED_PROJECTS);
    for (const slug of ["evoplayground", "EvoPlayground", "evo-playground", "évoplayground", "omv-prototype", "OMV prototype", "omv_prototype"]) assert.equal(c.has(slug), true, slug);
    assert.equal(c.has("portal", "Evo playground"), true, "its display name");
    for (const slug of ["portal", "evoplayground2", "omv", "", null, undefined]) assert.equal(c.has(slug), false, String(slug));
    assert.equal(closedProjects([]).has("evoplayground"), false);
    assert.deepEqual([...closedProjects(["Portal", "portal"]).list], ["Portal", "portal"]);
  });
});

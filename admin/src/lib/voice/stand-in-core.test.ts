import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CALL_TOOLS } from "./call-core";
import { greeting, standInTurn, STAND_IN_SCRIPTS, type HeldWrite } from "./stand-in-core";

// The stand-in agent's rules: a sentence in French or English becomes the call's client tools as a real agent calls
// them, the yes to a held write passes its arguments back unchanged with the confirmation, a no cancels it.

const fr = (s: string, held: HeldWrite | null = null) => standInTurn(s, { held, lang: "fr" });

describe("the stand-in agent", () => {
  it("the factory, the projects, the tasks", () => {
    for (const s of ["Quel est l'état de l'usine ?", "Où en est l'usine", "Qu'est-ce qui m'attend ?", "What's the status?"]) assert.deepEqual(fr(s), { kind: "tool", tool: "get_factory_status", params: {} }, s);
    assert.deepEqual(fr("Liste les projets"), { kind: "tool", tool: "list_projects", params: {} });
    assert.deepEqual(fr("Mes tâches récentes"), { kind: "tool", tool: "list_recent_tasks", params: {} });
    assert.deepEqual(fr("Les tâches qui m'attendent"), { kind: "tool", tool: "list_recent_tasks", params: { waiting_only: true } });
  });

  it("read, show and reply to a thread by its number, or the main chat", () => {
    assert.deepEqual(fr("Lis-moi le fil 12"), { kind: "tool", tool: "read_thread", params: { thread: "T-12" } });
    assert.deepEqual(fr("read thread T-4"), { kind: "tool", tool: "read_thread", params: { thread: "T-4" } });
    assert.deepEqual(fr("Quoi de neuf dans le chat principal ?"), { kind: "tool", tool: "read_thread", params: { thread: "main" } });
    assert.deepEqual(fr("Quoi de neuf dans le fil Général ?"), { kind: "tool", tool: "read_thread", params: { thread: "main" } });
    assert.deepEqual(fr("Montre le fil 7"), { kind: "tool", tool: "show_thread", params: { thread: "T-7" } });
    assert.deepEqual(fr("Réponds dans le fil 1 : oui, vas-y, on livre vendredi."), { kind: "tool", tool: "reply_thread", params: { thread: "T-1", text: "oui, vas-y, on livre vendredi." } });
    assert.deepEqual(fr("Dis dans le chat principal : bonjour à tous"), { kind: "tool", tool: "reply_thread", params: { thread: "main", text: "bonjour à tous" } });
    assert.equal(fr("Réponds dans le fil 1").kind, "say", "no text: it asks");
  });

  it("a task for a project, the description after the colon", () => {
    assert.deepEqual(fr("Crée une tâche pour Portail : ajoute un export CSV."), { kind: "tool", tool: "create_task", params: { project: "Portail", description: "ajoute un export CSV." } });
    assert.deepEqual(standInTurn("Open a task for the project armata: fix the menu", { held: null, lang: "en" }), { kind: "tool", tool: "create_task", params: { project: "armata", description: "fix the menu" } });
    assert.equal(fr("Crée une tâche").kind, "say");
  });

  it("the yes posts the held write with its arguments as they were; the no cancels it; anything else asks again", () => {
    const held: HeldWrite = { tool: "reply_thread", params: { thread: "T-1", text: "Oui." }, confirm: "vcc_1" };
    for (const s of ["oui", "Oui, vas-y", "yes", "OK", "je confirme"]) assert.deepEqual(fr(s, held), { kind: "tool", tool: "reply_thread", params: { thread: "T-1", text: "Oui.", confirm: "vcc_1" } }, s);
    for (const s of ["non", "Annule", "no", "laisse tomber"]) assert.deepEqual(fr(s, held), { kind: "tool", tool: "cancel_write", params: { confirm: "vcc_1" } }, s);
    assert.deepEqual(fr("euh", held), { kind: "say", text: "Je le poste ? Dis oui ou non." });
    assert.equal(fr("oui").kind, "say", "a yes with nothing held is nothing");
  });

  it("only the call's tools; its words in the call's language; the scripts are sentences it understands", () => {
    for (const s of Object.values(STAND_IN_SCRIPTS).flat()) {
      const t = fr(s, { tool: "reply_thread", params: {}, confirm: "vcc_1" });
      assert.equal(t.kind, "tool", s);
      if (t.kind === "tool") assert.ok((CALL_TOOLS as readonly string[]).includes(t.tool), t.tool);
    }
    assert.equal(greeting("en"), "Hello, I'm listening.");
    assert.match((standInTurn("blah", { held: null, lang: "en" }) as { text: string }).text, /^I didn't understand/);
    assert.match((fr("blah") as { text: string }).text, /^Je n'ai pas compris/);
  });
});

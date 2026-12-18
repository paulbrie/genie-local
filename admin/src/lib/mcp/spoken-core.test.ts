import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { factorySpoken, projectsSpoken, recentTasksSpoken, speakableName, SPOKEN_ERRORS, spokenList, spokenRefusal, type ChiefState, type FactoryFacts } from "./spoken-core";
import { factoryOutput, projectsOutput, recentTasksOutput, toolResult } from "./tools-core";

const passes = (s: string, label = s) => {
  const why = spokenRefusal(s);
  assert.equal(why, null, `${label}: ${why} — «${s}»`);
  assert.ok(s.length <= 240);
};

describe("spokenRefusal: what can be read aloud", () => {
  it("the brief's own examples pass", () => {
    for (const s of [
      "T42 est lancée sur le projet Portail, je te préviens quand c'est fini.",
      "T42 est terminée : la page de connexion est corrigée, les tests passent.",
      "T42 est bloquée : elle demande si on garde l'ancienne API ou si on migre.",
    ]) passes(s);
  });

  it("refused, with the reason", () => {
    const cases: [string, RegExp][] = [
      ["", /empty/],
      ["a".repeat(241), /241 characters/],
      ["Un. Deux. Trois.", /3 sentences/],
      ["Une ligne\net une autre.", /line break/],
      ["Voir **ceci**.", /markdown/],
      ["- un point", /markdown/],
      ["1. un point", /markdown/],
      ["Le code `x` est prêt.", /markdown/],
      ["# Titre", /markdown/],
      ["Voir [le lien](x).", /markdown/],
      ["Le fichier src/lib/mcp est changé.", /slash/],
      ["C'est sur https://example.com maintenant.", /address/],
      ["Va sur example.com.", /address/],
      ["Le commit 4a16ed1 est poussé.", /long id/],
      ["La tâche 12345678 est finie.", /long id/],
      ["Appelle list_projects.", /identifier/],
      ["Clé sk-ant-api03-abcdefghijklmnopqrstuvwxyz.", /looks like|long id|identifier/],
      ["Texte‮ caché.", /hidden/],
    ];
    for (const [s, rx] of cases) {
      const why = spokenRefusal(s);
      assert.ok(why && rx.test(why), `«${s}» → ${why}`);
    }
  });

  it("French punctuation, apostrophes, small numbers and short refs are fine", () => {
    passes("Le chef d'équipe tourne : 3 fils en cours, dont 1 qui t'attend.");
    passes("T-42 et D-12 attendent.");
  });
});

describe("the templates pass for a spread of inputs", () => {
  const names = (k: number, f: (i: number) => string | null = (i) => `Projet ${i}`) => Array.from({ length: k }, (_, i) => f(i));
  const awkward = [
    "omv-prototype",
    "evoplayground",
    "spiridush-web",
    "a-very-long-project-name-that-goes-on-and-on-forever-and-ever",
    "project_20261218_build",
    "c0ffee1234abcd",
    "**bold** name",
    "src/lib/thing",
    "https://example.com/app",
    "next.js-starter",
    "Ünïcödé café",
    "",
    null,
    "x".repeat(300),
    "line\nbreak",
  ];

  it("list_projects: 0, 1, a few, many, long and awkward names", () => {
    passes(projectsSpoken([]), "0");
    passes(projectsSpoken(["Portail"]), "1");
    assert.equal(projectsSpoken(["Portail"]), "Il y a un seul projet : Portail.");
    passes(projectsSpoken(["Portail", "Armata", "M1"]), "3");
    assert.equal(projectsSpoken(["Portail", "Armata", "M1"]), "Il y a 3 projets : Portail, Armata et M1.");
    for (const k of [2, 5, 6, 7, 12, 40, 200]) passes(projectsSpoken(names(k)), `${k}`);
    assert.match(projectsSpoken(names(12)), /^Il y a 12 projets, dont .+, et \d+ autres\.$/);
    for (const k of [1, 2, 3, 8, 30]) passes(projectsSpoken(names(k, (i) => awkward[i % awkward.length])), `awkward ${k}`);
    passes(projectsSpoken([null]), "null name");
    for (const a of awkward) passes(projectsSpoken([a, a]), `twice ${a}`);
  });

  it("speakable names: separators and dots as spaces, no ids, 30 characters at most", () => {
    assert.equal(speakableName("omv-prototype"), "omv prototype");
    assert.equal(speakableName("next.js-starter"), "next js starter");
    assert.equal(speakableName("project_20261218_build"), "project build");
    assert.equal(speakableName("c0ffee1234abcd"), null);
    assert.equal(speakableName("**"), null);
    assert.ok(speakableName("a-very-long-project-name-that-goes-on-and-on")!.length <= 30);
    assert.equal(spokenList(["A", "B", "C"]), "A, B et C");
  });

  it("get_factory_status: every chief state, zero to many of everything", () => {
    const states: ChiefState[] = ["running", "prompt", "no_claude", "none", "unknown"];
    const counts = [0, 1, 2, 17, 4096];
    for (const chief of states)
      for (const a of counts)
        for (const b of counts) {
          const f: FactoryFacts = { chief, threadsWorking: a, threadsNeedYou: b % 3, decisionsWaiting: b, staffActive: a === 2 ? null : a, ticketsInProgress: b };
          passes(factorySpoken(f), JSON.stringify(f));
        }
    assert.equal(
      factorySpoken({ chief: "running", threadsWorking: 2, threadsNeedYou: 1, decisionsWaiting: 1, staffActive: 3, ticketsInProgress: 4 }),
      "Le chef d'équipe tourne, avec 3 fils en cours dont 1 qui t'attend. 1 décision t'attend, 4 tickets sont en cours et 3 membres de l'équipe sont actifs.",
    );
    assert.equal(factorySpoken({ chief: "none", threadsWorking: 0, threadsNeedYou: 0, decisionsWaiting: 0, staffActive: null, ticketsInProgress: 0 }), "Le chef d'équipe ne tourne pas en ce moment. Rien d'autre ne t'attend.");
  });

  it("list_recent_tasks and the errors", () => {
    for (const k of [0, 1, 2, 5, 99]) for (const w of [true, false]) passes(recentTasksSpoken(k, w), `${k} ${w}`);
    assert.equal(recentTasksSpoken(0, false), "Aucune tâche n'a encore été lancée à la voix.");
    for (const s of Object.values(SPOKEN_ERRORS)) passes(s);
  });
});

describe("the tools' answers: {spoken, details?}, also as a JSON text block", () => {
  it("list_projects", () => {
    const out = projectsOutput([
      { slug: "portal", name: "Portail" },
      { slug: "omv-prototype", name: null },
    ]);
    assert.equal(out.spoken, "Il y a 2 projets : Portail et omv prototype.");
    assert.deepEqual(out.details, { count: 2, projects: [{ slug: "portal", name: "Portail", spoken: "Portail" }, { slug: "omv-prototype", name: "omv-prototype", spoken: "omv prototype" }] });
    const r = toolResult(out);
    assert.deepEqual(JSON.parse(r.content[0].text), out);
    assert.equal(r.structuredContent, out);
    assert.ok(!("isError" in r));
  });

  it("get_factory_status and list_recent_tasks", () => {
    const f = factoryOutput({ chief: "prompt", threadsWorking: 1, threadsNeedYou: 0, decisionsWaiting: 0, staffActive: 0, ticketsInProgress: 0 }, "https://box.example.com/admin/chief");
    passes(f.spoken);
    assert.equal((f.details as { link: string }).link, "https://box.example.com/admin/chief");
    const t = recentTasksOutput([], true);
    assert.deepEqual(t, { spoken: "Aucune tâche lancée à la voix n'attend ta réponse.", details: { waitingOnly: true, tasks: [] } });
    assert.equal(toolResult(t, true).isError, true);
  });
});

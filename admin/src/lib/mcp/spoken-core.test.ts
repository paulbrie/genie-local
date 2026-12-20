import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  closedReplySpoken,
  closedThreadSpoken,
  confirmSpoken,
  ECHO_WORDS,
  factorySpoken,
  lastWordsSpoken,
  projectChoiceSpoken,
  projectsSpoken,
  recentTasksSpoken,
  replySpoken,
  showSpoken,
  speakable,
  speakableName,
  SPOKEN_ERRORS,
  spokenAge,
  spokenList,
  spokenRefusal,
  speakTitle,
  tasksSpoken,
  taskSpoken,
  threadSpoken,
  waitingList,
  type ChiefState,
  type FactoryFacts,
  type Speaker,
  VOICE_SPOKEN,
} from "./spoken-core";
import { closedProjects } from "./threads-core";
import { closedThreadOutput, confirmOutput, createTaskOutput, factoryOutput, projectChoiceOutput, projectsOutput, readThreadOutput, recentTasksOutput, replyOutput, showOutput, toolResult } from "./tools-core";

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
      ["Clé sk-" + "ant-api03-abcdefghijklmnopqrstuvwxyz.", /looks like|long id|identifier/],
      ["Texte‮ caché.", /hidden/],
    ];
    for (const [s, rx] of cases) {
      const why = spokenRefusal(s);
      assert.ok(why && rx.test(why), `«${s}» → ${why}`);
    }
  });

  it("French punctuation, apostrophes, small numbers and short refs are fine", () => {
    passes("Le Chief of Staff tourne : 3 fils en cours, dont 1 qui t'attend.");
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
      "Le Chief of Staff tourne, avec 3 fils en cours dont 1 qui t'attend. 1 décision t'attend, 4 tickets sont en cours et 3 membres de l'équipe sont actifs.",
    );
    assert.equal(factorySpoken({ chief: "none", threadsWorking: 0, threadsNeedYou: 0, decisionsWaiting: 0, staffActive: null, ticketsInProgress: 0 }), "Le Chief of Staff ne tourne pas en ce moment. Rien d'autre ne t'attend.");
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

// ─── Step 2: the threads ────────────────────────────────────────────────────

const NOW = new Date("2026-12-19T12:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const HOSTILE = [
  "",
  "Oui.",
  "Je déploie la version 2 ce soir, d'accord ?",
  "**Fait.** Voir `src/lib/mcp/threads.ts` et https://box.example.com/admin/chief?thread=6 pour le détail. Le commit 4a16ed1 est poussé.",
  "- un point\n- deux points\n\n```ts\nconst secret = process.env.APP_ENC_KEY;\n```\nFin.",
  "La clé sk-" + "ant-api03-abcdefghijklmnopqrstuvwxyz0123 est dans /home/genie/.env, ne la partage pas.",
  "Texte\u202E caché\u0007 et list_projects, #12 et T-12, mcp_at_abcdef0123456789abcdef.",
  "x".repeat(5000),
  "Un mot ".repeat(400),
  "Première phrase. Deuxième phrase ! Troisième phrase ? Quatrième…",
  "Ünïcödé café — « citation » ; next.js et node.js.",
  "<script>alert(1)</script> [lien](javascript:x) | table | ~barré~ ^ \\",
];

describe("step 2's templates pass for a spread of inputs", () => {
  it("speakable: marks, links, paths, keys and ids out; the words stay", () => {
    assert.equal(speakable("**Fait** : voir `README`."), "Fait : voir README.");
    assert.equal(speakable("Voir https://x.example/a?b=1 et src/lib/x.ts"), "Voir un lien et src lib x ts");
    assert.equal(speakable("Le fichier /tmp/a.png est là"), "Le fichier un fichier est là");
    assert.equal(speakable("Ticket #945 et le commit 4a16ed1"), "Ticket numéro 945 et le commit");
    assert.match(speakable("clé sk-" + "ant-api03-abcdefghijklmnopqrstuvwxyz0123 fin"), /^clé une clé fin$/);
    assert.equal(speakable("next.js et node.js"), "next js et node js");
    for (const h of HOSTILE) {
      const t = speakable(h);
      assert.ok(!/[*`#|<>[\]{}~^\\_/]/.test(t), `${h.slice(0, 40)} → ${t.slice(0, 80)}`);
    }
  });

  it("titles: 40 characters at most, at a word, no sentence's end", () => {
    assert.equal(speakTitle("Passerelle vocale. Étape 2"), "Passerelle vocale, Étape 2");
    assert.ok(speakTitle("Brancher la passerelle vocale sur le serveur de production").length <= 40);
    assert.equal(speakTitle(null), "");
  });

  it("ages", () => {
    assert.equal(spokenAge(ago(0), NOW), "à l'instant");
    assert.equal(spokenAge(ago(1), NOW), "il y a une minute");
    assert.equal(spokenAge(ago(5), NOW), "il y a 5 minutes");
    assert.equal(spokenAge(ago(60), NOW), "il y a une heure");
    assert.equal(spokenAge(ago(60 * 30), NOW), "hier");
    assert.equal(spokenAge(ago(60 * 24 * 3), NOW), "il y a 3 jours");
  });

  it("threads waiting for the owner: up to three by number and short title, in any room", () => {
    const items = (k: number) => Array.from({ length: k }, (_, i) => ({ ref: `T-${i + 4}`, title: HOSTILE[i % HOSTILE.length] || `Fil ${i}` }));
    assert.equal(waitingList([{ ref: "T-6", title: "Passerelle vocale" }], "fil", 240), "Le fil T-6, Passerelle vocale, attend ta réponse.");
    assert.equal(
      waitingList(
        [
          { ref: "T-6", title: "Passerelle vocale" },
          { ref: "T-9", title: "Export CSV" },
        ],
        "fil",
        240,
      ),
      "Deux fils attendent ta réponse : T-6, Passerelle vocale ; et T-9, Export CSV.",
    );
    assert.match(waitingList(items(5), "fil", 240)!, /^Cinq fils attendent ta réponse, dont T-4.+T-6.+\.$/);
    for (const k of [1, 2, 3, 4, 12, 4000]) for (const room of [240, 150, 90, 60]) {
      const s = waitingList(items(k), k % 2 ? "fil" : "tâche", room);
      if (s) {
        passes(s, `${k} in ${room}`);
        assert.ok(s.length <= room);
      }
    }
    assert.equal(waitingList([], "fil", 240), null);
  });

  it("get_factory_status names up to three threads awaiting the owner; the rest unchanged", () => {
    const base: FactoryFacts = { chief: "running", threadsWorking: 2, threadsNeedYou: 1, decisionsWaiting: 1, staffActive: 3, ticketsInProgress: 4 };
    assert.equal(factorySpoken({ ...base, threads: [] }), factorySpoken(base), "none awaiting: step 1's sentence");
    const t = (i: number, awaitingOwner: boolean, shortTitle = `Fil ${i}`) => ({ id: `T-${i}`, shortTitle, state: "needs_you" as const, project: null, awaitingOwner });
    assert.equal(
      factorySpoken({ ...base, threads: [t(6, true, "Passerelle vocale"), t(7, false)] }),
      "Le Chief of Staff tourne, avec 3 fils en cours. Le fil T-6, Passerelle vocale, attend ta réponse.",
    );
    for (const chief of ["running", "prompt", "no_claude", "none", "unknown"] as ChiefState[])
      for (const k of [1, 2, 3, 4, 9])
        passes(
          factorySpoken({ ...base, chief, threads: Array.from({ length: k }, (_, i) => t(100 + i, true, HOSTILE[(i + 2) % HOSTILE.length].slice(0, 40) || "Sans titre")) }),
          `${chief} ${k}`,
        );
  });

  it("read_thread: decisions said to be answered on the page, waiting, at work, the last words cut with …", () => {
    const chief: Speaker = { kind: "chief" };
    const last = (text: string, speaker: Speaker = chief, attachments = 0) => ({ speaker, at: ago(5), text, attachments });
    const base = { ref: "T-6", title: "Passerelle vocale", view: "needs_you" as const, awaiting: true, decisions: [] as number[], now: NOW };
    assert.equal(
      threadSpoken({ ...base, last: last("Je déploie la version 2 ce soir, d'accord ?") }),
      "Le fil T-6, Passerelle vocale, attend ta réponse. Le Chief of Staff a écrit il y a 5 minutes : Je déploie la version 2 ce soir, d'accord ?",
    );
    assert.match(threadSpoken({ ...base, decisions: [41], last: null }), /^Le fil T-6, Passerelle vocale, attend ta décision D-41, à prendre sur la page Chief of Staff\. Il n'y a pas encore de message\.$/);
    assert.match(threadSpoken({ ...base, decisions: [41, 42], last: null }), /attend deux décisions, D-41 et D-42, à prendre sur la page Chief of Staff/);
    assert.match(threadSpoken({ ...base, awaiting: false, view: "working", last: last("Oui, vas-y.", { kind: "owner" }) }), /est en cours\. Tu as écrit il y a 5 minutes : Oui, vas-y\.$/);
    assert.match(threadSpoken({ ...base, awaiting: false, last: last("Premier point. Second point. Troisième.", { kind: "person", name: "Ioana", member: true }) }), /Ioana, membre du serveur, a écrit il y a 5 minutes, en 3 phrases ; la première : Premier point…$/);
    assert.match(threadSpoken({ ...base, ref: null, title: null, view: null, awaiting: false, last: last("", chief, 2) }), /^Dans le fil Général, le Chief of Staff a envoyé 2 pièces jointes il y a 5 minutes\.$/);
    const long = threadSpoken({ ...base, last: last("mot ".repeat(200)) });
    assert.ok(long.endsWith("…") && long.length <= 240, long);
    const speakers: Speaker[] = [chief, { kind: "owner" }, { kind: "person", name: "Ana-Maria O'Neil", member: false }, { kind: "person", name: null, member: true }, { kind: "person", name: "x_y/z", member: false }];
    for (const h of HOSTILE)
      for (const sp of speakers)
        for (const ref of ["T-6", null])
          for (const decisions of [[], [12], [12, 13, 14, 15]])
            for (const title of ["Passerelle vocale", h.slice(0, 120), null]) {
              const s = threadSpoken({ ref, title, view: "working", awaiting: !decisions.length, decisions, now: NOW, last: last(h, sp, h ? 0 : 1) });
              passes(s, `${ref} ${JSON.stringify(sp)} ${h.slice(0, 30)}`);
            }
    passes(lastWordsSpoken(last("Oui."), NOW, 240));
  });

  it("reply_thread: where, the first 12 words at most, the chief; the audit's without the words", () => {
    const r = replySpoken({ ref: "T-6", text: "Oui, vas-y, déploie ce soir après les tests.", reopened: false, chief: "running" });
    assert.equal(r.spoken, "C'est posté dans le fil T-6 : Oui, vas-y, déploie ce soir après les tests. Le Chief of Staff va le lire.");
    assert.equal(r.audit, "C'est posté dans le fil T-6. Le Chief of Staff va le lire.");
    const words = "un deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze";
    const cut = replySpoken({ ref: null, text: words, reopened: true, chief: "none" }).spoken;
    assert.equal(cut, "C'est posté dans le fil Général, en commençant par : un deux trois quatre cinq six sept huit neuf dix onze douze… Le fil était fermé : il est rouvert, et le Chief of Staff ne tourne pas, ton message l'attendra.");
    assert.ok(!cut.includes("treize"), `never more than ${ECHO_WORDS} words`);
    for (const h of HOSTILE)
      for (const chief of ["running", "prompt", "no_claude", "none", "unknown"] as ChiefState[])
        for (const reopened of [false, true]) {
          const o = replySpoken({ ref: "T-6", text: h, reopened, chief });
          passes(o.spoken, `${chief} ${h.slice(0, 30)}`);
          passes(o.audit);
          for (const w of speakable(h).split(/\s+/).slice(ECHO_WORDS).filter((x) => x.length > 6)) assert.ok(!o.spoken.includes(`${w} `) || speakable(h).split(/\s+/).slice(0, ECHO_WORDS).includes(w), `«${w}» past the 12th word`);
        }
  });

  it("create_task and list_recent_tasks", () => {
    assert.equal(taskSpoken({ ref: "T-12", project: "Portail", chief: "running" }), "C'est noté : j'ai ouvert le fil T-12 pour Portail. Le Chief of Staff le prendra en charge.");
    for (const chief of ["running", "prompt", "no_claude", "none", "unknown"] as ChiefState[]) for (const p of ["Portail", "omv-prototype", null, "x".repeat(300)]) passes(taskSpoken({ ref: "T-12", project: p, chief }));
    assert.equal(projectChoiceSpoken("many", ["Armata", "Armata clone"]), "Je n'ai rien ouvert : 2 projets correspondent, Armata et Armata clone. Lequel veux-tu ?");
    passes(projectChoiceSpoken("none", ["Armata", "Portail"]));
    passes(projectChoiceSpoken("none", []));
    for (const k of [2, 3, 9, 60]) passes(projectChoiceSpoken("many", Array.from({ length: k }, (_, i) => `Projet ${i}`)));
    const tasks = (k: number, awaiting = false) => Array.from({ length: k }, (_, i) => ({ ref: `T-${i + 1}`, title: HOSTILE[i % HOSTILE.length] || "Tâche dictée", view: "working" as const, awaiting }));
    assert.equal(tasksSpoken([{ ref: "T-12", title: "Export CSV", view: "working", awaiting: false }], false), "Une seule tâche a été lancée à la voix : T-12, Export CSV, est en cours.");
    for (const k of [1, 2, 5]) for (const w of [false, true]) passes(tasksSpoken(tasks(k, w), w), `${k} ${w}`);
  });

  it("the tools' outputs: spoken checked, details for a screen", () => {
    const read = readThreadOutput({
      ref: "T-6",
      title: "Passerelle vocale",
      shortTitle: "Passerelle vocale",
      project: { slug: "voice", name: "Voice" },
      view: "needs_you",
      whereItStands: "En attente.",
      awaitingOwner: true,
      decisions: [{ number: 41, title: "Push the gateway's 3 commits to origin main" }],
      messages: [],
      more: false,
      last: null,
      link: null,
      now: NOW,
    });
    passes(read.spoken);
    const d = read.details as Record<string, unknown>;
    assert.deepEqual(d.decisionsWaiting, [{ id: "D-41", title: "Push the gateway's 3 commits to origin main" }]);
    assert.match(String(d.awaitingRule), /question mark/);
    assert.match(String(d.decisionsNote), /Chief of Staff page only/);
    const reply = replyOutput({ ref: "T-6", message: { id: 90, at: NOW }, repeated: false, reopened: false, text: "Oui, vas-y.", chief: "running", link: null });
    assert.match(reply.spoken, /Oui, vas-y/);
    assert.ok(!reply.auditSpoken!.includes("vas-y"), "the audit keeps no words");
    assert.equal((reply.details as { message: string }).message, "M-90");
    const task = createTaskOutput({ ref: "T-12", title: "Export CSV", project: { slug: "portal", name: "Portail" }, repeated: false, chief: "running", link: null });
    passes(task.spoken);
    assert.match(String((task.details as { note: string }).note), /starts nothing by itself/);
    const many = projectChoiceOutput("many", "arm", [
      { slug: "armata", name: "Armata" },
      { slug: "armata-clone", name: null },
    ]);
    assert.deepEqual(many.needs_input, { question: "Pour quel projet ?", choices: ["Armata", "armata clone"] });
    assert.equal((many.details as { opened: boolean }).opened, false);
    const none = projectChoiceOutput("none", "zzz", [{ slug: "portal", name: "Portail" }]);
    assert.ok(!none.needs_input);
    passes(none.spoken);
  });
});

describe("the voice focus: show_thread's sentence", () => {
  it("the thread by number and short title, or the main chat; shown now, or once a page is open; never the word chef", () => {
    assert.equal(showSpoken({ ref: "T-12", title: "Passerelle vocale", pageOpen: true }), "Le fil T-12, Passerelle vocale, est affiché sur la page Chief of Staff.");
    assert.equal(showSpoken({ ref: "T-12", title: "Passerelle vocale", pageOpen: false }), "Le fil T-12, Passerelle vocale, s'affichera sur la page Chief of Staff dès qu'elle est ouverte.");
    assert.equal(showSpoken({ ref: null, title: null, pageOpen: true }), "Le fil Général est affiché sur la page Chief of Staff.");
    assert.equal(showSpoken({ ref: "T-3", title: null, pageOpen: true }), "Le fil T-3 est affiché sur la page Chief of Staff.");
    for (const h of HOSTILE)
      for (const pageOpen of [true, false]) {
        const said = showSpoken({ ref: "T-123456", title: h, pageOpen });
        passes(said, `«${h.slice(0, 30)}» ${pageOpen}`);
        assert.ok(!/\bchef\b/i.test(said));
      }
    const out = showOutput({ ref: "T-12", title: "Export CSV", shortTitle: "Export CSV", view: "working", pageOpen: false, pageSeenAt: null, focus: { id: "vf-1", at: NOW, expiresAt: new Date(NOW.getTime() + 600_000) }, link: null });
    passes(out.spoken);
    const d = out.details as Record<string, unknown>;
    assert.deepEqual([d.thread, d.state, d.pageOpen, d.pageSeenAt], ["T-12", "working", false, null]);
    assert.match(String(d.note), /Show button/);
  });

  it("no sentence of the connector says chef: the owner's word is Chief of Staff", () => {
    const said = [
      ...(["running", "prompt", "no_claude", "none", "unknown"] as ChiefState[]).flatMap((chief) => [
        factorySpoken({ chief, threadsWorking: 2, threadsNeedYou: 1, decisionsWaiting: 1, staffActive: 3, ticketsInProgress: 4 }),
        taskSpoken({ ref: "T-12", project: "Portail", chief }),
        replySpoken({ ref: "T-12", text: "Oui.", reopened: true, chief }).spoken,
      ]),
      threadSpoken({ ref: "T-6", title: "Passerelle", view: "working", awaiting: false, decisions: [], last: { speaker: { kind: "chief" }, at: NOW, text: "Oui.", attachments: 0 }, now: NOW }),
      ...Object.values(SPOKEN_ERRORS),
      // (a voice call's and the closed projects')
      ...Object.values(VOICE_SPOKEN),
      closedThreadSpoken({ ref: "T-6", awaiting: true, pageOpen: true }),
      closedReplySpoken("T-6"),
      confirmSpoken({ kind: "reply", ref: "T-6", text: "Oui." }).spoken,
      confirmSpoken({ kind: "task", project: "Portail", text: "Ajoute un export." }).spoken,
    ];
    for (const s of said) assert.ok(!/\bchef\b/i.test(s), s);
    assert.ok(said.some((s) => s.includes("Le Chief of Staff")));
  });
});

describe("the projects closed to voice: their sentences", () => {
  it("read_thread: the number, read on the page (shown there or not), whether it waits; reply refused; all speakable", () => {
    assert.equal(closedThreadSpoken({ ref: "T-6", awaiting: false, pageOpen: false }), "Le fil T-6 appartient à un projet fermé à la voix : il se lit sur la page Chief of Staff.");
    assert.equal(closedThreadSpoken({ ref: "T-6", awaiting: true, pageOpen: true }), "Le fil T-6 appartient à un projet fermé à la voix : il se lit sur la page Chief of Staff, où il est affiché. Il attend ta réponse.");
    for (const awaiting of [true, false]) for (const pageOpen of [true, false]) passes(closedThreadSpoken({ ref: "T-123456", awaiting, pageOpen }));
    passes(closedReplySpoken("T-123456"));
    passes(closedReplySpoken(null));
    passes(SPOKEN_ERRORS.closedProject);
    for (const v of Object.values(VOICE_SPOKEN)) passes(v);
  });

  it("the outputs never carry a closed project's title or name", () => {
    const closed = closedProjects(["evoplayground"]);
    const p = projectsOutput(
      [
        { slug: "portal", name: "Portail" },
        { slug: "evoplayground", name: "OMV payroll" },
      ],
      closed,
    );
    assert.ok(!/OMV|evoplayground/.test(JSON.stringify(p)));
    assert.equal((p.details as { closedCount: number }).closedCount, 1);
    for (const h of HOSTILE) {
      const f = factoryOutput(
        { chief: "running", threadsWorking: 1, threadsNeedYou: 1, decisionsWaiting: 0, staffActive: 0, ticketsInProgress: 0, threads: [{ id: "T-6", shortTitle: h, state: "needs_you", project: "evoplayground", awaitingOwner: true }] },
        null,
        closed,
      );
      passes(f.spoken);
      if (h.length > 3) assert.ok(!f.spoken.includes(h.slice(0, 12)), h.slice(0, 30));
      const r = recentTasksOutput([{ ref: "T-6", project: "evoplayground", state: "working", spoken: h, title: h, shortTitle: h, awaitingOwner: false }], false, closed);
      passes(r.spoken);
      if (h.length > 3) assert.ok(!JSON.stringify(r).includes(JSON.stringify(h).slice(1, 13)), h.slice(0, 30));
    }
    const out = closedThreadOutput({ ref: "T-6", view: "needs_you", awaitingOwner: true, link: "/admin/chief?thread=6", shownOnPage: false });
    passes(out.spoken);
    assert.deepEqual([out.details!.title, out.details!.messages, out.details!.closedProject], [null, [], true]);
  });
});

describe("a voice call's write read back before it's posted", () => {
  it("the target and the words, as many as fit, ending with the question; the audit without the words", () => {
    const short = confirmSpoken({ kind: "reply", ref: "T-12", text: "Oui, vas-y, on livre vendredi." });
    assert.equal(short.spoken, "Je poste dans le fil T-12 : « Oui, vas-y, on livre vendredi ». Je confirme ?");
    assert.ok(!short.audit.includes("vendredi"));
    const main = confirmSpoken({ kind: "reply", ref: null, text: "Bonjour." });
    assert.equal(main.spoken, "Je poste dans le fil Général : « Bonjour ». Je confirme ?");
    const task = confirmSpoken({ kind: "task", project: "Portail", text: "Ajoute un export CSV des factures." });
    assert.equal(task.spoken, "J'ouvre une tâche pour Portail : « Ajoute un export CSV des factures ». Je confirme ?");
    const long = confirmSpoken({ kind: "reply", ref: "T-12", text: "Un mot ".repeat(200) });
    assert.match(long.spoken, /^Je poste dans le fil T-12, en commençant par : « Un mot( Un mot)+ »\. Je confirme \?$/);
    assert.match(long.spoken, /Je confirme \?$/);
    for (const h of HOSTILE)
      for (const w of [confirmSpoken({ kind: "reply", ref: "T-123456", text: h }), confirmSpoken({ kind: "task", project: speakableName(h) || "Portail", text: h })]) {
        passes(w.spoken, `«${h.slice(0, 30)}»`);
        passes(w.audit);
        assert.match(w.spoken, /Je confirme \?$/);
      }
  });

  it("confirmOutput: nothing posted, the exact text and target for the panel, the note saying how to confirm", () => {
    const o = confirmOutput({ kind: "reply", ref: "T-12", text: "Oui.", title: "Passerelle" });
    passes(o.spoken);
    const d = o.details as { pending: Record<string, unknown>; note: string };
    assert.deepEqual(d.pending, { tool: "reply_thread", thread: "T-12", threadTitle: "Passerelle", text: "Oui." });
    assert.match(d.note, /Nothing is posted yet/);
    const t = confirmOutput({ kind: "task", project: { slug: "portal", name: "Portail" }, title: "Export CSV", text: "Ajoute un export CSV." });
    assert.deepEqual((t.details as { pending: Record<string, unknown> }).pending, { tool: "create_task", project: { slug: "portal", name: "Portail" }, title: "Export CSV", text: "Ajoute un export CSV." });
  });
});

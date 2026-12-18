// A made-up but realistic morning with the chief of staff, with time passing: its team at work on three requests,
// agents finishing and starting, its replies arriving, questions waiting for the owner (two listed, one asked again
// in fewer words, one more at the end of a later reply). What the owner sends gets
// an answer in the same voice. Nothing leaves this process. `timers: false` (tests) leaves the clock to `tick()`.

import type { Agent, AgentStory, Box, Cos, Snapshot, Source, Step, Ticket, Turn } from "../model.ts";

const MIN = 60_000;

type DemoAgent = Agent & { story: string[]; brief: string; report: string | null; doings: string[]; steps: string[] };

type Script = { at: number; run: () => void };

type Reply = { turn: Turn; text: string; startAt: number; steps: Step[]; stepsAt: number[] };

export type DemoOptions = {
  now?: () => number;
  timers?: boolean;
  seed?: number;
  /** seconds after the start when it stops on a permission prompt for 30 s; a negative number: never */
  promptAt?: number;
};

const PROMPT = [
  "Bash command",
  "  cd projects/evoplayground && npm run typecheck && npm test -- payroll",
  "  Run the payroll tests before packaging the demo",
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. Yes, and don't ask again for npm test commands in /opt/project/projects/evoplayground",
  "  3. No, and tell Claude what to do differently (esc)",
];

/** A pseudo-random sequence from a seed, so the demo's noise is the same each run. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 10_000) / 10_000;
  };
}

export function createDemoSource(o: DemoOptions = {}): Source & { tick(): void; reply(text: string): void } {
  const now = o.now ?? Date.now;
  const t0 = now();
  const ago = (m: number) => t0 - m * MIN;
  const random = rng(o.seed ?? 7);
  let changed: () => void = () => {};
  let rev = 1;
  let timer: NodeJS.Timeout | null = null;
  let n = 0;
  const id = (p: string) => `${p}${++n}`;
  const bump = () => {
    rev++;
    changed();
  };

  const cos: Cos = { name: "Chief of Staff", status: "background", since: ago(6), background: "5 agents", prompt: null };

  const text = (s: string) => ({ kind: "text" as const, text: s });
  const steps = (...list: [string, string][]) => ({ kind: "steps" as const, steps: list.map(([tool, t]) => ({ tool, text: t })) });

  const turns: Turn[] = [
    {
      id: "t1",
      role: "owner",
      at: ago(98),
      rev: 1,
      parts: [
        text(
          "Morning. Three things today: the payroll import for Friday's demo, the Boards toolbar on the phone (it still overflows), and I'd like a second opinion on charging per seat in the portal.",
        ),
      ],
    },
    {
      id: "t2",
      role: "cos",
      at: ago(97),
      rev: 1,
      parts: [
        steps(["local-genie get_task", "#52 Payroll import: map the sample payslips"], ["local-genie get_task", "#48 Boards toolbar overflows at 390 px"]),
        text(
          [
            "Morning. All three are moving:",
            "",
            "| Piece | Who | You'll get |",
            "|---|---|---|",
            "| Payroll import (#52) | a worker, Opus | the mapping of the 4 sample slips, and what it couldn't decide |",
            "| Boards toolbar at 390 px (#48) | a worker, Opus | the fix, with screenshots at 390 and 1440 px |",
            "| Per-seat pricing | an advisor, Fable | a recommendation, with the numbers behind it |",
            "",
            "Nothing needed from you yet. I'll come back as each one lands.",
          ].join("\n"),
        ),
        steps(
          ["Agent", "Map the payroll samples to the import schema (opus)"],
          ["Agent", "Fix the Boards toolbar at 390 px (opus)"],
          ["Agent", "Per-seat pricing for the portal: worth it? (fable)"],
          ["Agent", "Count the portal's customers and seats (sonnet)"],
        ),
      ],
    },
    {
      id: "t3",
      role: "cos",
      at: ago(55),
      rev: 1,
      parts: [
        text(
          [
            "**The Boards toolbar is fixed**: written, not committed.",
            "",
            "At 390 px the zoom buttons now fold into a menu instead of being pushed off the screen. Checked: `tsc`, `eslint`, 812 tests, and the board in a browser at 390 and 1440 px, light and dark. Not checked: a real phone's touch.",
            "",
            "Say *commit* and I'll commit and push it.",
          ].join("\n"),
        ),
      ],
    },
    { id: "t4", role: "owner", at: ago(51), rev: 1, parts: [text("commit and push")] },
    {
      id: "t5",
      role: "cos",
      at: ago(50),
      rev: 1,
      parts: [
        steps(["Bash", "Show what changed"], ["Bash", "Run the type check and the tests"], ["Bash", "git commit -m 'admin: Boards toolbar folds at 390 px'"], ["Bash", "git push origin main"]),
        text("Committed and pushed as `3f9c2e1` on main. **Not deployed**: run `sudo admin-ctl deploy` when you want it live, and `sudo admin-ctl rollback` goes back."),
      ],
    },
    {
      id: "t6",
      role: "cos",
      at: ago(41),
      rev: 1,
      parts: [
        text(
          [
            "**Per-seat pricing: not yet.** The advisor's view, which I share:",
            "",
            "- 14 customers, 9 of them with one or two seats: per seat would *lower* what most of them pay.",
            "- The 3 largest would pay 2 to 4 times more, and two of them asked about seats last month.",
            "- Flat tiers (Solo, Team, Company) get most of the upside with none of the billing work.",
            "",
            "I recommend flat tiers until about 25 customers, then look again. Nothing to decide today unless you disagree.",
          ].join("\n"),
        ),
      ],
    },
    { id: "t7", role: "owner", at: ago(26), rev: 1, parts: [text("Agree on pricing. Where's payroll?")] },
    {
      id: "t8",
      role: "cos",
      at: ago(25),
      rev: 1,
      parts: [
        text(
          "Payroll is close. The mapping worker has 3 of the 4 slips done; the **March slip** has handwritten corrections, and 11 of its cells fall under the 0.92 confidence gate you approved. I've started a second worker (Sonnet) to check every total against the PDFs, and an advisor to check the gate isn't set wrong. About 20 minutes.",
        ),
        steps(["Agent", "Check the payroll totals against the source PDFs (sonnet)"], ["Agent", "Is the undecided-cells gate set right? (fable)"]),
      ],
    },
    {
      id: "t9",
      role: "cos",
      at: ago(6),
      rev: 1,
      parts: [
        text(
          [
            "The mapping is ready for 3 of the 4 slips, and two things are yours to decide.",
            "",
            "**Waiting for you**",
            "",
            "1. Ship Friday's demo with the 11 undecided March cells flagged for review, or wait for a cleaner March slip on Monday?",
            "2. May I email the customer, from the box's mail, to ask for the March slip as a PDF rather than a phone photo?",
            "",
            "My recommendation: ship it flagged, and ask. The flags are the review step you approved, and a PDF would settle the 11 cells for good.",
          ].join("\n"),
        ),
      ],
    },
  ];

  const agent = (a: Partial<DemoAgent> & Pick<DemoAgent, "id" | "title" | "family" | "role" | "state">): DemoAgent => ({
    name: a.title,
    startedAt: null,
    lastAt: null,
    durationMs: 0,
    doing: null,
    parent: null,
    toolCalls: 0,
    context: 0,
    story: [],
    brief: "",
    report: null,
    doings: [],
    steps: [],
    ...a,
  });

  const agents: DemoAgent[] = [
    agent({
      id: "a-map",
      title: "Map the payroll samples to the import schema",
      family: "opus",
      role: "worker",
      state: "running",
      startedAt: ago(96),
      lastAt: ago(0.1),
      toolCalls: 212,
      context: 118_000,
      doing: "Checking the March slip's corrected cells against the totals",
      doings: [
        "Writing the mapping table: 3 of 4 slips done",
        "Re-reading the import schema's optional fields",
        "Running the mapping tests: 64 passed",
        "Checking the March slip's corrected cells against the totals",
      ],
      story: [
        "Read ticket #52 and the four sample payslips the customer sent.",
        "Mapped the January, February and April slips to the import schema, every cell decided.",
        "Found handwritten corrections on the March slip: 11 cells fall under the 0.92 gate.",
        "Started a helper (Haiku) to list the March corrections one by one.",
        "Wrote the mapping table and 64 tests for it; all of them pass.",
      ],
      brief:
        "Map the four sample payslips in projects/evoplayground/samples to the import schema (ticket #52). Every cell either decided or flagged under the 0.92 gate; nothing guessed. Report: the table, what you couldn't decide and why, the tests. No commit.",
      steps: ["Read samples/2026-03.jpg", "Bash: npm test -- mapping (64 passed)", "Edit src/import/mapping.ts", "Agent: List the March slip's corrections (haiku)"],
    }),
    agent({
      id: "a-march",
      title: "List the March slip's handwritten corrections",
      family: "haiku",
      role: "worker",
      state: "running",
      parent: "a-map",
      startedAt: ago(9),
      lastAt: ago(0.2),
      toolCalls: 31,
      context: 22_000,
      doing: "Reading rows 18 to 26 of the March slip",
      doings: ["Reading rows 18 to 26 of the March slip", "Matching each correction to its printed value", "Writing the list: 9 of 11 corrections"],
      story: ["Opened the March slip and found the corrected rows.", "Listed 9 of the 11 corrections with the value printed under each."],
      brief: "List every handwritten correction on samples/2026-03.jpg: the row, the printed value, the written one. No guessing: say when you can't read one.",
    }),
    agent({
      id: "a-totals",
      title: "Check the payroll totals against the source PDFs",
      family: "sonnet",
      role: "worker",
      state: "running",
      startedAt: ago(24),
      lastAt: ago(0.1),
      toolCalls: 88,
      context: 61_000,
      doing: "Comparing 412 cells: 377 match so far",
      doings: ["Comparing 412 cells: 398 match, none differ so far", "Comparing 412 cells: 409 match, none differ so far"],
      story: ["Extracted the totals from the four source PDFs.", "Comparing them with the mapped cells, slip by slip."],
      brief: "Check every mapped total in the payroll mapping against the source PDFs. Report the cells that differ, with both values.",
      report: "All 412 cells match the PDFs except the March slip's 11 undecided ones, which are the same 11 the mapping flagged.",
    }),
    agent({
      id: "a-gate",
      title: "Is the undecided-cells gate set right?",
      family: "fable",
      role: "advisor",
      state: "running",
      startedAt: ago(23),
      lastAt: ago(0.3),
      toolCalls: 19,
      context: 44_000,
      doing: "Reading the gate's notes and the four slips' results",
      doings: ["Comparing the 0.92 threshold with each slip's undecided cells", "Drafting: the gate is right, and one slip shows why"],
      story: ["Read the decision notes on the gate (measured on 4 samples).", "Lined up each slip's confidence scores against 0.92."],
      brief:
        "You are advising the chief of staff. Is the 0.92 confidence gate for undecided cells set right, given the four samples' results? Read-only. A verdict first, then the evidence.",
      report: "The gate is right at 0.92: lowering it to 0.90 would pass 3 cells that are wrong on the March slip. Keep it.",
    }),
    agent({
      id: "a-codex",
      title: "Codex box: renew its login after a job",
      family: "opus",
      role: "worker",
      state: "quiet",
      startedAt: ago(31),
      lastAt: ago(7),
      toolCalls: 57,
      context: 73_000,
      doing: "Waiting on a long command: codex-box check --project armata",
      doings: ["Renewing the box's login: waiting for the device code", "Running codex-box check after the renewal: 91 checks"],
      story: ["Read the codex-box README and its login flow.", "Started a job on armata to let the login age.", "Waiting on the box's check to finish."],
      brief: "Check that the Codex box's own ChatGPT login renews after a job (codex-box login), and that nothing of ~/.codex is used. Report what you saw.",
    }),
    agent({
      id: "f-boards",
      title: "Fix the Boards toolbar at 390 px",
      family: "opus",
      role: "worker",
      state: "done",
      startedAt: ago(96),
      lastAt: ago(56),
      toolCalls: 164,
      context: 97_000,
      doing: "Fixed: the zoom buttons fold into a menu under 420 px. 812 tests pass.",
      story: [
        "Reproduced the overflow at 390 px in a browser.",
        "Moved the zoom buttons into a menu below 420 px.",
        "Checked light and dark, 390 and 1440 px; 812 tests pass.",
      ],
      brief: "Fix the Boards toolbar overflowing at 390 px (#48). Screenshots at 390 and 1440 px, light and dark. No commit.",
      report:
        "Fixed: below 420 px the zoom buttons fold into a menu.\n\n- `tsc` clean, `eslint` clean, 812 tests\n- Seen in a browser at 390 and 1440 px, light and dark\n\nNot checked: a real phone's touch.",
    }),
    agent({
      id: "f-pricing",
      title: "Per-seat pricing for the portal: worth it?",
      family: "fable",
      role: "advisor",
      state: "done",
      startedAt: ago(95),
      lastAt: ago(42),
      toolCalls: 23,
      context: 51_000,
      doing: "Not yet: flat tiers until about 25 customers.",
      story: ["Read the portal's plans and the customer counts.", "Compared per-seat and flat tiers for the 14 customers.", "Recommended flat tiers for now."],
      brief: "You are advising the chief of staff on charging per seat in the portal. A recommendation, with the numbers behind it.",
      report: "Not yet. Flat tiers (Solo, Team, Company) until about 25 customers; per seat lowers revenue for 9 of the 14.",
    }),
    agent({
      id: "f-count",
      title: "Count the portal's customers and seats",
      family: "sonnet",
      role: "worker",
      state: "done",
      parent: "f-pricing",
      startedAt: ago(93),
      lastAt: ago(81),
      toolCalls: 12,
      context: 18_000,
      doing: "14 customers, 41 seats; 9 customers with one or two.",
      story: ["Queried the portal's database, read-only.", "Counted 14 customers and 41 seats."],
      brief: "Count the portal's customers and their seats, read-only.",
      report: "14 customers, 41 seats. 9 customers have one or two seats; the 3 largest have 6, 7 and 9.",
    }),
    agent({
      id: "f-codex",
      title: "Try the Codex box on spiridush-web",
      family: "opus",
      role: "worker",
      state: "failed",
      startedAt: ago(68),
      lastAt: ago(61),
      toolCalls: 9,
      context: 15_000,
      doing: "API error: overloaded (529)",
      story: ["Read the Codex box's projects list.", "Stopped on an API error: overloaded."],
      brief: "Run one Codex job on spiridush-web in the Codex box and report the patch.",
    }),
  ];

  // the agents that handed back before the demo starts: a note each, in its place
  const handedBack = (agentId: string, at: number): Turn => {
    const a = agents.find((x) => x.id === agentId)!;
    return { id: `hb-${agentId}`, role: "note", at, rev: 1, parts: a.report ? [text(a.report)] : [], note: { kind: "handback", title: a.name, body: a.report, agent: a.id } };
  };
  turns.push(handedBack("f-count", ago(81)), handedBack("f-boards", ago(56)), handedBack("f-pricing", ago(42)));
  turns.sort((a, b) => a.at - b.at);

  const tickets: Ticket[] = [
    { id: 52, project: "evoplayground", title: "Payroll import: map the sample payslips", status: "in_progress", assignee: "Chief of Staff", at: ago(97) },
    { id: 48, project: "admin", title: "Boards toolbar overflows at 390 px", status: "in_progress", assignee: "Chief of Staff", at: ago(97) },
    { id: 61, project: "armata", title: "Codex box: renew the login after a job", status: "in_progress", assignee: "armata-61", at: ago(31) },
    { id: 47, project: "admin", title: "Star boards, as projects are", status: "done", assignee: "Chief of Staff", at: ago(190) },
  ];
  let openTickets = 9;

  // the box: memory and CPU wandering a little
  const cpu: number[] = Array.from({ length: 60 }, (_, i) => 0.18 + 0.1 * Math.sin(i / 5) + 0.06 * random());
  let avail = 17.4 * 1024 ** 3;
  // a minute a value for the last hour and a half, the way the stats history gives it
  const cpuMinutes = Array.from({ length: 90 }, (_, i) => 0.16 + 0.08 * Math.sin(i / 7) + 0.05 * random());
  const disk = { total: 154 * 1024 ** 3, free: 61 * 1024 ** 3, used: 93 * 1024 ** 3 };
  const box = (): Box => ({ memTotal: 31.3 * 1024 ** 3, memAvailable: avail, cpu: [...cpu], cpuMinutes, cores: 16, load: 3.1 + cpu[cpu.length - 1] * 4, disk, known: true });

  // a reply being written: steps first, then its words arriving
  const replies: Reply[] = [];
  const CHARS_PER_MS = 0.45;

  function startReply(text: string, opts: { steps?: Step[]; think?: number } = {}) {
    const think = opts.think ?? 1800;
    setStatus("working");
    const turn: Turn = { id: id("r"), role: "cos", at: now(), parts: [], rev: 1, streaming: true };
    const stepList = opts.steps ?? [];
    replies.push({ turn, text, startAt: now() + think, steps: stepList, stepsAt: stepList.map((_, i) => now() + 300 + (i * think) / Math.max(1, stepList.length)) });
    turns.push(turn);
    bump();
  }

  function setStatus(s: Cos["status"]) {
    if (cos.status !== s) {
      cos.status = s;
      cos.since = now();
    }
  }

  function runningCount() {
    return agents.filter((a) => a.state === "running" || a.state === "quiet").length;
  }

  function settleStatus() {
    if (replies.length || cos.prompt) return;
    const live = runningCount();
    cos.background = live ? `${live} agent${live === 1 ? "" : "s"}` : null;
    setStatus(live ? "background" : "ready");
  }

  function finish(idOf: string, state: "done" | "failed" = "done") {
    const a = agents.find((x) => x.id === idOf);
    if (!a || (a.state !== "running" && a.state !== "quiet")) return;
    a.state = state;
    a.lastAt = now();
    a.durationMs = a.lastAt - (a.startedAt ?? a.lastAt);
    if (a.report) a.doing = a.report.split("\n")[0];
    a.story.push(state === "done" ? "Handed back its report." : "Stopped on an error.");
    if (state === "done") turns.push({ id: id("hb"), role: "note", at: now(), rev: 1, parts: a.report ? [text(a.report)] : [], note: { kind: "handback", title: a.name, body: a.report, agent: a.id } });
    settleStatus();
  }

  function startAgent(title: string, family: Agent["family"], role: Agent["role"], doings: string[], parent: string | null = null) {
    const a = agent({
      id: id("n-"),
      title,
      family,
      role,
      state: "running",
      parent,
      startedAt: now(),
      lastAt: now(),
      doing: doings[0] ?? "Reading its brief",
      doings,
      toolCalls: 0,
      context: 9_000,
      story: ["Read its brief."],
      brief: title,
    });
    agents.push(a);
    settleStatus();
    return a;
  }

  const said = (a: string) => agents.find((x) => x.id === a);

  const script: Script[] = [
    { at: 5, run: () => step("a-totals") },
    { at: 9, run: () => step("a-gate") },
    { at: 13, run: () => step("a-map") },
    { at: 16, run: () => step("a-march") },
    {
      at: 20,
      run: () => {
        finish("a-totals");
        startReply(
          "The totals check is back: **all 412 cells match the PDFs**, except the March slip's 11 undecided ones, which are the same 11 the mapping flagged. That supports shipping it flagged.",
          { steps: [{ tool: "Agent", text: "read the hand-back of: Check the payroll totals" }], think: 2400 },
        );
      },
    },
    { at: 30, run: () => step("a-march") },
    { at: 34, run: () => step("a-gate") },
    {
      at: 44,
      run: () => {
        finish("a-march");
        const m = said("a-march");
        if (m) m.doing = "11 corrections listed; 2 of them unreadable on the photo";
      },
    },
    {
      at: 50,
      run: () => {
        finish("a-gate");
        startReply(
          "The advisor agrees with the gate: **keep 0.92**. Lowering it to 0.90 would pass 3 March cells that are wrong. So the 11 flags are the right ones, and the two questions above still stand.\n\nStill waiting for you: ship Friday's demo flagged, or wait for Monday?",
          { steps: [{ tool: "Agent", text: "read the hand-back of: Is the undecided-cells gate set right?" }], think: 2000 },
        );
      },
    },
    {
      at: 64,
      run: () => {
        const c = said("a-codex");
        if (c && c.state === "quiet") {
          c.state = "running";
          c.lastAt = now();
          c.doing = c.doings[0];
        }
      },
    },
    {
      at: 78,
      run: () => {
        const t = tickets.find((x) => x.id === 48);
        if (t) {
          t.status = "done";
          t.at = now();
        }
        openTickets = 9;
      },
    },
  ];

  const promptAt = o.promptAt ?? 95;
  if (promptAt >= 0) {
    script.push(
      {
        at: promptAt,
        run: () => {
          cos.prompt = PROMPT;
          setStatus("prompt");
        },
      },
      {
        at: promptAt + 30,
        run: () => {
          cos.prompt = null;
          startReply("The payroll tests pass: **48 of 48**, typecheck clean. Packaging can go ahead as soon as you say which way for Friday.\n\nShall I commit the payroll import and push it to evoplayground's main?", {
            steps: [{ tool: "Bash", text: "npm run typecheck && npm test -- payroll" }],
            think: 1200,
          });
        },
      },
    );
    script.sort((a, b) => a.at - b.at);
  }

  /** The next of an agent's own words, as it moves along. */
  function step(idOf: string) {
    const a = said(idOf);
    if (!a || a.state !== "running" || !a.doings.length) return;
    const i = a.doings.indexOf(a.doing ?? "");
    a.doing = a.doings[(i + 1) % a.doings.length];
    a.lastAt = now();
    a.toolCalls += 3 + Math.floor(random() * 6);
    a.context += 1500 + Math.floor(random() * 3000);
  }

  let lastRotate = t0;
  let lastBox = t0;

  function tick() {
    const t = now();
    let dirty = false;
    while (script.length && t >= t0 + script[0].at * 1000 * 1) {
      script.shift()!.run();
      dirty = true;
    }
    for (const r of [...replies]) {
      const shownSteps = r.stepsAt.filter((s) => t >= s).length;
      const stepsPart = r.turn.parts.find((p) => p.kind === "steps");
      if (shownSteps && (!stepsPart || stepsPart.steps.length !== shownSteps)) {
        const list = r.steps.slice(0, shownSteps);
        if (stepsPart) stepsPart.steps = list;
        else r.turn.parts.unshift({ kind: "steps", steps: list });
        r.turn.rev++;
        dirty = true;
      }
      if (t < r.startAt) continue;
      const shown = Math.min(r.text.length, Math.floor((t - r.startAt) * CHARS_PER_MS));
      // whole words only, so a word never shows half-written
      let cut = shown >= r.text.length ? r.text.length : r.text.lastIndexOf(" ", shown);
      if (cut < 0) cut = 0;
      const partial = r.text.slice(0, cut);
      const textPart = r.turn.parts.find((p) => p.kind === "text");
      if (!textPart || textPart.text !== partial) {
        if (textPart) textPart.text = partial;
        else r.turn.parts.push({ kind: "text", text: partial });
        r.turn.rev++;
        dirty = true;
      }
      if (cut >= r.text.length) {
        r.turn.streaming = false;
        r.turn.rev++;
        replies.splice(replies.indexOf(r), 1);
        settleStatus();
        dirty = true;
      }
    }
    // after the script: the running agents keep moving, one at a time
    if (!script.length && t - lastRotate > 20_000) {
      lastRotate = t;
      const live = agents.filter((a) => a.state === "running");
      if (live.length) {
        step(live[Math.floor(random() * live.length)].id);
        dirty = true;
      }
    }
    if (t - lastBox >= 2000) {
      lastBox = t;
      cpu.push(Math.max(0.04, Math.min(0.95, cpu[cpu.length - 1] + (random() - 0.5) * 0.12)));
      cpu.splice(0, Math.max(0, cpu.length - 60));
      avail = Math.max(12 * 1024 ** 3, Math.min(21 * 1024 ** 3, avail + (random() - 0.5) * 0.4 * 1024 ** 3));
      dirty = true;
    }
    if (dirty) bump();
  }

  /** The chief of staff's answer to what the owner said. */
  function answer(msg: string) {
    const m = msg.toLowerCase();
    if (/^about “shall i commit the payroll/.test(m)) {
      if (/\b(?:no|not|wait|later|hold)\b/.test(m.replace(/^about “[^”]*”/, ""))) {
        startReply("Holding it: written, not committed. I'll ask again once the demo is packaged.", { think: 900 });
        return;
      }
      startReply("Committed and pushed as `9b1d4a7` on evoplayground's main. **Not deployed**: it goes out with `npm run release` when you want it live.", {
        steps: [{ tool: "Bash", text: "git commit -m 'payroll: import the sample slips'" }, { tool: "Bash", text: "git push origin main" }],
      });
      return;
    }
    if (/ship|flag/.test(m) && !/wait/.test(m.replace(/about “[^”]*”/, ""))) {
      startAgent("Package the payroll demo with the flagged cells", "opus", "worker", ["Reading the mapping worker's report", "Building the demo's import from the 3 clean slips", "Adding the review screen for the 11 flagged cells"]);
      startReply(
        "Noted: **we ship Friday's demo with the 11 cells flagged.** A worker (Opus) is packaging it now: the three clean slips imported, the March cells on the review screen. You'll get the link and a short checklist when it lands, in about 15 minutes.",
        { steps: [{ tool: "Agent", text: "Package the payroll demo with the flagged cells (opus)" }] },
      );
      return;
    }
    if (/email|ask|pdf|yes/.test(m)) {
      startReply(
        "I'll send this from the box's mail once you say *send*:\n\n> Hello, for Friday's demo, could you send the March payslip as a PDF? The photo has handwritten corrections we can't read with certainty. Thank you.\n\nIt goes to the customer's contact on ticket #52.",
        { steps: [{ tool: "genie-mail mail_address", text: "the box's address" }] },
      );
      return;
    }
    if (/status|running|where|who|how is|going|progress|update/.test(m)) {
      const live = agents.filter((a) => a.state === "running" || a.state === "quiet");
      const rows = live.map((a) => `| ${a.title} | ${a.family[0].toUpperCase()}${a.family.slice(1)} ${a.role} | ${Math.round((now() - (a.startedAt ?? now())) / MIN)} min | ${a.doing ?? ""} |`);
      startReply(["Here's who is at work:", "", "| Agent | Who | For | Now |", "|---|---|---|---|", ...rows, "", "Nothing else is waiting on you besides the two questions above."].join("\n"), { think: 900 });
      return;
    }
    if (/commit|push/.test(m)) {
      startReply("Nothing new to commit: the Boards fix went in as `3f9c2e1`, and the payroll work isn't finished yet. I'll ask when it is.", { think: 1200 });
      return;
    }
    const first = msg.split("\n")[0].replace(/^About “[^”]*”:\s*/, "").slice(0, 70);
    const title = first.length > 3 ? first.replace(/[.?!]+$/, "") : "Look into the owner's request";
    startAgent(title[0].toUpperCase() + title.slice(1), "opus", "worker", ["Reading its brief and the files it names", "Working through it", "Checking its own work"]);
    startReply(`On it. I've briefed a worker (Opus) on *${title}*. You'll hear from me when it hands back, with what was checked and what wasn't.`, {
      steps: [{ tool: "Agent", text: `${title} (opus)` }],
    });
  }

  const snap = (): Snapshot => ({
    mode: "demo",
    cos: { ...cos },
    turns,
    agents: agents.map(({ story: _s, brief: _b, report: _r, doings: _d, steps: _st, ...a }) => ({
      ...a,
      durationMs: a.state === "running" || a.state === "quiet" ? now() - (a.startedAt ?? now()) : a.durationMs || (a.lastAt ?? 0) - (a.startedAt ?? 0),
    })),
    tickets: {
      inProgress: tickets.filter((t) => t.status === "in_progress"),
      open: openTickets,
      done: tickets.filter((t) => t.status === "done").sort((a, b) => (b.at ?? 0) - (a.at ?? 0)),
      known: true,
    },
    box: box(),
    conn: { state: "ok", message: null, at: now() },
    missing: { conversation: null, team: null, tickets: null, box: null },
    rev,
  });

  return {
    mode: "demo",
    multiline: true,
    target: "the demo's chief of staff (nothing leaves this terminal)",
    snapshot: snap,
    start(cb) {
      changed = cb;
      if (o.timers === false) return;
      // quick while a reply is being written, slow otherwise
      const loop = () => {
        tick();
        timer = setTimeout(loop, replies.length ? 80 : 500);
      };
      timer = setTimeout(loop, 80);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    async send(message) {
      if (cos.prompt) return { ok: false, reason: "it's waiting on a choice in its terminal. Answer that there first; your message is kept." };
      const turn: Turn = { id: id("o"), role: "owner", at: now(), parts: [{ kind: "text", text: message }], rev: 1, delivery: "sent" };
      turns.push(turn);
      bump();
      answer(message);
      return { ok: true };
    },
    async story(agentId) {
      const a = agents.find((x) => x.id === agentId);
      if (!a) return null;
      const live = a.state === "running" || a.state === "quiet";
      return {
        lines: a.story,
        now: live ? a.doing : null,
        note: "The demo's story: made up, as the rest of it.",
        brief: a.brief,
        report: a.state === "done" ? a.report : null,
        steps: a.steps,
      } satisfies AgentStory;
    },
    tick,
    reply: (t: string) => startReply(t),
  };
}

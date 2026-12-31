import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  changes,
  leaves,
  moveReviewRepos,
  NEW_NAME_RE,
  panesIn,
  parsePanes,
  planRename,
  reviewReposIn,
  runningOf,
  terminalNames,
  type Counts,
  type RenameFacts,
} from "./project-rename-core";

const facts = (over: Partial<RenameFacts> = {}): RenameFacts => ({
  oldSlug: "genie-local",
  newSlug: "spiridush-local",
  root: "/srv/projects",
  projectPath: "/srv/projects/genie-local",
  oldKind: "dir",
  newKind: "missing",
  rowTaken: null,
  running: [],
  panes: [],
  ...over,
});
const refusals = (over: Partial<RenameFacts>) => {
  const v = planRename(facts(over));
  assert.equal(v.ok, false);
  return v.ok ? [] : v.refusals;
};

describe("the new name", () => {
  it("is lowercase letters, digits and dashes, not starting with a dot or a dash", () => {
    for (const ok of ["spiridush", "spiridush-local", "m1", "a", "0day", "x".repeat(63)]) assert.ok(NEW_NAME_RE.test(ok), ok);
    for (const bad of ["", ".hidden", "-x", "Spiridush", "a b", "a/b", "a..b", "a.b", "a_b", "../x", "x".repeat(64), "é", "a\n"]) assert.ok(!NEW_NAME_RE.test(bad), JSON.stringify(bad));
  });
});

describe("planRename", () => {
  it("goes ahead for a free name, with the folders", () => {
    const v = planRename(facts());
    assert.deepEqual(v, { ok: true, plan: { from: "/srv/projects/genie-local", to: "/srv/projects/spiridush-local", oldSlug: "genie-local", newSlug: "spiridush-local" } });
  });
  it("refuses a name that is not a folder name, in words", () => {
    for (const bad of ["Spiridush", ".x", "a/b", "", "a b"]) assert.match(refusals({ newSlug: bad }).join(" "), /lowercase letters, digits and dashes/, bad);
  });
  it("refuses the name it has already", () => {
    assert.match(refusals({ newSlug: "genie-local", newKind: "dir" }).join(" "), /already/);
  });
  it("refuses a name taken by a folder, a file or a link", () => {
    assert.match(refusals({ newKind: "dir" }).join(" "), /folder called "spiridush-local" is already/);
    assert.match(refusals({ newKind: "other" }).join(" "), /file called/);
    assert.match(refusals({ newKind: "link" }).join(" "), /link called/);
  });
  it("refuses a name taken by a project row, an archived one too", () => {
    assert.match(refusals({ rowTaken: { archived: false } }).join(" "), /project called "spiridush-local" is already known/);
    const r = refusals({ rowTaken: { archived: true } }).join(" ");
    assert.match(r, /already known to the admin \(removed from the dashboard, with its tickets kept\)/);
  });
  it("refuses while something of the project runs, naming it", () => {
    const r = refusals({ running: ["genie-local-admin-dev", "genie-local-web-start"] }).join(" ");
    assert.match(r, /running: genie-local-admin-dev, genie-local-web-start/);
  });
  it("refuses while a terminal works inside the folder, naming each terminal once", () => {
    const r = refusals({ panes: [{ session: "admin-fix-bug", path: "/srv/projects/genie-local/admin" }, { session: "admin-fix-bug", path: "/srv/projects/genie-local" }, { session: "claude-7", path: "/srv/projects/genie-local" }] });
    assert.equal(r.length, 1);
    assert.match(r[0], /2 terminals work inside the project's folder/);
    assert.match(r[0], /"fix-bug", "claude-7"/);
    assert.match(refusals({ panes: [{ session: "admin-one", path: "/srv/projects/genie-local" }] }).join(" "), /A terminal works inside/);
  });
  it("refuses the projects folder itself, and a folder that isn't directly in it", () => {
    assert.match(refusals({ projectPath: "/srv/projects" }).join(" "), /projects folder itself/);
    assert.match(refusals({ projectPath: "/srv/projects/" }).join(" "), /projects folder itself/);
    assert.match(refusals({ projectPath: "/srv/projects/a/genie-local" }).join(" "), /not a folder directly in the projects folder/);
    assert.match(refusals({ projectPath: "/elsewhere/genie-local" }).join(" "), /not a folder directly in/);
  });
  it("refuses a folder that is a link, missing or not a folder", () => {
    assert.match(refusals({ oldKind: "link" }).join(" "), /is a link/);
    assert.match(refusals({ oldKind: "missing" }).join(" "), /isn't on disk/);
    assert.match(refusals({ oldKind: "other" }).join(" "), /not a folder/);
  });
  it("refuses a row whose folder has another name than its slug", () => {
    assert.match(refusals({ projectPath: "/srv/projects/other" }).join(" "), /called "other", not "genie-local"/);
  });
  it("says every reason at once", () => {
    const r = refusals({ newKind: "dir", rowTaken: { archived: false }, running: ["genie-local-dev"], panes: [{ session: "admin-t", path: "/srv/projects/genie-local" }] });
    assert.equal(r.length, 4);
  });
});

describe("terminals inside the folder", () => {
  const panes = parsePanes("admin-a\t/srv/projects/genie-local/admin\nadmin-b\t/srv/projects/genie-local-2\nadmin-c\t/srv/projects/genie-local\nclaude-1\t/home/genie\n\nbroken line\nadmin-d\t\n");
  it("parses tmux's list-panes", () => {
    assert.deepEqual(panes.map((p) => p.session), ["admin-a", "admin-b", "admin-c", "claude-1", "admin-d"]);
  });
  it("takes the folder and below it, not a sibling that starts with the same name", () => {
    assert.deepEqual(panesIn(panes, "/srv/projects/genie-local").map((p) => p.session), ["admin-a", "admin-c"]);
  });
  it("names them as the admin does, other sessions as they are", () => {
    assert.deepEqual(terminalNames(panesIn(panes, "/srv/projects/genie-local")), ["a", "c"]);
    assert.deepEqual(terminalNames([{ session: "claude-1", path: "/x" }]), ["claude-1"]);
  });
});

describe("whose a running slug is", () => {
  const pairs = [
    { project: "genie", app: "" },
    { project: "genie-local", app: "admin" },
    { project: "genie-local", app: "web" },
    { project: "shop", app: "api" },
  ];
  const running = ["genie-dev", "genie-local-admin-dev", "genie-local-web-start", "shop-api-dev", "stranger-dev"];
  it("gives each to the longest (project, app) prefix, so a project doesn't claim its neighbour's", () => {
    assert.deepEqual(runningOf("genie", running, pairs), ["genie-dev"]);
    assert.deepEqual(runningOf("genie-local", running, pairs), ["genie-local-admin-dev", "genie-local-web-start"]);
    assert.deepEqual(runningOf("shop", running, pairs), ["shop-api-dev"]);
    assert.deepEqual(runningOf("nothing", running, pairs), []);
  });
  it("leaves a run of no known app to nobody", () => {
    assert.deepEqual(runningOf("stranger", ["stranger-dev"], pairs), []);
  });
});

describe("the preview", () => {
  const plan = { from: "/srv/projects/genie-local", to: "/srv/projects/spiridush-local", oldSlug: "genie-local", newSlug: "spiridush-local" };
  const counts: Counts = { apps: 2, tickets: 1, notes: 0, threads: 3, decisions: 1, mcpTasks: 0, usageDays: 0, stars: 0, reviewRepos: 0, machinesFile: false };
  it("says what moves, with the counts, and only what applies", () => {
    const text = changes(plan, counts).map((l) => `${l.what}: ${l.how}`).join("\n");
    assert.match(text, /\/srv\/projects\/genie-local → \/srv\/projects\/spiridush-local/);
    assert.match(text, /2 apps, 1 ticket and 0 notes/);
    assert.match(text, /3 threads and 1 decision tagged "genie-local" are tagged "spiridush-local"/);
    assert.match(text, /\/projects\/spiridush-local\//);
    assert.doesNotMatch(text, /Review before push|Work servers|Claude connector|Usage|Stars/);
    const more = changes(plan, { ...counts, reviewRepos: 1, machinesFile: true, mcpTasks: 2, usageDays: 4, stars: 1 }).map((l) => l.what);
    assert.deepEqual(more.slice(-3), ["Nginx", "Review before push", "Work servers"]);
    assert.ok(more.includes("Claude connector") && more.includes("Usage") && more.includes("Stars"));
  });
  it("says what it leaves", () => {
    const what = leaves(plan).map((l) => l.what);
    for (const w of ["Run logs", "Past reviews", "Apps' own base paths", "Absolute paths in the project", "Claude's own history", "Mail address", "Links and bookmarks"]) assert.ok(what.includes(w), w);
  });
});

describe("review before push's settings", () => {
  const cfg = {
    repos: {
      "/srv/projects/genie-local": { project: "genie-local", settings: { enabled: true } },
      "/srv/projects/genie-local/admin": { project: "genie-local", settings: { enabled: false } },
      "/srv/projects/genie-local-2": { project: "genie-local-2", settings: { enabled: true } },
      "/srv/projects/shop": { project: "shop", settings: { enabled: true } },
    },
  };
  it("counts the repos in the folder, not its neighbour's", () => {
    assert.equal(reviewReposIn(cfg, "/srv/projects/genie-local"), 2);
  });
  it("moves the repos at and below the folder, and their project, and nothing else", () => {
    const { config, moved } = moveReviewRepos(cfg, "/srv/projects/genie-local", "/srv/projects/spiridush-local", "genie-local", "spiridush-local");
    assert.equal(moved, 2);
    assert.deepEqual(Object.keys(config.repos).sort(), ["/srv/projects/genie-local-2", "/srv/projects/shop", "/srv/projects/spiridush-local", "/srv/projects/spiridush-local/admin"]);
    assert.equal(config.repos["/srv/projects/spiridush-local/admin"].project, "spiridush-local");
    assert.deepEqual(config.repos["/srv/projects/spiridush-local"].settings, { enabled: true });
    assert.equal(config.repos["/srv/projects/genie-local-2"].project, "genie-local-2");
    assert.ok(cfg.repos["/srv/projects/genie-local"], "the input is not changed");
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkRunCommand, hasRunEntry, MAX_COMMAND, proposeRunCommand, suggestPort } from "./app-command-core";

const RTS_SERVE = `const PORT = Number(process.env.PORT || 4173);
server.listen(PORT, '127.0.0.1', () => {});`;

describe("proposeRunCommand", () => {
  it("proposes node for a server at the top, with the default port it reads PORT with", () => {
    const p = proposeRunCommand({ files: ["README.md", "serve.mjs", "build.sh"], indexDirs: ["web"], texts: { "serve.mjs": RTS_SERVE } });
    assert.deepEqual(p, { command: "node serve.mjs", reason: "serve.mjs at the top of the folder", port: 4173, readsPort: true });
  });

  it("reads `?? 8080` and process.env['PORT'] too, and a fixed listen() when PORT isn't read", () => {
    assert.equal(proposeRunCommand({ files: ["server.js"], indexDirs: [], texts: { "server.js": "listen(process.env['PORT'] ?? '8080')" } })?.port, 8080);
    const fixed = proposeRunCommand({ files: ["server.mjs"], indexDirs: [], texts: { "server.mjs": "app.listen(3999)" } });
    assert.equal(fixed?.readsPort, false);
    assert.equal(fixed?.port, 3999);
    const none = proposeRunCommand({ files: ["server.mjs"], indexDirs: [], texts: {} });
    assert.deepEqual([none?.command, none?.port, none?.readsPort], ["node server.mjs", null, false]);
  });

  it("prefers serve.mjs over server.js, and a server over a static site", () => {
    assert.equal(proposeRunCommand({ files: ["server.js", "serve.mjs", "index.html"], indexDirs: [""], texts: {} })?.command, "node serve.mjs");
  });

  it("serves a static site with python's http.server on the loopback, from the top or a usual folder", () => {
    assert.deepEqual(proposeRunCommand({ files: ["index.html", "app.js"], indexDirs: [""], texts: {} }), {
      command: 'python3 -m http.server "$PORT" --bind 127.0.0.1',
      reason: "a static site: index.html",
      port: null,
      readsPort: true,
    });
    assert.equal(
      proposeRunCommand({ files: ["README.md"], indexDirs: ["web", "dist"], texts: {} })?.command,
      'python3 -m http.server "$PORT" --bind 127.0.0.1 --directory dist',
    );
  });

  it("proposes nothing with a package.json (its scripts run) or nothing obvious", () => {
    assert.equal(proposeRunCommand({ files: ["package.json", "server.js"], indexDirs: [""], texts: {} }), null);
    assert.equal(proposeRunCommand({ files: ["main.py", "start.sh", "Makefile"], indexDirs: [], texts: {} }), null);
  });
});

describe("hasRunEntry", () => {
  it("is a usual server name or an index.html at the top", () => {
    assert.equal(hasRunEntry(["serve.mjs"]), true);
    assert.equal(hasRunEntry(["index.html"]), true);
    assert.equal(hasRunEntry(["main.py", "server.ts", "notes.md"]), false);
  });
});

describe("checkRunCommand", () => {
  it("keeps one trimmed line", () => {
    assert.equal(checkRunCommand("  node serve.mjs  "), "node serve.mjs");
    assert.equal(checkRunCommand('python3 -m http.server "$PORT" --bind 127.0.0.1'), 'python3 -m http.server "$PORT" --bind 127.0.0.1');
  });

  it("refuses empty, too long, several lines, control characters, not text", () => {
    assert.throws(() => checkRunCommand("   "), /empty/);
    assert.throws(() => checkRunCommand("x".repeat(MAX_COMMAND + 1)), /longer/);
    assert.throws(() => checkRunCommand("node a.js\nrm -rf /"), /one line/);
    assert.throws(() => checkRunCommand("node a.js\u0000"), /one line/);
    assert.throws(() => checkRunCommand(42), /text/);
  });
});

describe("suggestPort", () => {
  const allowed = (p: number) => (p >= 3001 && p <= 9999 && p !== 3002 ? null : "no");
  it("takes the proposal's port when it's free and allowed, else the first free one from 4100", () => {
    assert.equal(suggestPort(4173, [4001, 3022], allowed), 4173);
    assert.equal(suggestPort(4173, [4173, 4100], allowed), 4101);
    assert.equal(suggestPort(80, [], allowed), 4100);
    assert.equal(suggestPort(null, [], allowed, 9990), 9990);
    assert.equal(suggestPort(null, [], () => "no"), null);
  });
});

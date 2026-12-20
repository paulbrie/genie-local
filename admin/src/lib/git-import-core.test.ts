import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkBranch, cloneArgs, explainGitError, listing, parseCloneProgress, parseRemote, remoteGitEnv, scrub } from "./git-import-core";

const TOKEN = "gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789"; // (token-shaped values are built in pieces at run time: none sits in the file)

describe("parseRemote", () => {
  it("takes https URLs as typed, credentials, query and trailing slashes out", () => {
    assert.deepEqual(parseRemote("https://github.com/octocat/Hello-World"), {
      url: "https://github.com/octocat/Hello-World",
      kind: "https",
      host: "github.com",
      token: null,
    });
    assert.equal(parseRemote(" https://gitlab.example.com:8443/g/sub/r.git/ ").url, "https://gitlab.example.com:8443/g/sub/r.git");
    assert.equal(parseRemote("https://host.example/r.git?x=1#y").url, "https://host.example/r.git");
  });
  it("takes ssh in both forms, kept as ssh", () => {
    assert.deepEqual(parseRemote("git@github.com:octocat/Hello-World.git"), {
      url: "git@github.com:octocat/Hello-World.git",
      kind: "ssh",
      host: "github.com",
      token: null,
    });
    assert.equal(parseRemote("ssh://git@gitlab.example.com:2222/group/repo.git").url, "ssh://git@gitlab.example.com:2222/group/repo.git");
    assert.equal(parseRemote("ssh://host.example/srv/git/repo.git").url, "ssh://host.example/srv/git/repo.git");
    assert.equal(parseRemote("deploy@host.example:/srv/git/repo.git").url, "deploy@host.example:/srv/git/repo.git");
  });
  it("takes owner/repo as GitHub", () => {
    assert.equal(parseRemote("octocat/Hello-World").url, "https://github.com/octocat/Hello-World.git");
  });
  it("refuses other transports, options and junk", () => {
    for (const bad of [
      "",
      "file:///etc/passwd",
      "/etc/passwd",
      "../other-project",
      "http://github.com/o/r",
      "git://github.com/o/r.git",
      "ext::sh -c touch% /tmp/x",
      "ext::sh",
      "fd::17",
      "--upload-pack=touch /tmp/x",
      "-oProxyCommand=x@host:r",
      "git@-oProxyCommand=x:r",
      "git@host:-r",
      "ssh://-oProxyCommand=touch/r",
      "ssh://u:pw@host/r.git",
      "ssh://host/",
      "https://github.com/",
      "https://github.com/o/r two",
      "https://git hub.com/o/r",
      "https://github.com/o/r\n--config=x",
      "ftp://host/r.git",
      "github.com:o/r",
    ])
      assert.throws(() => parseRemote(bad), Error, bad);
  });
  it("takes a token out of the URL, never leaving it there", () => {
    const r = parseRemote(`https://${TOKEN}@github.com/o/r`);
    assert.equal(r.token, TOKEN);
    assert.equal(r.url, "https://github.com/o/r.git");
    assert.ok(!r.url.includes(TOKEN));
    const p = parseRemote("https://me:" + "s3cret-pass@gitea.example/o/r.git");
    assert.equal(p.token, "s3cret-pass");
    assert.equal(p.url, "https://gitea.example/o/r.git");
    // a plain user name stays out, and isn't a token
    assert.deepEqual(parseRemote("https://me@github.com/o/r"), { url: "https://github.com/o/r", kind: "https", host: "github.com", token: null });
  });
  it("with a token: https, ssh turned into its https twin; a token typed wins over one in the URL", () => {
    const r = parseRemote("git@github.com:o/r.git", ` ${TOKEN} `);
    assert.deepEqual(r, { url: "https://github.com/o/r.git", kind: "https", host: "github.com", token: TOKEN });
    assert.equal(parseRemote("https://me:" + "old-one-xx@github.com/o/r", TOKEN).token, TOKEN);
    assert.throws(() => parseRemote("deploy@host.example:/srv/r.git", TOKEN), /https/);
    assert.throws(() => parseRemote("https://github.com/o/r", "two words"));
  });
});

describe("checkBranch", () => {
  it("takes ordinary names, and none for the default", () => {
    assert.equal(checkBranch(""), null);
    assert.equal(checkBranch("  "), null);
    assert.equal(checkBranch(undefined), null);
    assert.equal(checkBranch(" main "), "main");
    assert.equal(checkBranch("feature/new-ui_2"), "feature/new-ui_2");
    assert.equal(checkBranch("v1.2.3"), "v1.2.3");
  });
  it("refuses what git would, and options", () => {
    for (const bad of ["-b", "--upload-pack=x", "a b", "a..b", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "@", "a@{1}", "/a", "a/", "a//b", "a.", ".hidden", "a/.b", "x.lock", "a/b.lock/c", "a\tb", "x".repeat(201)])
      assert.throws(() => checkBranch(bad), Error, bad);
  });
});

describe("cloneArgs", () => {
  it("puts the URL and folder after --, no submodules, the branch as one argument", () => {
    assert.deepEqual(cloneArgs("https://h/o/r", null, "/p/.t"), ["clone", "--progress", "--no-recurse-submodules", "--", "https://h/o/r", "/p/.t"]);
    assert.deepEqual(cloneArgs("git@h:o/r", "dev", "/p/.t"), ["clone", "--progress", "--no-recurse-submodules", "--branch=dev", "--", "git@h:o/r", "/p/.t"]);
  });
});

describe("remoteGitEnv", () => {
  it("never prompts, allows https and ssh only, stops at the ceiling", () => {
    const env = remoteGitEnv({ url: "git@h:o/r", token: null }, "/opt/project/projects");
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(env.GIT_ASKPASS, "");
    assert.equal(env.GIT_SSH_COMMAND, "ssh -o BatchMode=yes");
    assert.equal(env.GIT_CEILING_DIRECTORIES, "/opt/project/projects");
    assert.equal(env.GIT_CONFIG_COUNT, "3");
    assert.deepEqual(
      [0, 1, 2].map((i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]),
      [["protocol.allow", "never"], ["protocol.https.allow", "always"], ["protocol.ssh.allow", "always"]],
    );
  });
  it("sends a token as a header for its host only, the box's credential helpers off", () => {
    const env = remoteGitEnv({ url: "https://github.com/o/r.git", token: TOKEN }, "/p");
    assert.equal(env.GIT_CONFIG_COUNT, "5");
    assert.equal(env.GIT_CONFIG_KEY_3, "credential.helper");
    assert.equal(env.GIT_CONFIG_VALUE_3, "");
    assert.equal(env.GIT_CONFIG_KEY_4, "http.https://github.com/.extraheader");
    assert.equal(env.GIT_CONFIG_VALUE_4, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
    // the token itself is in no variable as it is
    assert.ok(!Object.values(env).some((v) => v.includes(TOKEN)));
  });
});

describe("parseCloneProgress", () => {
  it("reads the last progress line, phase, percent and detail", () => {
    const out = "Cloning into '/p/.t'...\nremote: Enumerating objects: 1234, done.\nremote: Counting objects:  50% (617/1234)\rremote: Counting objects: 100% (1234/1234), done.\nReceiving objects:  45% (555/1234), 1.20 MiB | 2.40 MiB/s\r";
    assert.deepEqual(parseCloneProgress(out), { phase: "Receiving objects", percent: 45, detail: "1.20 MiB | 2.40 MiB/s", overall: 37 });
    assert.deepEqual(parseCloneProgress("Receiving objects: 100% (1234/1234), 5.00 MiB | 3.00 MiB/s, done.\n"), {
      phase: "Receiving objects",
      percent: 100,
      detail: "5.00 MiB | 3.00 MiB/s",
      overall: 80,
    });
    assert.deepEqual(parseCloneProgress("Resolving deltas:  50% (10/20)\r"), { phase: "Resolving deltas", percent: 50, detail: null, overall: 88 });
    assert.equal(parseCloneProgress("Updating files: 100% (5/5), done.\n")?.overall, 100);
    assert.deepEqual(parseCloneProgress("remote: Enumerating objects: 12, done.\n"), { phase: "Enumerating objects", percent: null, detail: null, overall: 0 });
  });
  it("is null before any progress", () => {
    assert.equal(parseCloneProgress("Cloning into '/p/.t'...\n"), null);
    assert.equal(parseCloneProgress(""), null);
  });
});

describe("scrub", () => {
  it("masks the token and any credentials in a URL", () => {
    assert.equal(scrub(`fatal: ${TOKEN} refused`, [TOKEN]), "fatal: *** refused");
    assert.equal(scrub("unable to access 'https://me:pw@host/r.git/'", []), "unable to access 'https://***@host/r.git/'");
  });
});

describe("explainGitError", () => {
  const https = { host: "github.com", kind: "https" as const, token: false };
  it("says an authentication failure plainly and where the credential goes", () => {
    const m = explainGitError("fatal: could not read Username for 'https://github.com': terminal prompts disabled\n", https);
    assert.match(m, /^Authentication failed/);
    assert.match(m, /Access token/);
    assert.match(explainGitError("remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/o/r.git/'", { ...https, token: true }), /^Authentication failed: github.com refused the access token/);
    assert.match(explainGitError("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", { ...https, kind: "ssh" }), /^Authentication failed: .*ssh key.*deploy key/);
  });
  it("tells a missing repository, branch, host and an unknown host key apart", () => {
    assert.match(explainGitError("remote: Repository not found.\nfatal: repository 'https://github.com/o/nope.git/' not found", https), /^No repository at that address/);
    assert.match(explainGitError("warning: Could not find remote branch nope to clone.\nfatal: Remote branch nope not found in upstream origin", { ...https, branch: "nope" }), /no branch nope/);
    assert.match(explainGitError("fatal: unable to access 'https://nohost.invalid/o/r/': Could not resolve host: nohost.invalid", { ...https, host: "nohost.invalid" }), /doesn't resolve/);
    assert.match(explainGitError("Host key verification failed.\nfatal: Could not read from remote repository.", { ...https, kind: "ssh" }), /ssh host key/);
  });
  it("otherwise gives git's own last words, not its progress", () => {
    assert.equal(explainGitError("Cloning into 'x'...\nReceiving objects:  10% (1/10)\rerror: something odd\nfatal: early EOF\n", https), "error: something odd fatal: early EOF");
  });
});

describe("listing", () => {
  it("lists folders with a slash, hidden ones too, and how many more", () => {
    assert.deepEqual(listing([{ name: "src", dir: true }, { name: ".env", dir: false }, { name: "README.md", dir: false }], 2), { entries: [".env", "README.md"], more: 1 });
  });
});

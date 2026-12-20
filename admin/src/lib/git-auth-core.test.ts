import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { authEnv, cleanToken, normalizeRemoteUrl, redactUrl, tokenHint, tokenInUrl, tokenUser } from "./git-auth-core";

describe("normalizeRemoteUrl", () => {
  it("takes owner/repo, ssh and https forms", () => {
    assert.equal(normalizeRemoteUrl("paulbrie/genie-local"), "https://github.com/paulbrie/genie-local.git");
    assert.equal(normalizeRemoteUrl("git@github.com:paulbrie/genie-local.git"), "https://github.com/paulbrie/genie-local.git");
    assert.equal(normalizeRemoteUrl("https://github.com/paulbrie/genie-local"), "https://github.com/paulbrie/genie-local.git");
    assert.equal(normalizeRemoteUrl(" https://github.com/paulbrie/genie-local.git/ "), "https://github.com/paulbrie/genie-local.git");
  });
  it("takes GitLab's forms: gitlab.com, self-hosted, nested groups, ssh with a port", () => {
    assert.equal(normalizeRemoteUrl("https://gitlab.com/group/sub/repo"), "https://gitlab.com/group/sub/repo.git");
    assert.equal(normalizeRemoteUrl("git@gitlab.com:group/sub/repo.git"), "https://gitlab.com/group/sub/repo.git");
    assert.equal(normalizeRemoteUrl("ssh://git@gitlab.example.com:2222/group/repo.git"), "https://gitlab.example.com/group/repo.git");
    assert.equal(normalizeRemoteUrl("https://gitlab.example.com:8443/g/r/"), "https://gitlab.example.com:8443/g/r.git");
    assert.equal(normalizeRemoteUrl("https://oauth2:" + "glpat-abcdefghijklmnopqrst@gitlab.com/g/r.git"), "https://gitlab.com/g/r.git");
  });
  it("drops credentials typed into the URL", () => {
    assert.equal(normalizeRemoteUrl("https://me:" + "ghp_secret@github.com/o/r.git"), "https://github.com/o/r.git");
  });
  it("refuses what isn't a repo over https", () => {
    assert.throws(() => normalizeRemoteUrl("http://github.com/o/r"));
    assert.throws(() => normalizeRemoteUrl("https://github.com/"));
    assert.throws(() => normalizeRemoteUrl("file:///etc/passwd"));
    assert.throws(() => normalizeRemoteUrl("ext::sh -c touch /tmp/x"));
    assert.throws(() => normalizeRemoteUrl(""));
  });
});

describe("tokens", () => {
  it("sends the token as a basic auth header for the remote's host only", () => {
    const env = authEnv("https://github.com/o/r.git", "ghp_abc");
    assert.equal(env.GIT_CONFIG_COUNT, "1");
    assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
    assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from("x-access-token:ghp_abc").toString("base64")}`);
  });
  it("names the user beside the token by host, and sends it for that host only", () => {
    assert.equal(tokenUser("github.com"), "x-access-token");
    assert.equal(tokenUser("gitlab.com"), "oauth2");
    assert.equal(tokenUser("gitlab.example.com"), "oauth2");
    assert.equal(tokenUser("bitbucket.org"), "x-token-auth");
    const env = authEnv("https://gitlab.example.com:8443/g/r.git", "glpat-x");
    assert.equal(env.GIT_CONFIG_KEY_0, "http.https://gitlab.example.com:8443/.extraheader");
    assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from("oauth2:glpat-x").toString("base64")}`);
  });
  it("finds a GitLab token written into a URL, and leaves a plain password", () => {
    const pat = "glpat-" + "a1".repeat(10);
    assert.equal(tokenInUrl(`https://oauth2:${pat}@gitlab.com/g/r.git`), pat);
    assert.equal(tokenInUrl(`https://gitlab+deploy-token-1:gldt-${"Z".repeat(20)}@gitlab.com/g/r.git`), `gldt-${"Z".repeat(20)}`);
    assert.equal(tokenInUrl("https://me:" + "hunter2@gitlab.com/g/r.git"), null);
  });
  it("finds a GitHub token written into a URL", () => {
    const fine = "github_pat_" + "A".repeat(82);
    assert.equal(tokenInUrl(`https://${fine}@github.com/o/r.git`), fine);
    assert.equal(tokenInUrl(`https://me:ghp_${"b".repeat(36)}@github.com/o/r.git`), `ghp_${"b".repeat(36)}`);
    assert.equal(tokenInUrl("https://github.com/o/r.git"), null);
    assert.equal(tokenInUrl("https://alice@github.com/o/r.git"), null);
    assert.equal(tokenInUrl("git@github.com:o/r.git"), null);
  });
  it("cleans and hints", () => {
    assert.equal(cleanToken("  ghp_abcd1234 \n"), "ghp_abcd1234");
    assert.throws(() => cleanToken("ghp abc"));
    assert.equal(tokenHint("ghp_abcd1234"), "1234");
    assert.equal(redactUrl("https://u:p@github.com/o/r.git"), "https://***@github.com/o/r.git");
  });
});

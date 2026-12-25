import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { publicHostsOf, requestHost, sameOriginHost } from "./request-host.mjs";

describe("requestHost", () => {
  it("is the Host header, lowercase, with its port when it has one", () => {
    assert.equal(requestHost("Box.Example.com"), "box.example.com");
    assert.equal(requestHost(" 127.0.0.1:3002 "), "127.0.0.1:3002");
    assert.equal(requestHost("[::1]:3002"), "[::1]:3002");
    assert.equal(requestHost(["box.example.com"]), "box.example.com");
  });

  it("is empty when there is none, or what's there isn't a host (a list, a path, a user)", () => {
    for (const v of [null, undefined, "", "box.example.com, evil.example", "evil.example/admin", "me@evil.example", "evil.example:", "a b", "box.example.com:123456"]) {
      assert.equal(requestHost(v), "", String(v));
    }
  });
});

describe("publicHostsOf", () => {
  it("reads APP_PUBLIC_HOSTS: commas, spaces, case", () => {
    assert.deepEqual(publicHostsOf({ APP_PUBLIC_HOSTS: " Box.Example.com, localhost:3000 ,," }), ["box.example.com", "localhost:3000"]);
    assert.deepEqual(publicHostsOf({}), []);
  });
});

describe("sameOriginHost", () => {
  const PUBLIC = ["box.example.com"];

  it("takes the origin of the host the request was sent to, and the public hosts", () => {
    assert.equal(sameOriginHost("https://box.example.com", "box.example.com", PUBLIC), true);
    assert.equal(sameOriginHost("https://box.example.com", "127.0.0.1:3002", PUBLIC), true); // the self-check, on the admin's port
    assert.equal(sameOriginHost("http://127.0.0.1:3002", "127.0.0.1:3002", PUBLIC), true); // a tunnel to the admin's port
    assert.equal(sameOriginHost("https://BOX.example.com:443", "x", PUBLIC), true); // the default port is no port
  });

  it("compares host and port exactly: another port on the public host is another site", () => {
    assert.equal(sameOriginHost("https://box.example.com:8443", "box.example.com", PUBLIC), false);
    assert.equal(sameOriginHost("http://box.example.com:3000", "box.example.com", PUBLIC), false);
    assert.equal(sameOriginHost("http://127.0.0.1:3000", "127.0.0.1:3002", PUBLIC), false);
    assert.equal(sameOriginHost("https://box.example.com:8443", "x", ["box.example.com:8443"]), true); // named with its port
  });

  it("refuses another site, a missing or opaque Origin, and an empty host on both sides", () => {
    assert.equal(sameOriginHost("https://evil.example", "box.example.com", PUBLIC), false);
    assert.equal(sameOriginHost("https://box.example.com.evil.example", "box.example.com", PUBLIC), false);
    assert.equal(sameOriginHost(null, "box.example.com", PUBLIC), false);
    assert.equal(sameOriginHost("null", "box.example.com", PUBLIC), false);
    assert.equal(sameOriginHost("file:///etc/passwd", null, PUBLIC), false);
    assert.equal(sameOriginHost("file:///etc/passwd", "", []), false);
  });
});

describe("originAllowed (origin.ts)", async () => {
  process.env.APP_PUBLIC_HOSTS = "box.example.com";
  const { originAllowed } = await import("./origin");
  const req = (headers: Record<string, string>) => new Request("http://127.0.0.1:3002/admin/api/x", { method: "POST", headers });

  it("never takes X-Forwarded-Host: a client's own can't make its Origin this admin's", () => {
    assert.equal(originAllowed(req({ origin: "https://evil.example", host: "box.example.com", "x-forwarded-host": "evil.example" })), false);
    assert.equal(originAllowed(req({ origin: "https://box.example.com", host: "box.example.com", "x-forwarded-host": "evil.example" })), true);
  });

  it("lets a request without Origin through (no ambient cookie risk), and checks the port", () => {
    assert.equal(originAllowed(req({ host: "box.example.com" })), true);
    assert.equal(originAllowed(req({ origin: "https://box.example.com:8443", host: "box.example.com" })), false);
  });
});

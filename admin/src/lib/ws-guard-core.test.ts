import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  guardAnswer, headEnd, headerValue, parseRequestHead, parseUpstream, pathOf, readAnswer, recentlySilent, stripTarget,
  upstreamHead,
} from "./ws-guard-core.mjs";

const HEAD = [
  "GET /projects/rts/ws?token=abc HTTP/1.1",
  "Host: 127.0.0.1:4173",
  "X-Real-IP: 1.2.3.4",
  "Upgrade: websocket",
  "Connection: upgrade",
  "Origin: http://127.0.0.1:4173",
  "X-Spiridus-Upstream: 4173 /projects/rts",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version: 13",
  "",
  "",
].join("\r\n");

describe("the request nginx sends", () => {
  it("ends at its blank line", () => {
    assert.equal(headEnd(Buffer.from(HEAD)), HEAD.length);
    assert.equal(headEnd(Buffer.from(HEAD.slice(0, -2))), -1);
  });

  it("is read as a request line and its headers", () => {
    const req = parseRequestHead(HEAD);
    assert.ok(req);
    assert.equal(req.method, "GET");
    assert.equal(req.target, "/projects/rts/ws?token=abc");
    assert.equal(req.version, "HTTP/1.1");
    assert.equal(headerValue(req.headers, "x-spiridus-upstream"), "4173 /projects/rts");
    assert.equal(headerValue(req.headers, "upgrade"), "websocket");
    assert.equal(headerValue(req.headers, "cookie"), null);
  });

  it("isn't taken when it isn't HTTP", () => {
    assert.equal(parseRequestHead("Unauthorized\r\n\r\n"), null);
    assert.equal(parseRequestHead("GET / HTTP/2\r\n\r\n"), null);
    assert.equal(parseRequestHead("GET / HTTP/1.1\r\nno colon here\r\n\r\n"), null);
  });

  it("names a loopback port, and a prefix to strip", () => {
    assert.deepEqual(parseUpstream("4011"), { port: 4011, strip: null });
    assert.deepEqual(parseUpstream("4173 /projects/rts"), { port: 4173, strip: "/projects/rts" });
    for (const bad of [null, "", "0", "70000", "40 11", "4011 projects", "4011 /projects/../etc", "4011 /p/", "4011 /p q", "x4011", "4011 /p;rm"]) {
      assert.equal(parseUpstream(bad), null, String(bad));
    }
  });

  it("loses the prefix as nginx's proxy_pass with a URI would", () => {
    assert.equal(stripTarget("/projects/rts/ws?x=1", "/projects/rts"), "/ws?x=1");
    assert.equal(stripTarget("/projects/rts/", "/projects/rts"), "/");
    assert.equal(stripTarget("/projects/rts", "/projects/rts"), "/");
    assert.equal(stripTarget("/projects/rts?x", "/projects/rts"), "/?x");
    assert.equal(stripTarget("/projects/rtsx/ws", "/projects/rts"), null);
    assert.equal(stripTarget("/other", "/projects/rts"), null);
    assert.equal(stripTarget("/projects/a/_next/hmr", null), "/projects/a/_next/hmr");
  });

  it("goes on as it came, less the guard's header", () => {
    const req = parseRequestHead(HEAD);
    assert.ok(req);
    const out = upstreamHead(req, "/ws?token=abc");
    assert.ok(out.startsWith("GET /ws?token=abc HTTP/1.1\r\nHost: 127.0.0.1:4173\r\n"));
    assert.ok(out.endsWith("Sec-WebSocket-Version: 13\r\n\r\n"));
    assert.ok(!/x-spiridus-upstream/i.test(out));
    assert.equal(out.split("\r\n").length, HEAD.split("\r\n").length - 1);
  });
});

describe("the app's answer", () => {
  const b = (s: string) => Buffer.from(s, "latin1");

  it("passes once its head is whole and HTTP", () => {
    const ok = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n";
    assert.deepEqual(readAnswer(b(ok)), { end: ok.length, status: 101 });
    assert.deepEqual(readAnswer(b(`${ok}\x81\x05hello`)), { end: ok.length, status: 101 });
    assert.deepEqual(readAnswer(b("HTTP/1.1 403\r\n\r\n")), { end: 16, status: 403 });
    assert.deepEqual(readAnswer(b("HTTP/1.0 404 Not Found\r\nContent-Length: 0\r\n\r\n")), { end: 45, status: 404 });
  });

  it("waits while it's coming", () => {
    for (const part of ["", "H", "HTTP/1", "HTTP/1.1 101 Switching", "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"]) {
      assert.equal(readAnswer(b(part)), "more", JSON.stringify(part));
    }
  });

  it("isn't HTTP when it's Next's raw refusal or anything else", () => {
    for (const bad of ["Unauthorized", "U", "HTTP/2 200\r\n\r\n", "HTTP/1.1 OK\r\n\r\n", "HTTP/1.1 1011 x\r\n\r\n", "\r\n"]) {
      assert.equal(readAnswer(b(bad)), "not-http", JSON.stringify(bad));
    }
  });

  it("is too big past 64 KB", () => {
    assert.equal(readAnswer(b(`HTTP/1.1 200 OK\r\nX: ${"a".repeat(70 * 1024)}`)), "too-big");
  });
});

describe("the guard's own answer", () => {
  it("is a whole HTTP response that closes", () => {
    const text = guardAnswer(504, "no answer").toString("latin1");
    assert.ok(text.startsWith("HTTP/1.1 504 Gateway Timeout\r\n"));
    assert.match(text, /\r\nContent-Length: 9\r\n/);
    assert.match(text, /\r\nConnection: close\r\n/);
    assert.ok(text.endsWith("\r\n\r\nno answer"));
    assert.deepEqual(readAnswer(guardAnswer(502, "x")), { end: guardAnswer(502, "x").length - 1, status: 502 });
  });

  it("counts the body in bytes", () => {
    assert.match(guardAnswer(502, "é").toString("latin1"), /Content-Length: 2\r\n/);
  });
});

describe("a path that went unanswered", () => {
  it("is answered at once for a while, then asked again", () => {
    const silent = new Map<string, number>();
    assert.equal(recentlySilent(silent, "4011 /x", 1000, 20_000), false);
    silent.set("4011 /x", 1000);
    assert.equal(recentlySilent(silent, "4011 /x", 5000, 20_000), true);
    assert.equal(recentlySilent(silent, "4011 /y", 5000, 20_000), false);
    assert.equal(recentlySilent(silent, "4011 /x", 21_000, 20_000), false);
    assert.equal(silent.has("4011 /x"), false);
  });

  it("never, when the memory is off", () => {
    const silent = new Map([["4011 /x", 1000]]);
    assert.equal(recentlySilent(silent, "4011 /x", 1001, 0), false);
  });

  it("is known by its path, never its query", () => {
    assert.equal(pathOf("/_next/hmr?token=secret"), "/_next/hmr");
    assert.equal(pathOf("/ws"), "/ws");
  });
});

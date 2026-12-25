/**
 * The session cookie off /projects (the audit of 2026-12-24): where a sign-in puts the session and the projects'
 * gate, what a sign-out clears, when the proxy sets them again, and the gate token, which is never a session.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  appendCookies, GATE_COOKIE, GATE_PATH, gatePaths, refreshesCookies, secondsLeft, serializeCookie, SESSION_COOKIE_NAME,
  sessionPaths, signInCookies, signOutCookies,
} from "./session-cookies";
import {
  createGateToken, createSessionToken, gateFits, readGateToken, readSessionToken, signedInCookies, signedOutCookies, verifyGateToken,
  verifySessionToken,
} from "./session";

process.env.APP_ENC_KEY = Buffer.alloc(32, 7).toString("base64");

/** A Set-Cookie value's name, value, path and max-age. */
function parse(c: string) {
  const [pair, ...attrs] = c.split("; ");
  const eq = pair.indexOf("=");
  const attr = (k: string) => attrs.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
  return { name: pair.slice(0, eq), value: decodeURIComponent(pair.slice(eq + 1)), path: attr("Path")!, maxAge: Number(attr("Max-Age")), attrs };
}

/** RFC 6265 §5.1.4: whether a browser sends a cookie of `cookiePath` with a request to `requestPath`. */
function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

/** The cookies a browser holding these Set-Cookie values sends to `requestPath` (live ones only). */
function sentTo(cookies: string[], requestPath: string) {
  return cookies.map(parse).filter((c) => c.maxAge > 0 && pathMatches(c.path, requestPath));
}

describe("where the cookies go", () => {
  const signIn = (basePath: string) => signInCookies({ session: "S", gate: "G", maxAge: 3600, secure: true, basePath });

  it("the session on the admin's surfaces, this instance's first, never on /projects", () => {
    assert.deepEqual(sessionPaths("/admin"), ["/admin", "/admin-dev", "/vscode"]);
    assert.deepEqual(sessionPaths("/admin-dev"), ["/admin-dev", "/admin", "/vscode"]);
    assert.deepEqual(sessionPaths("/admin/"), ["/admin", "/admin-dev", "/vscode"]);
    assert.deepEqual(sessionPaths("/portal"), ["/portal", "/admin", "/admin-dev", "/vscode"]);
    // an own base path that isn't one safe segment fails loudly (it would set no cookie there: a login loop)
    for (const bad of ["", "/", "/a;b", "/a/b", "admin"]) {
      assert.throws(() => sessionPaths(bad), /APP_BASE_PATH.*single path segment/, JSON.stringify(bad));
      assert.throws(() => signInCookies({ session: "S", gate: "G", maxAge: 1, secure: true, basePath: bad }), /single path segment/);
      assert.throws(() => signOutCookies({ secure: true, basePath: bad }), /single path segment/);
      assert.throws(() => gatePaths(bad), /single path segment/);
    }
    const cookies = signIn("/admin");
    // the scripts that sign in with the password take the first Set-Cookie
    assert.deepEqual(parse(cookies[0]), { ...parse(cookies[0]), name: SESSION_COOKIE_NAME, value: "S", path: "/admin" });
    for (const path of ["/admin", "/admin/", "/admin/pty", "/admin/api/authcheck", "/admin-dev/boards-ws", "/vscode/", "/vscode/static/x.js"]) {
      assert.deepEqual(sentTo(cookies, path).filter((c) => c.name === SESSION_COOKIE_NAME).map((c) => c.value), ["S"], path);
    }
    for (const path of ["/projects/garden/", "/projects/rts/x", "/projects", "/", "/adminx", "/__spiridus/app-auth"]) {
      assert.ok(!sentTo(cookies, path).some((c) => c.name === SESSION_COOKIE_NAME), path);
    }
  });

  it("the session of before (Path=/) cleared at each sign-in", () => {
    const old = signIn("/admin").map(parse).filter((c) => c.name === SESSION_COOKIE_NAME && c.path === "/");
    assert.deepEqual(old.map((c) => [c.value, c.maxAge]), [["", 0]]);
  });

  it("the gate on /projects, and on this instance's base path for its proxy; never the admin's other surfaces", () => {
    assert.deepEqual(gatePaths("/admin"), [GATE_PATH, "/admin"]);
    assert.deepEqual(gatePaths("/admin-dev"), [GATE_PATH, "/admin-dev"]);
    const cookies = signIn("/admin");
    for (const path of ["/projects/garden/", "/projects/rts/x", "/admin/", "/admin/api/run-status"]) {
      assert.deepEqual(sentTo(cookies, path).filter((c) => c.name === GATE_COOKIE).map((c) => c.value), ["G"], path);
    }
    for (const path of ["/vscode/", "/admin-dev/", "/", "/projectsx/a"]) assert.ok(!sentTo(cookies, path).some((c) => c.name === GATE_COOKIE), path);
  });

  it("httpOnly, SameSite=Lax, Secure on https, for the session's time left", () => {
    for (const c of signIn("/admin").map(parse)) {
      assert.ok(c.attrs.includes("HttpOnly") && c.attrs.includes("SameSite=Lax") && c.attrs.includes("Secure"), c.name);
      if (c.value) assert.equal(c.maxAge, 3600);
    }
    assert.ok(!serializeCookie("x", "y", { path: "/admin", maxAge: 1, secure: false }).includes("Secure"));
    assert.equal(serializeCookie("x", "a b;c", { path: "/admin", maxAge: -5, secure: false }), "x=a%20b%3Bc; Path=/admin; Max-Age=0; HttpOnly; SameSite=Lax");
    assert.equal(secondsLeft(10_500, 0), 10);
    assert.equal(secondsLeft(0, 10_000), 0);
  });

  it("a sign-out clears the session and the gate everywhere either instance put them", () => {
    const out = signOutCookies({ secure: true, basePath: "/admin-dev" }).map(parse);
    assert.ok(out.every((c) => c.value === "" && c.maxAge === 0));
    const at = (name: string) => out.filter((c) => c.name === name).map((c) => c.path).sort();
    assert.deepEqual(at(SESSION_COOKIE_NAME), ["/", "/admin", "/admin-dev", "/vscode"]);
    assert.deepEqual(at(GATE_COOKIE), ["/admin", "/admin-dev", "/projects", "/vscode"]);
  });

  it("appends each as a Set-Cookie header of its own", () => {
    const h = new Headers({ "Set-Cookie": "other=1; Path=/" });
    appendCookies(h, signIn("/admin"));
    assert.equal(h.getSetCookie().length, 1 + signIn("/admin").length);
    assert.equal(h.getSetCookie()[0], "other=1; Path=/");
  });

  it("the proxy sets them again on a GET or HEAD only, never on nginx's checks", () => {
    for (const [path, method] of [["/", "GET"], ["/api/run-status", "get"], ["/projects/x", "HEAD"]]) assert.equal(refreshesCookies(path, method), true, path);
    for (const [path, method] of [["/", "POST"], ["/api/login", "POST"], ["/api/authcheck", "GET"], ["/api/authcheck/projects", "GET"], ["/x", "OPTIONS"]]) {
      assert.equal(refreshesCookies(path, method), false, `${method} ${path}`);
    }
    assert.equal(refreshesCookies("/api/authcheckx", "GET"), true);
  });
});

describe("the gate token", () => {
  it("is never a session, and a session is never a gate", async () => {
    const token = await createSessionToken(3600, "admin");
    const session = (await readSessionToken(token))!;
    const gate = await createGateToken(session);
    assert.equal(await readSessionToken(gate), null);
    assert.equal(await verifySessionToken(gate), false);
    assert.equal(await readGateToken(token), null);
    assert.equal(await verifyGateToken(token), false);
    assert.deepEqual(await readGateToken(gate), { sub: "admin", exp: session.exp, use: "projects" });
    assert.equal(await verifyGateToken(gate), true);
  });

  it("refuses one tampered with, expired, or signed under another key", async () => {
    const session = { sub: "user:a@x.test", exp: Date.now() + 60_000 };
    const gate = await createGateToken(session);
    const [body, sig] = gate.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "admin", exp: session.exp, use: "projects" })).toString("base64url");
    assert.equal(await readGateToken(`${forged}.${sig}`), null);
    assert.equal(await readGateToken(`${body}.${sig.slice(0, -2)}AA`), null);
    assert.equal(await readGateToken(`${body}`), null);
    assert.equal(await readGateToken(await createGateToken({ sub: "admin", exp: Date.now() - 1 })), null);
    const key = process.env.APP_ENC_KEY;
    process.env.APP_ENC_KEY = Buffer.alloc(32, 8).toString("base64");
    try {
      assert.equal(await readGateToken(gate), null);
    } finally {
      process.env.APP_ENC_KEY = key;
    }
    assert.deepEqual(await readGateToken(gate), { ...session, use: "projects" });
  });

  it("fits its session only: the same person and the same end", async () => {
    const session = { sub: "admin", exp: Date.now() + 60_000 };
    const gate = (await readGateToken(await createGateToken(session)))!;
    assert.equal(gateFits(gate, session), true);
    assert.equal(gateFits(gate, { ...session, exp: session.exp + 1 }), false);
    assert.equal(gateFits(gate, { ...session, sub: "user:a@x.test" }), false);
    assert.equal(gateFits(null, session), false);
    assert.equal(gateFits(gate, null), false);
  });

  it("signs in with the token's own session and gate, none for a token that isn't one", async () => {
    const token = await createSessionToken(3600, "admin");
    const cookies = (await signedInCookies(token, true)).map(parse);
    assert.deepEqual(cookies.filter((c) => c.name === SESSION_COOKIE_NAME && c.value).map((c) => [c.path, c.value]), [["/admin", token], ["/admin-dev", token], ["/vscode", token]]);
    const gates = cookies.filter((c) => c.name === GATE_COOKIE);
    assert.deepEqual(gates.map((c) => c.path), ["/projects", "/admin"]);
    assert.equal(await verifyGateToken(gates[0].value), true);
    assert.ok(cookies.every((c) => !c.value || (c.maxAge > 3590 && c.maxAge <= 3600)));
    assert.deepEqual(await signedInCookies("nope", true), []);
    assert.deepEqual(await signedInCookies(gates[0].value, true), []);
    assert.equal(signedOutCookies(false).length, signOutCookies({ secure: false, basePath: "/admin" }).length);
  });
});

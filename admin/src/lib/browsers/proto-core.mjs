// The Remote Control protocol's version (docs/remote-control-protocol.md, "Versions"): the `proto` a client says it
// speaks in its claim or hello, what the hub answers in its paired and welcome frames, how a client too old for this
// hub is refused, and what the Remote Control page says of it. Plain Node ESM, so the hub (server/browser-bridge.mjs)
// and the page (browsers-panel.tsx) share it.

/** The protocol this hub speaks. Up only for a change an older client would misread (the doc's rule). */
export const PROTO = 1;
/** The oldest protocol still served. 1: every app and extension ever installed is served. Raising it is the owner's call. */
export const MIN_PROTO = 1;
/** The close code for a client older than the minimum (as HTTP's 426 Upgrade Required). Never 4401: that one makes both clients forget their pairing. */
export const TOO_OLD = 4426;
/** The highest protocol number taken from a client. */
const MAX_PROTO = 999;
/** A WebSocket close frame's reason holds at most this many bytes. */
export const CLOSE_REASON_BYTES = 123;

/** The protocol a claim or hello says it speaks: an integer from 1 to 999; absent (every client before the field) or anything else, 1. */
export function protoOf(msg) {
  const p = msg && typeof msg === "object" ? msg.proto : undefined;
  return Number.isInteger(p) && p >= 1 && p <= MAX_PROTO ? p : 1;
}

/**
 * The minimum in force: MIN_PROTO, or REMOTE_CONTROL_TEST_MIN_PROTO (an integer, 1 to 999) on an instance not in
 * production, so a test can see the refusal. In production that variable is ignored.
 */
export function minProtoOf(env) {
  const raw = env?.REMOTE_CONTROL_TEST_MIN_PROTO;
  if (env?.NODE_ENV === "production" || raw === undefined || raw === "") return MIN_PROTO;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_PROTO ? n : MIN_PROTO;
}

/** What a client says of itself in its claim or hello, kept small (`browser_links.info`), with the protocol it spoke. */
export function linkInfo(msg) {
  const v = msg && typeof msg === "object" ? msg.info : undefined;
  const o = v && typeof v === "object" ? v : {};
  const str = (x, n = 300) => (typeof x === "string" ? x.slice(0, n) : undefined);
  return {
    userAgent: str(o.userAgent),
    platform: str(o.platform, 60),
    version: str(o.version, 30),
    // Spiridush Desktop says these instead of a user agent
    os: str(o.os, 80),
    hostname: str(o.hostname, 120),
    user: str(o.user, 80),
    proto: protoOf(msg),
  };
}

/** What the hub's paired and welcome frames add: the protocol it speaks and the oldest it serves (old clients ignore both). */
export function protocolFields(minProto) {
  return { proto: PROTO, minProto };
}

/**
 * Null when a client of this kind speaking `proto` is served; else how it is refused: close code 4426, the reason
 * (the `refused` frame's and the close frame's, under 123 bytes) and the `refused` frame's other fields.
 */
export function tooOld(kind, proto, minProto) {
  if (proto >= minProto) return null;
  const reason =
    kind === "desktop"
      ? "Spiridush Desktop is too old for this server: install the new one (Remote Control page); it keeps its pairing"
      : "Spiridush Bridge is too old for this server: download it again (Remote Control page); it keeps its pairing";
  return { code: TOO_OLD, reason, frame: { code: TOO_OLD, proto: PROTO, minProto } };
}

/** A pairing's app and protocol, short, for its row: "app 0.3.0 · protocol 1", "extension 0.2.1 · protocol 1". */
export function versionLine(kind, version, proto) {
  const p = Number.isInteger(proto) && proto >= 1 ? proto : 1;
  const what = kind === "desktop" ? "app" : "extension";
  return [typeof version === "string" && version ? `${what} ${version}` : null, `protocol ${p}`].filter(Boolean).join(" · ");
}

/**
 * What the Remote Control page says of a pairing's protocol, given the hub's (`{proto, minProto}`, null when the hub
 * isn't there): "outdated" when the hub refuses it (it speaks less than the minimum: it must be updated, its pairing
 * is kept), "older" when it is served but the hub speaks a newer one, else null.
 */
export function protoNotice(kind, version, proto, protocol) {
  if (!protocol) return null;
  const p = Number.isInteger(proto) && proto >= 1 ? proto : 1;
  const desktop = kind === "desktop";
  const copy = typeof version === "string" && version ? `version ${version}` : "this copy";
  if (p < protocol.minProto) {
    return {
      level: "outdated",
      title: desktop ? "Update Spiridush Desktop" : "Update the Spiridush Bridge extension",
      text: desktop
        ? `Its ${copy} speaks protocol ${p} and this server needs ${protocol.minProto} or later, so it is refused. Install the new one: it keeps its pairing and reconnects by itself.`
        : `Its ${copy} speaks protocol ${p} and this server needs ${protocol.minProto} or later, so it is refused. Download it again, unzip it over the old folder and reload it in chrome://extensions: it keeps its pairing.`,
    };
  }
  if (p < protocol.proto) {
    return {
      level: "older",
      title: desktop ? "A newer Spiridush Desktop is available" : "A newer extension is available",
      text: `Its ${copy} speaks protocol ${p}; this server speaks ${protocol.proto}. It still works.`,
    };
  }
  return null;
}

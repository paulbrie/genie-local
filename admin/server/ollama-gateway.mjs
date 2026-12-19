/**
 * The server's own Ollama, served by a paired computer: an HTTP listener on this box's loopback, port 11434
 * (Ollama's default), that relays every call through the browser hub to the Spiridush Desktop marked "Serve as
 * this server's Ollama" (browser_links.serves_ollama; with none marked, the only connected computer sharing its
 * models). Anything on the box that speaks Ollama (an agent's curl, the ollama CLI, an app's ollama client with
 * its default host, a container with host networking) then uses that computer's models with no configuration,
 * and no key: loopback is the box itself, as trusted as the agents' key in its environment. The app relays only
 * the calls that list, describe and answer (Spiridush Desktop's models.rs: pull, create, copy and delete are refused
 * there), and the answer streams as the model writes it. With no computer to serve, a 503 says why.
 *
 * OLLAMA_GATEWAY: "host:port" to listen elsewhere, "off" for none; default 127.0.0.1:11434.
 */
import http from "node:http";
import os from "node:os";
import pg from "pg";

const MAX_BODY = 32 * 1024 * 1024;
/** The app answers within this of its last piece (the hub renews it at each piece). */
const QUIET_MS = 180_000;
/** The serves_ollama mark is read again after this. */
const MARK_TTL_MS = 5_000;

let pool;
const db = () => (pool ??= new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 }));

let mark = { at: 0, row: null };
async function marked() {
  if (Date.now() - mark.at < MARK_TTL_MS) return mark.row;
  try {
    const r = await db().query("select id, name from browser_links where serves_ollama and revoked_at is null limit 1");
    mark = { at: Date.now(), row: r.rows[0] ?? null };
  } catch {
    mark = { at: Date.now(), row: mark.row };
  }
  return mark.row;
}

/**
 * The computer to relay to: the marked one when it's connected with its models shared, else the only connected
 * computer sharing them. Otherwise `{ error }` saying what's missing.
 */
export async function pickComputer(hub, row) {
  const live = hub.connected().filter((b) => b.kind === "desktop");
  const shares = (b) => !!b.state?.allow?.models;
  if (row) {
    const b = live.find((x) => x.id === row.id);
    if (!b) return { error: `${row.name} serves this server's Ollama but isn't connected (asleep, or Spiridush Desktop quit)` };
    if (!shares(b)) return { error: `${row.name} serves this server's Ollama but its owner switched the local models off` };
    return { id: b.id, name: b.name };
  }
  const sharing = live.filter(shares);
  if (sharing.length === 1) return { id: sharing[0].id, name: sharing[0].name };
  if (!sharing.length) return { error: "no paired computer shares its local models: pair Spiridush Desktop with Ollama allowed, and mark it as this server's Ollama on Remote Control" };
  return { error: `${sharing.length} computers share their models (${sharing.map((b) => b.name).join(", ")}): mark one as this server's Ollama on Remote Control` };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("the body passed 32 MB"));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

const fail = (res, status, error) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error }));
};

async function handle(hub, req, res) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const target = await pickComputer(hub, await marked());
  if (target.error) return fail(res, 503, target.error);
  let body;
  if (req.method === "POST") {
    let text;
    try {
      text = await readBody(req);
    } catch (e) {
      return fail(res, 413, e.message);
    }
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        return fail(res, 400, "the body must be JSON");
      }
    }
  }
  const by = String(req.headers["x-spiridush-by"] ?? "").slice(0, 60) || `an app on ${os.hostname()}`;
  let headed = false;
  try {
    await hub.command(target.id, "ollama", { method: req.method, path: url.pathname + url.search, body, by }, QUIET_MS, (c) => {
      if (c.head && !headed) {
        headed = true;
        res.writeHead(c.head.status, { "content-type": c.head.contentType, "cache-control": "no-store", "x-spiridush-computer": target.name });
        res.flushHeaders?.();
      } else if (c.data !== undefined && headed) {
        res.write(c.data);
      }
    });
    if (!headed) return fail(res, 502, "the computer answered without a body");
    res.end();
  } catch (e) {
    if (!headed) return fail(res, 502, e instanceof Error ? e.message : String(e));
    res.destroy();
  }
}

/** Listen, unless OLLAMA_GATEWAY says "off". Never fatal: a busy port is logged and the admin runs on. */
export function startOllamaGateway() {
  const spec = (process.env.OLLAMA_GATEWAY ?? "127.0.0.1:11434").trim();
  if (spec === "off" || spec === "0") return null;
  const at = spec.lastIndexOf(":");
  const host = at > 0 ? spec.slice(0, at) : "127.0.0.1";
  const port = Number(at > 0 ? spec.slice(at + 1) : spec) || 11434;
  const hub = globalThis.__browserBridge;
  if (!hub) return null;
  const server = http.createServer((req, res) => {
    handle(hub, req, res).catch((e) => fail(res, 500, e instanceof Error ? e.message : String(e)));
  });
  server.on("error", (e) => console.error(`> ollama gateway: can't listen on ${host}:${port} (${e.code ?? e.message}): the server's Ollama is off`));
  server.listen(port, host, () => console.log(`> ollama gateway on ${host}:${port}: a paired computer's local models, for this box`));
  return server;
}

/** Where the gateway listens, for the page that says so ("" when off). */
export function ollamaGatewayAddress() {
  const spec = (process.env.OLLAMA_GATEWAY ?? "127.0.0.1:11434").trim();
  return spec === "off" || spec === "0" ? "" : spec;
}

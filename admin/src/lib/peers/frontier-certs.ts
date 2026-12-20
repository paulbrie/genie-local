// The frontier bridge's certificates (frontier-admin.test.ts): what the Frontier page shows of them, checks before it
// replaces one, generates where a server has none, and a worker's certificate signed from its request. Three, as
// files in the bridge's folder (FRONTIER_BRIDGE_DIR, else ~/.config/frontier-bridge), each with its private key beside
// it, 0600:
//   the workers' CA        server-ca.pem / .key           signs each worker's certificate; the bridge trusts it
//   the coordinator CA     coordinator-ca.pem / .key      signs the bridge's certificate; each worker trusts it
//   the bridge's own       bridge-client.pem / .key       what the bridge shows the workers (mutual TLS)
// (inventory.json's "ca", "cert" and "key" name the first and the last; the page writes them there.) A private key is
// read here only to check it matches its certificate and to sign with it: it never leaves this file's functions, never
// reaches a log, an answer or the browser. Node can read and check certificates but not issue them, and the repo has
// no library that does, so issuing shells out to `openssl` (execFile, fixed arguments: only our own file names and
// fixed words; whatever came from the page or a worker goes in files, never on the command line).

import { execFile } from "node:child_process";
import { constants as FS, promises as fs } from "node:fs";
import { createPrivateKey, randomBytes, X509Certificate, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import type { FrontierConfig, FrontierServer } from "./frontier-core";

const run = promisify(execFile);

export type CertKind = "workersCa" | "coordinatorCa" | "client";
export const CERT_KINDS: readonly CertKind[] = ["workersCa", "coordinatorCa", "client"];

/** Their files' names in the bridge's folder. */
export const CERT_FILES: Record<CertKind, { cert: string; key: string }> = {
  workersCa: { cert: "server-ca.pem", key: "server-ca.key" },
  coordinatorCa: { cert: "coordinator-ca.pem", key: "coordinator-ca.key" },
  client: { cert: "bridge-client.pem", key: "bridge-client.key" },
};

export const CERT_LABEL: Record<CertKind, string> = {
  workersCa: "Workers' CA",
  coordinatorCa: "Coordinator CA",
  client: "Bridge certificate",
};

/** Under this many days to its end, a certificate is flagged. */
export const EXPIRY_WARN_DAYS = 30;
/** how long what's generated here lasts */
export const VALID_DAYS = { ca: 1825, leaf: 825 } as const;
const PEM_MAX = 64 * 1024;

/** Where each one is: the CA and the bridge's certificate as inventory.json names them, else the folder's own names. */
export function certPaths(dir: string, config: Pick<FrontierConfig, "cert" | "key" | "ca"> | null): Record<CertKind, { cert: string; key: string }> {
  const at = (f: string) => path.join(dir, f);
  return {
    workersCa: { cert: config?.ca ?? at(CERT_FILES.workersCa.cert), key: at(CERT_FILES.workersCa.key) },
    coordinatorCa: { cert: at(CERT_FILES.coordinatorCa.cert), key: at(CERT_FILES.coordinatorCa.key) },
    client: { cert: config?.cert ?? at(CERT_FILES.client.cert), key: config?.key ?? at(CERT_FILES.client.key) },
  };
}

// ─── Reading ────────────────────────────────────────────────────────────────

const BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----\r?\n[\s\S]*?\r?\n-----END \1-----/g;

/** The PEM blocks in a text: their kind ("CERTIFICATE", "PRIVATE KEY", …) and text. */
export function pemBlocks(text: string): { kind: string; pem: string }[] {
  return [...text.matchAll(BLOCK)].map((m) => ({ kind: m[1], pem: `${m[0].replace(/\r\n/g, "\n")}\n` }));
}

const isKeyBlock = (kind: string) => /PRIVATE KEY$/.test(kind);

/** A certificate's subject or issuer on one line. */
const oneLine = (dn: string) => dn.split("\n").filter(Boolean).join(", ");

/** "AB:CD:…" for the SHA-256 of the certificate. */
const fingerprintOf = (c: X509Certificate) => c.fingerprint256;

export type CertSummary = {
  subject: string;
  issuer: string;
  fingerprint: string;
  notBefore: string;
  notAfter: string;
  daysLeft: number;
  expiry: "ok" | "soon" | "expired";
  isCa: boolean;
  /** the certificate itself (public), for copying */
  pem: string;
};

/** What the page shows of a certificate. */
export function summarize(c: X509Certificate, now: Date): CertSummary {
  const end = new Date(c.validTo);
  const daysLeft = Math.floor((end.getTime() - now.getTime()) / 86_400_000);
  return {
    subject: oneLine(c.subject),
    issuer: oneLine(c.issuer),
    fingerprint: fingerprintOf(c),
    notBefore: new Date(c.validFrom).toISOString(),
    notAfter: end.toISOString(),
    daysLeft,
    expiry: end.getTime() <= now.getTime() ? "expired" : daysLeft < EXPIRY_WARN_DAYS ? "soon" : "ok",
    isCa: c.ca,
    pem: c.toString(),
  };
}

/** A PEM private key, or null when it can't be read as one (an encrypted key included): never a word of its content. */
function keyOf(text: string): KeyObject | null {
  try {
    const k = createPrivateKey({ key: text, format: "pem" });
    return k.type === "private" ? k : null;
  } catch {
    return null;
  }
}

/** a file's text, or null when there is none (or it can't be read) */
async function textOf(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

export type CertState = {
  kind: CertKind;
  label: string;
  /** where it is (the server's admin sees it; an outside agent never does) */
  file: string;
  present: boolean;
  /** present, but not a certificate this can read */
  error: string | null;
  summary: CertSummary | null;
  keyPresent: boolean;
  /** its key matches it (null: no key, or no certificate) */
  keyMatches: boolean | null;
  /** the bridge's certificate: signed by this server's coordinator CA (null: one of them missing) */
  signedByCoordinator: boolean | null;
  /** the workers' CA: whether it signed the workers' certificates is the workers' check (Pool → Check) */
};

/** The three as they are on disk now. Keys are read to check they match, and nothing of them is returned. */
export async function certStates(dir: string, config: Pick<FrontierConfig, "cert" | "key" | "ca"> | null, now = new Date()): Promise<CertState[]> {
  const paths = certPaths(dir, config);
  const certs = new Map<CertKind, X509Certificate>();
  const out: CertState[] = [];
  for (const kind of CERT_KINDS) {
    const p = paths[kind];
    const [certText, keyText] = await Promise.all([textOf(p.cert), textOf(p.key)]);
    let summary: CertSummary | null = null;
    let error: string | null = null;
    let cert: X509Certificate | null = null;
    if (certText !== null) {
      const block = pemBlocks(certText).find((b) => b.kind === "CERTIFICATE");
      try {
        if (!block) throw new Error();
        cert = new X509Certificate(block.pem);
        summary = summarize(cert, now);
        certs.set(kind, cert);
      } catch {
        error = "The file isn't a certificate this server can read.";
      }
    }
    const key = keyText !== null ? keyOf(keyText) : null;
    out.push({
      kind,
      label: CERT_LABEL[kind],
      file: p.cert,
      present: certText !== null,
      error,
      summary,
      keyPresent: keyText !== null,
      keyMatches: cert && keyText !== null ? !!key && cert.checkPrivateKey(key) : null,
      signedByCoordinator: null,
    });
  }
  const client = certs.get("client");
  const coord = certs.get("coordinatorCa");
  const c = out.find((s) => s.kind === "client")!;
  if (client && coord) c.signedByCoordinator = client.checkIssued(coord) && client.verify(coord.publicKey);
  return out;
}

// ─── Checking a replacement ─────────────────────────────────────────────────

export type Checked = { cert: string; key: string | null; summary: CertSummary; warnings: string[] };

/**
 * A certificate (and its key) pasted or uploaded to replace one, checked: it reads, isn't expired, is a CA for the two
 * CAs and isn't one for the bridge's, the bridge's allows client use, the key (required for the bridge's, optional for
 * a CA: without it nothing can be signed here) reads, unencrypted, and matches. A warning, not a refusal: the bridge's
 * certificate not signed by this server's coordinator CA (the workers may trust another), a certificate not valid yet.
 * Errors never quote the text.
 */
export function checkReplacement(kind: CertKind, certText: string, keyText: string | null, now = new Date(), coordinatorPem: string | null = null): Checked | { error: string } {
  if (certText.length > PEM_MAX || (keyText?.length ?? 0) > PEM_MAX) return { error: "That's longer than a certificate and a key are (64 KB at most)." };
  const certBlocks = pemBlocks(certText);
  if (certBlocks.some((b) => isKeyBlock(b.kind))) return { error: "The certificate field holds a private key: put the key in its own field." };
  const leafBlock = certBlocks.find((b) => b.kind === "CERTIFICATE");
  if (!leafBlock) return { error: "No certificate there: paste a PEM block that starts with -----BEGIN CERTIFICATE-----." };
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(leafBlock.pem);
  } catch {
    return { error: "That certificate can't be read." };
  }
  const summary = summarize(leaf, now);
  if (summary.expiry === "expired") return { error: `That certificate expired on ${summary.notAfter.slice(0, 10)}.` };
  const warnings: string[] = [];
  if (new Date(leaf.validFrom).getTime() > now.getTime()) warnings.push(`It isn't valid before ${summary.notBefore.slice(0, 16).replace("T", " ")} UTC.`);
  if (kind !== "client" && !leaf.ca) return { error: "That isn't a CA certificate (its basic constraints don't say CA)." };
  if (kind === "client") {
    if (leaf.ca) return { error: "That's a CA certificate: the bridge's own is a client certificate signed by a CA." };
    const eku = leaf.keyUsage;
    if (Array.isArray(eku) && eku.length && !eku.includes("1.3.6.1.5.5.7.3.2")) return { error: "That certificate isn't for client use (its extended key usage lacks TLS client authentication)." };
    if (coordinatorPem) {
      try {
        const ca = new X509Certificate(coordinatorPem);
        if (!(leaf.checkIssued(ca) && leaf.verify(ca.publicKey))) {
          warnings.push("It isn't signed by this server's coordinator CA: the workers accept it only if they trust the CA that signed it.");
        }
      } catch {
        /* the coordinator CA on disk can't be read: nothing to compare with */
      }
    }
  }
  let key: string | null = null;
  const keyBlocks = keyText ? pemBlocks(keyText) : [];
  if (keyText && keyText.trim()) {
    if (keyBlocks.some((b) => b.kind === "ENCRYPTED PRIVATE KEY") || /Proc-Type:\s*4,ENCRYPTED/.test(keyText)) {
      return { error: "That key is encrypted: give it without a passphrase (the bridge reads it unattended)." };
    }
    const block = keyBlocks.find((b) => isKeyBlock(b.kind));
    const k = block ? keyOf(block.pem) : null;
    // (the header in two pieces: no key-block header sits in the source)
    if (!k) return { error: "The key can't be read: paste a PEM block that starts with -----BEGIN " + "PRIVATE KEY----- (or EC / RSA PRIVATE KEY)." };
    if (!leaf.checkPrivateKey(k)) return { error: "That key doesn't belong to that certificate." };
    key = k.export({ type: "pkcs8", format: "pem" }) as string;
  } else if (kind === "client") {
    return { error: "The bridge's certificate needs its private key." };
  }
  // (the certificate as one block, or the chain as given: the first is the one checked)
  const cert = certBlocks.filter((b) => b.kind === "CERTIFICATE").map((b) => b.pem).join("");
  return { cert, key, summary, warnings };
}

// ─── Writing ────────────────────────────────────────────────────────────────

/** "20261218-153012", for the .bak of a file replaced. */
export const backupStamp = (now: Date) => now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");

/** The folder, 0700, made if missing. */
export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

/**
 * Files written into the folder, 0600, each replacing its old one at once (written aside, then renamed over it); an
 * old one is kept as `<name>.bak-<date>` first. All are written before any is renamed, so a failure leaves the old ones.
 */
export async function installFiles(dir: string, files: { file: string; text: string }[], now = new Date()): Promise<void> {
  await ensureDir(dir);
  const tmp: { from: string; to: string }[] = [];
  try {
    for (const f of files) {
      const to = path.isAbsolute(f.file) ? f.file : path.join(dir, f.file);
      const from = `${to}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      const h = await fs.open(from, "wx", 0o600);
      try {
        await h.writeFile(f.text);
        await h.sync();
      } finally {
        await h.close();
      }
      tmp.push({ from, to });
    }
    for (const { to } of tmp) {
      const bak = `${to}.bak-${backupStamp(now)}`;
      try {
        await fs.copyFile(to, bak, FS.COPYFILE_EXCL);
        await fs.chmod(bak, 0o600);
      } catch (e) {
        const code = (e as { code?: string }).code;
        // (none to keep; or one kept this very second already)
        if (code !== "ENOENT" && code !== "EEXIST") throw e;
      }
    }
    for (const { from, to } of tmp) await fs.rename(from, to);
  } catch (e) {
    for (const { from } of tmp) await fs.rm(from, { force: true });
    throw e;
  }
}

// ─── Issuing, with openssl ──────────────────────────────────────────────────

/** openssl with fixed arguments in a folder of ours; its output never shown (it can name files). */
async function openssl(args: string[], cwd: string): Promise<void> {
  try {
    // (none of the admin's environment: openssl needs only its PATH)
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd } as unknown as NodeJS.ProcessEnv;
    await run("openssl", args, { cwd, timeout: 30_000, maxBuffer: 1024 * 1024, env });
  } catch (e) {
    const missing = (e as { code?: string }).code === "ENOENT";
    throw new CertError(missing ? "openssl isn't installed on this server: it is what issues the certificates." : "openssl couldn't do it.");
  }
}

/** Something about the certificates that can't be done, in words for the page. */
export class CertError extends Error {}

const serial = () => `0x${randomBytes(16).toString("hex").replace(/^[89a-f]/, "7")}`;
const day = (now: Date) => now.toISOString().slice(0, 10);

/** A temporary folder inside the bridge's (0700, never elsewhere: keys are made there), gone after `fn`. */
async function inScratch<T>(dir: string, fn: (at: string) => Promise<T>): Promise<T> {
  await ensureDir(dir);
  const at = await fs.mkdtemp(path.join(dir, ".issue-"));
  await fs.chmod(at, 0o700);
  try {
    return await fn(at);
  } finally {
    await fs.rm(at, { recursive: true, force: true });
  }
}

const CA_NAME: Record<"workersCa" | "coordinatorCa", string> = { workersCa: "Frontier workers CA", coordinatorCa: "Frontier coordinator CA" };

/** A new CA (EC P-256, five years), its certificate and key as text, not written anywhere yet. */
export async function issueCa(dir: string, kind: "workersCa" | "coordinatorCa", now = new Date()): Promise<{ cert: string; key: string }> {
  return inScratch(dir, async (at) => {
    await openssl(
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem",
        "-subj", `/CN=${CA_NAME[kind]} ${day(now)}`, "-days", String(VALID_DAYS.ca), "-sha256", "-set_serial", serial(),
        "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
      ],
      at,
    );
    return { cert: await fs.readFile(path.join(at, "ca.pem"), "utf8"), key: await fs.readFile(path.join(at, "ca.key"), "utf8") };
  });
}

/** Sign a request in `at` with a CA's files and fixed extensions (written by us); the certificate's text. */
async function signRequest(at: string, ca: { cert: string; key: string }, ext: string, days: number): Promise<string> {
  await fs.writeFile(path.join(at, "x.ext"), ext, { mode: 0o600 });
  await openssl(["x509", "-req", "-in", "x.csr", "-CA", ca.cert, "-CAkey", ca.key, "-set_serial", serial(), "-days", String(days), "-sha256", "-extfile", "x.ext", "-out", "x.pem"], at);
  return fs.readFile(path.join(at, "x.pem"), "utf8");
}

/** A new certificate for the bridge (EC P-256, client use, 825 days) signed by the coordinator CA's files, and its key. */
export async function issueClient(dir: string, coordinator: { cert: string; key: string }): Promise<{ cert: string; key: string }> {
  return inScratch(dir, async (at) => {
    await openssl(["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "x.key", "-out", "x.csr", "-subj", "/CN=frontier-bridge"], at);
    const cert = await signRequest(at, coordinator, "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n", VALID_DAYS.leaf);
    return { cert, key: await fs.readFile(path.join(at, "x.key"), "utf8") };
  });
}

/** The names a worker's certificate must have: its TLS name, and its address when that's another (DNS or IP). */
export function workerSans(w: Pick<FrontierServer, "host" | "ip">): string {
  const names = [...new Set([w.host, w.ip])];
  return names.map((n) => (isIP(n) ? `IP:${n}` : `DNS:${n}`)).join(",");
}

/**
 * A worker's certificate request (made on the worker, its key staying there), signed by the workers' CA for that
 * worker: its names from the pool (never the request's), server use, 825 days. The request is checked to be one, with
 * a valid signature; a private key pasted by mistake is refused and not kept.
 */
export async function signWorkerRequest(dir: string, workersCa: { cert: string; key: string }, csrText: string, w: Pick<FrontierServer, "host" | "ip">): Promise<string> {
  if (csrText.length > 16 * 1024) throw new CertError("That's longer than a certificate request is.");
  const blocks = pemBlocks(csrText);
  if (blocks.some((b) => isKeyBlock(b.kind))) throw new CertError("That's a private key: it stays on the worker. Paste the request (-----BEGIN CERTIFICATE REQUEST-----).");
  const reqs = blocks.filter((b) => b.kind === "CERTIFICATE REQUEST" || b.kind === "NEW CERTIFICATE REQUEST");
  if (reqs.length !== 1) throw new CertError("Paste one certificate request: a PEM block that starts with -----BEGIN CERTIFICATE REQUEST-----.");
  return inScratch(dir, async (at) => {
    await fs.writeFile(path.join(at, "x.csr"), reqs[0].pem, { mode: 0o600 });
    try {
      await openssl(["req", "-in", "x.csr", "-noout", "-verify"], at);
    } catch {
      throw new CertError("That request can't be read, or its signature doesn't verify.");
    }
    const ext = `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=${workerSans(w)}\n`;
    const pem = await signRequest(at, workersCa, ext, VALID_DAYS.leaf);
    // (what openssl made is checked as any certificate: it reads and is a leaf)
    try {
      if (new X509Certificate(pem).ca) throw new Error();
    } catch {
      throw new CertError("openssl's answer isn't a worker's certificate.");
    }
    return pem;
  });
}

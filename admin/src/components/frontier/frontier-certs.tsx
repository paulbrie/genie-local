"use client";

// The Frontier page's Certificates tab: the workers' CA, the coordinator CA and the bridge's own certificate, their
// state only (present or missing, subject, fingerprint, end, a warning under 30 days, whether the key is here and
// matches); Replace by pasting or uploading PEM (checked on the server, the old files kept as .bak-<date>); Generate
// where there is none, or anew. A private key goes to the server, never comes back.

import { RefreshCw, Upload, Wand2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { generateCertsAction, replaceCertAction } from "@/app/frontier/actions";
import { CopyButton } from "@/components/mail-requests/mail-right";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { confirmDialog } from "@/lib/ask";
import type { FrontierOverview } from "@/lib/peers/frontier-admin";
import type { CertKind, CertState } from "@/lib/peers/frontier-certs";

import { Badge, daysWords, DownloadButton, fileText, shortDate, useAct, type Tone } from "./frontier-parts";

const ROLE: Record<CertKind, string> = {
  workersCa: "Signs each worker's certificate. The bridge trusts a worker only if its certificate comes from this CA.",
  coordinatorCa: "Signs the bridge's certificate. Every worker is given this CA and accepts only callers it signed.",
  client: "What the bridge shows the workers when it calls them (mutual TLS), signed by the coordinator CA.",
};

/** What generating one anew means for the workers. */
const ANEW: Record<CertKind, string> = {
  workersCa: "Every worker's certificate was signed by the old one: each needs a new one signed by the new CA (Workers → Set up a worker's server) before the bridge accepts it again.",
  coordinatorCa: "Every worker trusts the old one: each must be given the new coordinator CA, and the bridge's certificate generated again from it, or the workers refuse the bridge.",
  client: "Signed by this server's coordinator CA, which the workers already trust: nothing changes on them.",
};

const DOWNLOAD: Record<CertKind, string> = { workersCa: "workers-ca.pem", coordinatorCa: "coordinator-ca.pem", client: "bridge-certificate.pem" };

/** The key field's placeholder, a PEM key block's first line (in two pieces: no key-block header sits in the source). */
const KEY_PLACEHOLDER = "-----BEGIN " + "PRIVATE KEY-----";

function stateOf(c: CertState): { tone: Tone; words: string } {
  if (!c.present) return { tone: "off", words: "Missing" };
  if (c.error || !c.summary) return { tone: "bad", words: "Unreadable" };
  if (c.summary.expiry === "expired") return { tone: "bad", words: "Expired" };
  if (c.kind === "client" && (!c.keyPresent || c.keyMatches === false)) return { tone: "bad", words: "Key missing" };
  if (c.summary.expiry === "soon") return { tone: "warn", words: `Expires ${daysWords(c.summary.daysLeft)}` };
  return { tone: "good", words: "Present" };
}

export function CertificatesSection({ data }: { data: FrontierOverview }) {
  const { pending, run } = useAct();
  const [replacing, setReplacing] = useState<CertKind | null>(null);
  const missing = data.certs.filter((c) => !c.present);

  const generate = async (kinds: CertKind[], anew: boolean) => {
    if (anew) {
      const k = kinds[0];
      const ok = await confirmDialog(`${ANEW[k]} The old files are kept beside the new ones as .bak-<date>.`, { title: `Generate a new ${data.certs.find((c) => c.kind === k)!.label.toLowerCase()}?`, confirmLabel: "Generate", destructive: k !== "client" });
      if (!ok) return;
    }
    run(() => generateCertsAction(kinds, anew), {
      then: (r) => {
        const made = r.made.map((k) => data.certs.find((c) => c.kind === k)!.label);
        if (made.length) toast.success(`Generated: ${made.join(", ")}`);
      },
    });
  };

  return (
    <section className="fr-section" aria-label="Certificates">
      <p className="fr-help">
        Kept as files in <code className="fr-mono">{data.dir}</code> (0600), each beside its private key. Private keys never
        leave this server: the page shows what the certificates are, nothing of the keys but whether they are here.
      </p>
      {missing.length > 0 && (
        <div className="fr-warn space-y-2">
          <p>
            Missing: {missing.map((c) => c.label.toLowerCase()).join(", ")}. A server with none can make all three here (EC P-256,
            the CAs for 5 years, the bridge&apos;s for 825 days), or you can replace each with your own.
          </p>
          <Button size="sm" disabled={pending} onClick={() => void generate(missing.map((c) => c.kind), false)}>
            <Wand2 /> Generate what&apos;s missing
          </Button>
        </div>
      )}
      <ul className="fr-list">
        {data.certs.map((c) => {
          const st = stateOf(c);
          return (
            <li key={c.kind} className="fr-card" data-alert={st.tone === "bad" ? "bad" : st.tone === "warn" ? "warn" : undefined}>
              <div className="fr-card-top">
                <div className="fr-card-title">
                  <span className="font-medium">{c.label}</span>
                  <Badge tone={st.tone}>{st.words}</Badge>
                </div>
                <div className="fr-actions">
                  {c.summary && <DownloadButton name={DOWNLOAD[c.kind]} text={c.summary.pem} label="Download" />}
                  <Button size="sm" variant="outline" onClick={() => setReplacing(c.kind)}>
                    <Upload /> Replace
                  </Button>
                  <Button size="sm" variant={c.present ? "ghost" : "default"} disabled={pending} onClick={() => void generate([c.kind], c.present)}>
                    {c.present ? <RefreshCw /> : <Wand2 />} {c.present ? "Generate new" : "Generate"}
                  </Button>
                </div>
              </div>
              <p className="fr-muted">{ROLE[c.kind]}</p>
              {c.error && <p className="fr-bad text-xs">{c.error}</p>}
              {c.summary && (
                <dl className="fr-dl">
                  <dt>Subject</dt>
                  <dd>{c.summary.subject}</dd>
                  {c.summary.issuer !== c.summary.subject && (
                    <>
                      <dt>Issued by</dt>
                      <dd>{c.summary.issuer}</dd>
                    </>
                  )}
                  <dt>SHA-256</dt>
                  <dd className="flex items-start gap-1">
                    <span className="fr-mono">{c.summary.fingerprint}</span>
                    <CopyButton text={c.summary.fingerprint} label="Copy the fingerprint" />
                  </dd>
                  <dt>Valid until</dt>
                  <dd className={c.summary.expiry === "ok" ? undefined : c.summary.expiry === "soon" ? "fr-amber" : "fr-bad"}>
                    {shortDate(c.summary.notAfter)} ({daysWords(c.summary.daysLeft)})
                  </dd>
                  <dt>Private key</dt>
                  <dd className={c.keyMatches === false || (c.kind === "client" && !c.keyPresent) ? "fr-bad" : undefined}>
                    {!c.keyPresent ? (c.kind === "client" ? "missing" : "not on this server (nothing can be signed with it here)") : c.keyMatches ? "on this server, matching" : "on this server, but it doesn't match"}
                  </dd>
                  {c.kind === "client" && c.signedByCoordinator === false && (
                    <>
                      <dt>Signed by</dt>
                      <dd className="fr-amber">not this server&apos;s coordinator CA: the workers accept it only if they trust the CA that signed it</dd>
                    </>
                  )}
                  <dt>File</dt>
                  <dd className="fr-mono">{c.file}</dd>
                </dl>
              )}
            </li>
          );
        })}
      </ul>
      {replacing && <ReplaceDialog kind={replacing} label={data.certs.find((c) => c.kind === replacing)!.label} onClose={() => setReplacing(null)} />}
    </section>
  );
}

/** Paste or upload a certificate and its key: checked on the server (reads, not expired, the key matches) before anything is written. */
function ReplaceDialog({ kind, label, onClose }: { kind: CertKind; label: string; onClose: () => void }) {
  const { pending, run } = useAct();
  const [cert, setCert] = useState("");
  const [key, setKey] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const keyNeeded = kind === "client";

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="fr-dialog">
        <form
          className="fr-form"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => replaceCertAction(kind, cert, key.trim() ? key : null), {
              ok: `${label} replaced`,
              then: (r) => {
                setKey("");
                if (r.warnings.length) setWarnings(r.warnings);
                else onClose();
              },
            });
          }}
        >
          <DialogHeader>
            <DialogTitle>Replace the {label.toLowerCase()}</DialogTitle>
            <DialogDescription>
              PEM, pasted or from a file. It is checked before anything is written; the files it replaces are kept beside it as
              .bak-&lt;date&gt;.
            </DialogDescription>
          </DialogHeader>
          {warnings.length > 0 ? (
            <>
              <div className="fr-warn">
                <p>Replaced, with a warning:</p>
                <ul className="fr-problems">
                  {warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
              <DialogFooter>
                <Button type="button" onClick={onClose}>
                  Close
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <div className="fr-field">
                <Label htmlFor="fc-cert">Certificate</Label>
                <Textarea id="fc-cert" className="fr-textarea" value={cert} onChange={(e) => setCert(e.target.value)} placeholder="-----BEGIN CERTIFICATE-----" required />
                <input type="file" accept=".pem,.crt,.cer,text/plain" aria-label="A certificate file" className="text-xs" onChange={async (e) => setCert((await fileText(e.target.files?.[0])) ?? cert)} />
              </div>
              <div className="fr-field">
                <Label htmlFor="fc-key">Private key{keyNeeded ? "" : " (to sign with it here)"}</Label>
                <Textarea id="fc-key" className="fr-textarea" value={key} onChange={(e) => setKey(e.target.value)} placeholder={KEY_PLACEHOLDER} required={keyNeeded} autoComplete="off" spellCheck={false} />
                <input type="file" accept=".pem,.key,text/plain" aria-label="A key file" className="text-xs" onChange={async (e) => setKey((await fileText(e.target.files?.[0])) ?? key)} />
                <p className="fr-help">Unencrypted. It is written 0600 on this server and never shown again.</p>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="submit" disabled={pending || !cert.trim() || (keyNeeded && !key.trim())}>
                  Check and replace
                </Button>
              </DialogFooter>
            </>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

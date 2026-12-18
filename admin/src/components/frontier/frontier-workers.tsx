"use client";

// The Frontier page's Workers tab: the pool (add, edit, enable or disable, remove), each worker's status as the bridge
// reaches it (checked on opening, and by Check / Check all), and how to set a worker up, with its certificate signed
// here from its request (its key stays on the worker).

import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { addWorkerAction, checkWorkersAction, removeWorkerAction, setWorkerEnabledAction, signWorkerAction, updateWorkerAction } from "@/app/frontier/actions";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusDot } from "@/components/ui/status-dot";
import { Textarea } from "@/components/ui/textarea";
import { confirmDialog } from "@/lib/ask";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import type { FrontierOverview, WorkerCheck, WorkerView } from "@/lib/peers/frontier-admin";

import { CodeBlock, DownloadButton, useAct } from "./frontier-parts";

function checkTone(c: WorkerCheck | null | undefined): { dot: string; words: string; cls: string } {
  if (!c) return { dot: "bg-muted-foreground/40", words: "Not checked yet", cls: "fr-muted" };
  if (c.ok) {
    const s = c.status;
    const parts = ["Answering"];
    if (s?.capacity !== null && s?.capacity !== undefined) parts.push(`${s.busy ?? 0} of ${s.capacity} busy`);
    if (s?.active) parts.push("a session open");
    if (s?.version) parts.push(`version ${s.version.length > 14 ? `${s.version.slice(0, 12)}…` : s.version}`);
    return { dot: "bg-emerald-500", words: parts.join(" · "), cls: "fr-good" };
  }
  return { dot: c.kind === "timeout" || c.kind === "http" ? "bg-amber-500" : "bg-red-500", words: c.words ?? "It couldn't be reached.", cls: c.kind === "timeout" || c.kind === "http" ? "fr-amber" : "fr-bad" };
}

export function WorkersSection({ data, adding, setAdding, toCertificates }: { data: FrontierOverview; adding: boolean; setAdding: (v: boolean) => void; toCertificates: () => void }) {
  const { pending, run } = useAct();
  const [checks, setChecks] = useState<Record<string, WorkerCheck>>(() => Object.fromEntries(data.workers.filter((w) => w.check).map((w) => [w.name, w.check!])));
  const [checking, setChecking] = useState<string[] | "all" | null>(null);
  const [editing, setEditing] = useState<WorkerView | null>(null);
  const names = data.workers.map((w) => w.name).join(",");

  const check = (only: string[] | null) => {
    setChecking(only ?? "all");
    void checkWorkersAction(only)
      .then((r) => {
        if (r.ok) setChecks((cur) => ({ ...cur, ...Object.fromEntries(r.checks.map((c) => [c.name, c])) }));
      })
      .catch(() => {})
      .finally(() => setChecking(null));
  };

  // (on opening, and when the pool changes: each worker's status, unless checked in the last minute)
  useEffect(() => {
    const stale = data.workers.filter((w) => {
      const c = checks[w.name];
      return !c || Date.now() - new Date(c.at).getTime() > 60_000;
    });
    if (!stale.length) return;
    const t = setTimeout(() => check(stale.map((w) => w.name)), 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [names]);

  const answering = data.workers.filter((w) => checks[w.name]?.ok).length;
  const enabled = data.workers.filter((w) => w.enabled).length;

  return (
    <section className="fr-section" aria-label="Workers">
      <div className="fr-bar">
        <p className="fr-summary">
          {data.workers.length
            ? `${data.workers.length} worker${data.workers.length === 1 ? "" : "s"} · ${enabled} enabled · ${answering} answering`
            : "No worker yet."}
        </p>
        <div className="fr-bar-actions">
          {data.workers.length > 0 && (
            <Button size="sm" variant="outline" disabled={checking !== null} onClick={() => check(null)}>
              <RefreshCw className={checking === "all" ? "animate-spin" : undefined} /> Check all
            </Button>
          )}
          <Button size="sm" onClick={() => setAdding(true)}>
            <Plus /> Add a worker
          </Button>
        </div>
      </div>

      {data.workers.length > 0 && (
        <ul className="fr-list">
          {data.workers.map((w) => {
            const c = checks[w.name];
            const t = checkTone(c);
            const busy = checking === "all" || (Array.isArray(checking) && checking.includes(w.name));
            return (
              <li key={w.name} className="fr-card" data-off={w.enabled ? undefined : ""} data-alert={c && !c.ok && w.enabled ? (t.cls === "fr-bad" ? "bad" : "warn") : undefined}>
                <div className="fr-card-top">
                  <div className="fr-card-title">
                    <StatusDot color={t.dot} label={t.words} />
                    <span className="fr-name">{w.name}</span>
                    {!w.enabled && <span className="fr-badge" data-tone="off">disabled</span>}
                  </div>
                  <span className="fr-mono text-muted-foreground">
                    {w.address}:{w.port}
                    {w.tlsName ? ` · certificate ${w.tlsName}` : ""}
                  </span>
                  <div className="fr-actions">
                    <Button size="icon-sm" variant="ghost" aria-label={`Check ${w.name}`} title="Check" disabled={busy} onClick={() => check([w.name])}>
                      <RefreshCw className={busy ? "animate-spin" : undefined} />
                    </Button>
                    <Button size="icon-sm" variant="ghost" aria-label={`Edit ${w.name}`} title="Edit" onClick={() => setEditing(w)}>
                      <Pencil />
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      onClick={() => run(() => setWorkerEnabledAction(w.name, !w.enabled), { ok: `${w.name} ${w.enabled ? "disabled: agents can't see it" : "enabled"}` })}
                    >
                      {w.enabled ? "Disable" : "Enable"}
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Remove ${w.name}`}
                      title="Remove"
                      disabled={pending}
                      onClick={async () => {
                        if (!(await confirmDialog(`Remove ${w.name} from the pool? Agents can no longer use it; keys granted it by name lose it. Nothing changes on the worker itself.`, { title: "Remove this worker?", confirmLabel: "Remove", destructive: true }))) return;
                        run(() => removeWorkerAction(w.name), { ok: `${w.name} removed` });
                      }}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
                <div className="fr-status">
                  <span className={t.cls}>{busy && !c ? "Checking…" : t.words}</span>
                  {c && (
                    <span className="fr-muted" title={formatDateTime(c.at)} suppressHydrationWarning>
                      checked {formatRelativeTime(c.at)}
                    </span>
                  )}
                  {c?.ok && c.status?.uptime !== null && c.status?.uptime !== undefined && <span className="fr-muted">up {uptimeWords(c.status.uptime)}</span>}
                  {c && !c.ok && c.kind === "our-certificate" && (
                    <button type="button" className="text-xs underline underline-offset-2" onClick={toCertificates}>
                      Certificates
                    </button>
                  )}
                </div>
                {w.note && <p className="fr-muted">{w.note}</p>}
              </li>
            );
          })}
        </ul>
      )}

      <WorkerDialog
        key={editing?.name ?? (adding ? "new" : "closed")}
        open={adding || editing !== null}
        worker={editing}
        onClose={() => {
          setAdding(false);
          setEditing(null);
        }}
      />

      <SetUpWorker data={data} toCertificates={toCertificates} />
    </section>
  );
}

const uptimeWords = (s: number) => (s < 3600 ? `${Math.round(s / 60)} min` : s < 172_800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} days`);

/** Add a worker, or edit one (its name stays: grants name it). */
function WorkerDialog({ open, worker, onClose }: { open: boolean; worker: WorkerView | null; onClose: () => void }) {
  const { pending, run } = useAct();
  const [name, setName] = useState(worker?.name ?? "");
  const [address, setAddress] = useState(worker?.address ?? "");
  const [port, setPort] = useState(String(worker?.port ?? 8443));
  const [tlsName, setTlsName] = useState(worker?.tlsName ?? "");
  const [note, setNote] = useState(worker?.note ?? "");
  const [enabled, setEnabled] = useState(worker?.enabled ?? true);

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const input = { name, address, port, tlsName, note, enabled };
    run(() => (worker ? updateWorkerAction(worker.name, input) : addWorkerAction(input)), {
      ok: worker ? `${worker.name} saved` : `${name.trim()} added`,
      then: onClose,
    });
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="fr-dialog">
        <form onSubmit={save} className="fr-form">
          <DialogHeader>
            <DialogTitle>{worker ? `Edit ${worker.name}` : "Add a worker"}</DialogTitle>
            <DialogDescription>
              Where this server reaches it, on your private network. Outside agents only ever see its name.
            </DialogDescription>
          </DialogHeader>
          <div className="fr-field">
            <Label htmlFor="fw-name">Name</Label>
            <Input id="fw-name" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} disabled={!!worker} placeholder="worker-1" autoComplete="off" required pattern="[a-z0-9][a-z0-9\-]{0,31}" />
            <p className="fr-help">What agents call it: a-z, 0-9 and -, up to 32. It can&apos;t be changed later.</p>
          </div>
          <div className="fr-row2">
            <div className="fr-field">
              <Label htmlFor="fw-address">Private address</Label>
              <Input id="fw-address" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="10.0.0.12" autoComplete="off" required />
            </div>
            <div className="fr-field">
              <Label htmlFor="fw-port">Port</Label>
              <Input id="fw-port" value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" autoComplete="off" />
            </div>
          </div>
          <div className="fr-field">
            <Label htmlFor="fw-tls">Name on its certificate (optional)</Label>
            <Input id="fw-tls" value={tlsName} onChange={(e) => setTlsName(e.target.value)} placeholder="worker-1.frontier.internal" autoComplete="off" />
            <p className="fr-help">The host name its TLS certificate is checked against; empty, the address is.</p>
          </div>
          <div className="fr-field">
            <Label htmlFor="fw-note">Note (only here)</Label>
            <Input id="fw-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="region, provider, size…" autoComplete="off" maxLength={200} />
          </div>
          <label className="fr-choice">
            <Checkbox checked={enabled} onCheckedChange={(v) => setEnabled(v === true)} />
            Enabled: agents with a grant may use it
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {worker ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Steps for a worker's server, generic, with this pool's values where a worker is picked; its certificate signed here. */
function SetUpWorker({ data, toCertificates }: { data: FrontierOverview; toCertificates: () => void }) {
  const [pick, setPick] = useState(data.workers[0]?.name ?? "");
  const [csr, setCsr] = useState("");
  const [signed, setSigned] = useState<{ name: string; cert: string } | null>(null);
  const { pending, run } = useAct();
  const w = data.workers.find((x) => x.name === pick) ?? null;
  const ca = data.certs.find((c) => c.kind === "workersCa")!;
  const coord = data.certs.find((c) => c.kind === "coordinatorCa")!;
  const canSign = !!ca.summary && ca.keyMatches === true;
  const tls = w ? (w.tlsName ?? w.address) : "<name on its certificate>";
  const address = w?.address ?? "<private address>";
  const port = w ? String(w.port) : "<port>";
  const subject = /^[a-z0-9.-]+$/i.test(tls) ? tls : "frontier-worker";

  const keyAndRequest = useMemo(
    () =>
      [
        "sudo install -d -m 0750 /etc/frontier",
        "sudo openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \\",
        `  -keyout /etc/frontier/server-key.pem -out /tmp/worker.csr -subj "/CN=${subject}"`,
        "cat /tmp/worker.csr",
      ].join("\n"),
    [subject],
  );
  const env = [`FRONTIER_HOST=${address}`, `FRONTIER_PORT=${port}`, "FRONTIER_CERT=/etc/frontier/server-chain.pem", "FRONTIER_KEY=/etc/frontier/server-key.pem", "FRONTIER_CLIENT_CA=/etc/frontier/coordinator-ca.pem"].join("\n");

  return (
    <details className="fr-details">
      <summary>Set up a worker&apos;s server</summary>
      <div className="space-y-3">
        <p className="fr-help">
          What a worker&apos;s server needs, step by step. Pick a worker of the pool to fill in its values; the brackets are
          yours to fill otherwise.
        </p>
        {data.workers.length > 0 && (
          <label className="fr-choice">
            Worker
            <select className="fr-select" value={pick} onChange={(e) => (setPick(e.target.value), setSigned(null))}>
              {data.workers.map((x) => (
                <option key={x.name} value={x.name}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <ol className="fr-steps">
          <li>
            <p>Install the worker software as its supplier says, under an account of its own with no shell.</p>
          </li>
          <li>
            <p>On the worker, make its private key and a certificate request (the key never leaves that server):</p>
            <CodeBlock text={keyAndRequest} label="Copy the commands" />
          </li>
          <li>
            <p>
              Paste the request here: this server signs it with the workers&apos; CA, for the names the pool has for{" "}
              {w ? <code className="fr-mono">{w.name}</code> : "the worker"} (its address and the name on its certificate).
            </p>
            {!canSign ? (
              <p className="fr-warn">
                This server has no workers&apos; CA with its key yet.{" "}
                <button type="button" className="underline underline-offset-2" onClick={toCertificates}>
                  Certificates
                </button>{" "}
                generates one.
              </p>
            ) : !w ? (
              <p className="fr-note">Add the worker to the pool first.</p>
            ) : (
              <form
                className="fr-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  run(() => signWorkerAction(w.name, csr), {
                    ok: `Signed for ${w.name}`,
                    then: (r) => setSigned({ name: w.name, cert: r.cert }),
                  });
                }}
              >
                <Textarea className="fr-textarea" value={csr} onChange={(e) => setCsr(e.target.value)} placeholder="-----BEGIN CERTIFICATE REQUEST-----" aria-label="The worker's certificate request" />
                <div>
                  <Button type="submit" size="sm" disabled={pending || !csr.trim()}>
                    Sign for {w.name}
                  </Button>
                </div>
              </form>
            )}
            {signed && signed.name === w?.name && (
              <div className="space-y-2">
                <p>Save it on the worker as /etc/frontier/server-chain.pem:</p>
                <CodeBlock text={signed.cert} label="Copy the certificate" />
                <DownloadButton name="server-chain.pem" text={signed.cert} />
              </div>
            )}
          </li>
          <li>
            <p>Save this server&apos;s coordinator CA on the worker as /etc/frontier/coordinator-ca.pem: the worker accepts only callers with a certificate from it. It is public.</p>
            {coord.summary ? (
              <>
                <CodeBlock text={coord.summary.pem} label="Copy the coordinator CA" />
                <DownloadButton name="coordinator-ca.pem" text={coord.summary.pem} />
              </>
            ) : (
              <p className="fr-warn">
                No coordinator CA yet:{" "}
                <button type="button" className="underline underline-offset-2" onClick={toCertificates}>
                  Certificates
                </button>
                .
              </p>
            )}
          </li>
          <li>
            <p>Its environment file (for example /etc/frontier/worker.env), the address being the private one this server reaches:</p>
            <CodeBlock text={env} label="Copy the environment" />
            <p className="fr-help">
              Make /etc/frontier and its files readable by the worker&apos;s account only, start it, and let its firewall accept
              that port from this server alone.
            </p>
          </li>
          <li>
            <p>Add it to the pool here if it isn&apos;t yet, and Check it: &ldquo;Answering&rdquo; means the bridge can use it.</p>
          </li>
        </ol>
      </div>
    </details>
  );
}

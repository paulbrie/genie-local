"use client";

// The Frontier page's Access tab: the API keys holding the frontier scope, and for each what it may use (every worker
// or some, the status only or sessions and battles too) and where from (allowed addresses); a new key (shown once),
// the scope given to an existing key or taken off, pause, resume, revoke. The talk-only side of keys (messages with
// the Chief of Staff) stays the CLI's (npm run peer).

import { KeyRound, Pause, Play, Plus, ShieldOff, Trash2 } from "lucide-react";
import { useState } from "react";

import { createKeyAction, keyAction, setKeyAccessAction } from "@/app/frontier/actions";
import { CopyButton } from "@/components/mail-requests/mail-right";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { confirmDialog } from "@/lib/ask";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import type { FrontierOverview, KeyView } from "@/lib/peers/frontier-admin";
import type { FrontierGrant } from "@/lib/peers/frontier-core";

import { Badge, CodeBlock, shortDate, useAct } from "./frontier-parts";

const callsWords = (g: FrontierGrant) => (g.calls === "all" ? "status, sessions and battles" : "status only");
const workersWords = (g: FrontierGrant) => (g.workers === "all" ? "every worker" : g.workers.length ? g.workers.join(", ") : "none");

export function AccessSection({ data, visitor, base }: { data: FrontierOverview; visitor: string | null; base: string }) {
  const { pending, run } = useAct();
  const [creating, setCreating] = useState(false);
  const [made, setMade] = useState<{ key: string; name: string } | null>(null);
  const [editing, setEditing] = useState<KeyView | null>(null);
  const [scopeFor, setScopeFor] = useState("");
  const ready = data.db.keys && data.db.grants;

  const act = async (k: KeyView, action: "pause" | "resume" | "revoke" | "remove-scope") => {
    if (action === "revoke" && !(await confirmDialog(`Revoke ${k.name}'s key? It stops working at once, for messages too, and can't be restored (its thread stays).`, { title: "Revoke this key?", confirmLabel: "Revoke", destructive: true }))) return;
    if (action === "remove-scope" && !(await confirmDialog(`Take the frontier scope off ${k.name}? The key keeps working for messages; its grant is kept for if it gets the scope back.`, { title: "Remove the frontier scope?", confirmLabel: "Remove" }))) return;
    const words = { pause: "paused", resume: "resumed", revoke: "revoked", "remove-scope": "no longer has the frontier scope" }[action];
    run(() => keyAction(k.id, action), { ok: `${k.name} ${words}` });
  };

  return (
    <section className="fr-section" aria-label="Access">
      <p className="fr-help">
        Your address now, as this server sees it: <code className="fr-mono">{visitor ?? "not known (this request didn't come through the server's nginx)"}</code>
        {visitor && <span className="ml-1 inline-block align-middle"><CopyButton text={visitor} label="Copy your address" /></span>}
      </p>
      {!data.db.keys ? (
        <p className="fr-note">Not ready: this server&apos;s database hasn&apos;t been updated for peers (migration 0042). A deploy runs it.</p>
      ) : !data.db.grants ? (
        <p className="fr-note">Not ready: this server&apos;s database hasn&apos;t been updated for grants yet (migration 0045). A deploy runs it; until then keys are made and changed with the CLI (npm run peer).</p>
      ) : null}

      <div className="fr-bar">
        <p className="fr-summary">
          {data.keys.length ? `${data.keys.length} key${data.keys.length === 1 ? "" : "s"} with the frontier scope` : "No key has the frontier scope yet."}
        </p>
        <Button size="sm" disabled={!ready} onClick={() => setCreating(true)}>
          <Plus /> New key
        </Button>
      </div>

      {data.keys.length > 0 && (
        <ul className="fr-list">
          {data.keys.map((k) => (
            <li key={k.id} className="fr-card" data-off={k.state === "live" ? undefined : ""}>
              <div className="fr-card-top">
                <div className="fr-card-title">
                  <KeyRound className="size-4 text-muted-foreground" aria-hidden />
                  <span className="fr-name">{k.name}</span>
                  <Badge tone={k.state === "live" ? "good" : k.state === "paused" ? "warn" : "bad"}>{k.state}</Badge>
                </div>
                <div className="fr-actions">
                  <Button size="sm" variant="outline" disabled={!ready} onClick={() => setEditing(k)}>
                    Edit access
                  </Button>
                  {k.state !== "expired" && (
                    <Button size="icon-sm" variant="ghost" aria-label={k.state === "paused" ? `Resume ${k.name}` : `Pause ${k.name}`} title={k.state === "paused" ? "Resume" : "Pause"} disabled={pending} onClick={() => void act(k, k.state === "paused" ? "resume" : "pause")}>
                      {k.state === "paused" ? <Play /> : <Pause />}
                    </Button>
                  )}
                  <Button size="icon-sm" variant="ghost" aria-label={`Remove the frontier scope from ${k.name}`} title="Remove the frontier scope" disabled={pending} onClick={() => void act(k, "remove-scope")}>
                    <ShieldOff />
                  </Button>
                  <Button size="icon-sm" variant="ghost" aria-label={`Revoke ${k.name}`} title="Revoke" disabled={pending} onClick={() => void act(k, "revoke")}>
                    <Trash2 />
                  </Button>
                </div>
              </div>
              <dl className="fr-dl">
                <dt>Workers</dt>
                <dd>{workersWords(k.grant)}</dd>
                <dt>Calls</dt>
                <dd className={k.grant.calls === "all" ? "fr-amber" : undefined}>
                  {callsWords(k.grant)}
                  {!k.grantSet && " (given before grants existed, or by the CLI)"}
                </dd>
                <dt>From</dt>
                <dd>{k.allowedFrom.length ? <span className="fr-mono">{k.allowedFrom.join(", ")}</span> : "any address"}</dd>
                <dt>Last used</dt>
                <dd title={k.lastUsedAt ? formatDateTime(k.lastUsedAt) : undefined} suppressHydrationWarning>{k.lastUsedAt ? formatRelativeTime(k.lastUsedAt) : "never"}</dd>
                <dt>Expires</dt>
                <dd>{k.expiresAt ? shortDate(k.expiresAt) : "never"}</dd>
                {k.note && (
                  <>
                    <dt>Note</dt>
                    <dd>{k.note}</dd>
                  </>
                )}
              </dl>
            </li>
          ))}
        </ul>
      )}

      {ready && data.others.length > 0 && (
        <form
          className="fr-inline"
          onSubmit={(e) => {
            e.preventDefault();
            const id = Number(scopeFor);
            const name = data.others.find((o) => o.id === id)?.name;
            if (name) run(() => keyAction(id, "grant-scope"), { ok: `${name} has the frontier scope: the status only, on every worker (Edit access for more)`, then: () => setScopeFor("") });
          }}
        >
          <div className="fr-field">
            <Label htmlFor="fa-scope">Give the scope to a key that talks only</Label>
            <select id="fa-scope" className="fr-select" value={scopeFor} onChange={(e) => setScopeFor(e.target.value)}>
              <option value="">Choose a key…</option>
              {data.others.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" size="sm" variant="outline" disabled={pending || !scopeFor}>
            Give it (status only)
          </Button>
        </form>
      )}

      {creating && (
        <KeyDialog
          title="New key"
          data={data}
          visitor={visitor}
          onClose={() => setCreating(false)}
          onSave={(v, close) =>
            run(() => createKeyAction({ name: v.name, note: v.note, expiresDays: v.never ? "never" : v.days, allowedFrom: v.allowed, grant: v.grant }), {
              then: (r) => {
                close();
                setMade({ key: r.key, name: r.name });
              },
            })
          }
          pending={pending}
        />
      )}
      {editing && (
        <KeyDialog
          title={`What ${editing.name} may use`}
          data={data}
          visitor={visitor}
          editing={editing}
          onClose={() => setEditing(null)}
          onSave={(v, close) => run(() => setKeyAccessAction(editing.id, { grant: v.grant, allowedFrom: v.allowed }), { ok: `${editing.name} saved`, then: close })}
          pending={pending}
        />
      )}
      {made && <MadeKey made={made} base={base} onClose={() => setMade(null)} />}
    </section>
  );
}

type KeyForm = { name: string; note: string; days: string; never: boolean; allowed: string[]; grant: FrontierGrant };

/** A new key's name, note, expiry, and (both for a new key and an existing one) its workers, calls and addresses. */
function KeyDialog({
  title,
  data,
  visitor,
  editing,
  onClose,
  onSave,
  pending,
}: {
  title: string;
  data: FrontierOverview;
  visitor: string | null;
  editing?: KeyView;
  onClose: () => void;
  onSave: (v: KeyForm, close: () => void) => void;
  pending: boolean;
}) {
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [days, setDays] = useState("30");
  const [never, setNever] = useState(false);
  const [allowed, setAllowed] = useState((editing?.allowedFrom ?? []).join("\n"));
  const g = editing?.grant ?? { workers: "all", calls: "status" };
  const [all, setAll] = useState(g.workers === "all");
  const [some, setSome] = useState<string[]>(g.workers === "all" ? [] : g.workers);
  const [calls, setCalls] = useState<FrontierGrant["calls"]>(g.calls);
  const names = data.workers.map((w) => w.name);
  // (a grant may name a worker since removed: shown, so it can be taken off)
  const listed = [...new Set([...names, ...some])];
  const lines = allowed.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="fr-dialog">
        <form
          className="fr-form"
          onSubmit={(e) => {
            e.preventDefault();
            onSave({ name, note, days, never, allowed: lines, grant: { workers: all ? "all" : some, calls } }, onClose);
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {editing ? "Takes effect at its next call." : "For an outside agent: it calls this server's bridge with it. The key is shown once."}
            </DialogDescription>
          </DialogHeader>
          {!editing && (
            <>
              <div className="fr-row2">
                <div className="fr-field">
                  <Label htmlFor="fk-name">Name</Label>
                  <Input id="fk-name" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="partner-agent" required pattern="[a-z0-9\-]{2,32}" autoComplete="off" />
                </div>
                <div className="fr-field">
                  <Label htmlFor="fk-days">Expires after (days)</Label>
                  <Input id="fk-days" value={days} onChange={(e) => setDays(e.target.value)} inputMode="numeric" disabled={never} autoComplete="off" />
                  <label className="fr-choice text-xs">
                    <Checkbox checked={never} onCheckedChange={(v) => setNever(v === true)} /> Never
                  </label>
                </div>
              </div>
              <div className="fr-field">
                <Label htmlFor="fk-note">Note (only here)</Label>
                <Input id="fk-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="who holds it, what for" maxLength={500} autoComplete="off" />
              </div>
            </>
          )}
          <fieldset className="fr-field">
            <legend className="mb-1 text-sm font-medium">Workers</legend>
            <div className="fr-choices">
              <label className="fr-choice">
                <input type="radio" name="fk-workers" checked={all} onChange={() => setAll(true)} /> Every worker of the pool
              </label>
              <label className="fr-choice">
                <input type="radio" name="fk-workers" checked={!all} onChange={() => setAll(false)} /> Only these
              </label>
            </div>
            {!all && (
              <div className="fr-choices pt-1">
                {listed.length ? (
                  listed.map((n) => (
                    <label key={n} className="fr-choice">
                      <Checkbox checked={some.includes(n)} onCheckedChange={(v) => setSome((cur) => (v === true ? [...cur, n] : cur.filter((x) => x !== n)))} />
                      <span className="fr-mono">{n}</span>
                      {!names.includes(n) && <span className="fr-muted">(no longer in the pool)</span>}
                    </label>
                  ))
                ) : (
                  <p className="fr-help">The pool has no worker yet.</p>
                )}
              </div>
            )}
            <p className="fr-help">Another worker is, to this key, one that doesn&apos;t exist (404).</p>
          </fieldset>
          <fieldset className="fr-field">
            <legend className="mb-1 text-sm font-medium">Calls</legend>
            <div className="fr-choices">
              <label className="fr-choice">
                <input type="radio" name="fk-calls" checked={calls === "status"} onChange={() => setCalls("status")} /> Status only
              </label>
              <label className="fr-choice">
                <input type="radio" name="fk-calls" checked={calls === "all"} onChange={() => setCalls("all")} /> Status, sessions and battles
              </label>
            </div>
          </fieldset>
          <div className="fr-field">
            <Label htmlFor="fk-allowed">Allowed addresses (optional)</Label>
            <Textarea id="fk-allowed" className="fr-textarea min-h-16" value={allowed} onChange={(e) => setAllowed(e.target.value)} placeholder={"203.0.113.7\n198.51.100.0/24"} spellCheck={false} />
            <div className="flex flex-wrap items-center gap-2">
              <p className="fr-help">One address or range a line, up to {data.limits.allowEntries}; empty, any address. From elsewhere: 403.</p>
              {visitor && !lines.includes(visitor) && (
                <Button type="button" size="xs" variant="outline" onClick={() => setAllowed((cur) => `${cur.trim() ? `${cur.trim()}\n` : ""}${visitor}`)}>
                  Add my address ({visitor})
                </Button>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || (!all && !some.length)}>
              {editing ? "Save" : "Create the key"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The new key, once: copy it now, it can't be shown again. */
function MadeKey({ made, base, onClose }: { made: { key: string; name: string }; base: string; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="fr-dialog" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{made.name}&apos;s key</DialogTitle>
          <DialogDescription>Copy it now and hand it to the agent safely: it can&apos;t be shown again (only its hash is kept).</DialogDescription>
        </DialogHeader>
        <div className="flex items-start gap-2">
          <p className="fr-key min-w-0 flex-1" data-testid="frontier-new-key">
            {made.key}
          </p>
          <CopyButton text={made.key} label="Copy the key" />
        </div>
        <p className="fr-help">The agent starts with:</p>
        <CodeBlock text={`curl -H "X-Api-Key: <key>" ${base}`} label="Copy the command" />
        <DialogFooter>
          <Button onClick={onClose}>I have copied it</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

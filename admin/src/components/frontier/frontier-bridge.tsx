"use client";

// The Frontier page's Bridge tab (the switch for the whole bridge on this server, a battle's time limit, how an
// outside agent connects, with this admin's real address) and its Activity tab (sessions made and ended and failures,
// per key and worker, from frontier_events; never a body).

import { Power, PowerOff } from "lucide-react";
import { useMemo, useState } from "react";

import { setBridgeAction } from "@/app/frontier/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import type { EventView, FrontierOverview } from "@/lib/peers/frontier-admin";

import { CodeBlock, useAct } from "./frontier-parts";

export function BridgeSection({ data, base }: { data: FrontierOverview; base: string }) {
  const { pending, run } = useAct();
  const [minutes, setMinutes] = useState(String(data.bridge.battleMinutes));
  const on = data.bridge.enabled;
  const w = "<worker>";
  const battle = `${base}/frontier/${w}/v1/battle`;
  const examples = useMemo(
    () => ({
      start: [`# who the key is, what it may do, the limits, the endpoints`, `curl -H "X-Api-Key: <key>" ${base}`, ``, `# the workers it may use, with their status`, `curl -H "X-Api-Key: <key>" ${base}/frontier`, ``, `# one worker's status`, `curl -H "X-Api-Key: <key>" ${base}/frontier/${w}/v1/status`].join("\n"),
      session: [
        `# open a session (one per worker), then end it`,
        `curl -X POST -H "X-Api-Key: <key>" -H "Content-Type: application/json" \\`,
        `  -d '{"version":"…","count":…,"mode":"…","base":"…","settings":{…}}' ${base}/frontier/${w}/v1/session`,
        `curl -X DELETE -H "X-Api-Key: <key>" -H "X-Frontier-Session: <session>" ${base}/frontier/${w}/v1/session`,
      ].join("\n"),
      plain: [`# plain: the worker's answer when it comes (short battles only: proxies cut a silent answer after 300 s)`, `curl -X POST -H "X-Api-Key: <key>" -H "X-Frontier-Session: <session>" \\`, `  -H "Content-Type: application/json" -d '{"seq":1,"task":{…}}' ${battle}`].join("\n"),
      stream: [
        `# stream: 200 at once, a {"state":"running"} line every 15 s, then one final line with the outcome`,
        `curl -N -X POST -H "X-Api-Key: <key>" -H "X-Frontier-Session: <session>" -H "X-Bridge-Wait: stream" \\`,
        `  -H "Content-Type: application/json" -d '{"seq":1,"task":{…}}' ${battle}`,
      ].join("\n"),
      async: [
        `# async: 202 {job, poll} at once, then poll until it is 200 with the outcome; an Idempotency-Key of its choosing`,
        `# makes a repeat of the same POST answer the same job (409 with another body), never a second battle`,
        `curl -X POST -H "X-Api-Key: <key>" -H "X-Frontier-Session: <session>" -H "X-Bridge-Wait: async" \\`,
        `  -H "Idempotency-Key: <its own id>" -H "Content-Type: application/json" -d '{"seq":1,"task":{…}}' ${battle}`,
        `curl -H "X-Api-Key: <key>" ${battle}/<job>`,
        ``,
        `# its async battles on that worker (state, idempotency key, read, poll address; never an outcome)`,
        `curl -H "X-Api-Key: <key>" ${battle}`,
      ].join("\n"),
    }),
    [base, battle],
  );

  return (
    <section className="fr-section" aria-label="Bridge">
      <div className="fr-card" data-alert={on && data.bridge.problems.length ? "warn" : undefined}>
        <div className="fr-card-top">
          <div className="fr-card-title">
            <span className="font-medium">The bridge on this server is {on ? "on" : "off"}</span>
          </div>
          <div className="fr-actions">
            <Button
              size="sm"
              variant={on ? "outline" : "default"}
              disabled={pending}
              onClick={() => run(() => setBridgeAction({ enabled: !on }), { ok: on ? "The bridge is off: every call answers 503" : "The bridge is on" })}
            >
              {on ? <PowerOff /> : <Power />} {on ? "Switch off" : "Switch on"}
            </Button>
          </div>
        </div>
        <p className="fr-muted">
          Off, every call an agent makes to the workers answers 503, as on a server where nothing is set up (messages with the
          Chief of Staff go on). Keys, grants and the pool stay as they are.
        </p>
        {data.bridge.problems.length > 0 && (
          <div className={on ? "fr-warn" : "fr-note"}>
            <p>{on ? "On, but it can't work yet:" : "Before it can work:"}</p>
            <ul className="fr-problems">
              {data.bridge.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <form
        className="fr-card fr-inline"
        onSubmit={(e) => {
          e.preventDefault();
          run(() => setBridgeAction({ battleMinutes: minutes }), { ok: `A battle may now take ${minutes} minutes` });
        }}
      >
        <div className="fr-field">
          <Label htmlFor="fb-minutes">A battle&apos;s time limit (minutes)</Label>
          <Input id="fb-minutes" className="w-28" value={minutes} onChange={(e) => setMinutes(e.target.value)} inputMode="numeric" autoComplete="off" />
        </div>
        <Button type="submit" size="sm" variant="outline" disabled={pending || minutes === String(data.bridge.battleMinutes)}>
          Save
        </Button>
        <p className="fr-help w-full">
          How long the bridge waits for a worker&apos;s answer to a battle, in every way of waiting ({data.limits.battleMinutes.min} to{" "}
          {data.limits.battleMinutes.max}; {data.bridge.defaultMinutes} by default). Sessions and statuses keep their own short limits.
        </p>
      </form>

      <div className="fr-card space-y-3">
        <p className="font-medium">How an outside agent connects</p>
        <p className="fr-muted">
          Over HTTPS with its key in a header, nothing else: no certificate, no cookie. Its base address on this server:
        </p>
        <CodeBlock text={base} label="Copy the address" />
        <CodeBlock text={examples.start} label="Copy" />
        <CodeBlock text={examples.session} label="Copy" />
        <p className="fr-muted">A battle can take long. Three ways to wait, picked with X-Bridge-Wait:</p>
        <CodeBlock text={examples.plain} label="Copy" />
        <CodeBlock text={examples.stream} label="Copy" />
        <CodeBlock text={examples.async} label="Copy" />
        <p className="fr-help">
          Async jobs live in this server&apos;s memory: a restart (a deploy) forgets them, their idempotency keys too. GET on the base
          address, with the key, tells the agent all of this in JSON, with its own grant and limits.
        </p>
      </div>
    </section>
  );
}

const OUTCOME: Record<string, string> = {
  upstream_refused: "refused",
  upstream_timeout: "no answer in time",
  upstream_unreachable: "unreachable",
  upstream_tls: "TLS refused",
  upstream_reset: "connection closed",
  upstream_aborted: "cut off",
  upstream_too_large: "answer too large",
  upstream_error: "failed",
  client_gone: "the agent left",
};

function outcome(e: EventView): { words: string; tone: string } {
  if (e.code) return { words: `${OUTCOME[e.code.replace(/^cut: /, "")] ?? e.code}${e.code.startsWith("cut: ") ? " (cut midway)" : ""}${e.status ? ` · ${e.status}` : ""}`, tone: "fr-bad" };
  if (e.status !== null && e.status >= 400) return { words: `answered ${e.status}`, tone: "fr-amber" };
  return { words: e.status !== null ? String(e.status) : "", tone: "fr-good" };
}

export function ActivitySection({ data }: { data: FrontierOverview }) {
  const [key, setKey] = useState("");
  const [server, setServer] = useState("");
  const keys = useMemo(() => [...new Set(data.events.map((e) => e.key).filter((k): k is string => !!k))].sort(), [data.events]);
  const servers = useMemo(() => [...new Set(data.events.map((e) => e.server).filter((s): s is string => !!s))].sort(), [data.events]);
  const shown = data.events.filter((e) => (!key || e.key === key) && (!server || e.server === server));

  if (!data.db.events) {
    return (
      <section className="fr-section" aria-label="Activity">
        <p className="fr-note">Not ready: this server&apos;s database hasn&apos;t been updated for it yet (migration 0045). Until then the activity is only in the admin&apos;s log (journalctl -u admin, lines starting [peers] frontier).</p>
      </section>
    );
  }
  return (
    <section className="fr-section" aria-label="Activity">
      <div className="fr-bar">
        <p className="fr-summary">The latest sessions opened and ended, and failures. Statuses and battles that went well aren&apos;t listed; what was sent never is.</p>
        <div className="fr-filters">
          <select className="fr-select" aria-label="Key" value={key} onChange={(e) => setKey(e.target.value)}>
            <option value="">Every key</option>
            {keys.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <select className="fr-select" aria-label="Worker" value={server} onChange={(e) => setServer(e.target.value)}>
            <option value="">Every worker</option>
            {servers.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      </div>
      {shown.length === 0 ? (
        <p className="fr-note">Nothing yet.</p>
      ) : (
        <div className="fr-table-wrap">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Key</TableHead>
                <TableHead>Worker</TableHead>
                <TableHead>What</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead className="text-right">Time</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((e) => {
                const o = outcome(e);
                return (
                  <TableRow key={e.id}>
                    <TableCell className="text-xs" title={formatDateTime(e.at)} suppressHydrationWarning>
                      {formatRelativeTime(e.at)}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{e.key ?? "—"}</TableCell>
                    <TableCell className="font-mono text-xs">{e.server ?? "—"}</TableCell>
                    <TableCell className="text-xs">{e.op}</TableCell>
                    <TableCell className={`text-xs ${o.tone}`}>{o.words}</TableCell>
                    <TableCell className="text-right text-xs tabular-nums">{e.ms !== null ? (e.ms >= 10_000 ? `${Math.round(e.ms / 1000)} s` : `${e.ms} ms`) : ""}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

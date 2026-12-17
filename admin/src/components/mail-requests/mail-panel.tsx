"use client";

import { FlaskConical, RefreshCw, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";
import { toast } from "sonner";

import { lookUpAddressAction, switchMailAction } from "@/app/settings/email/actions";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import { KEEP_DAYS, KEEP_STRANGERS_DAYS, LOG_FILTER_LABELS, LOG_FILTERS, MAIL_ROLE_LABELS, type LogFilter, type MailRole } from "@/lib/mail-requests/core";

import { CopyButton, Tip } from "./mail-right";
import "./mail-requests.css";

export type MailPanelData = {
  enabled: boolean;
  address: string | null;
  enabledAt: string | null;
  polledAt: string | null;
  lastError: string | null;
  errorAt: string | null;
  strangersDropped: number;
  /** On, and no read for over 5 minutes without an error saying why (the live admin down?). */
  stale: boolean;
  /** This admin process is the one that reads (the live admin, or a test instance with MAIL_REQUESTS_ON_DEV=1). */
  readHere: boolean;
  envOff: boolean;
  today: { all: number; refused: number; strangers: number; did: number };
  rights: {
    kind: "portal" | "admin";
    id: number;
    name: string;
    email: string | null;
    project: string | null;
    set: MailRole;
    effective: MailRole | null;
    role: string | null;
    address: string | null;
  }[];
  log: {
    id: number;
    at: string;
    kind: string;
    state: string;
    who: string | null;
    from: string | null;
    project: string | null;
    taskId: number | null;
    words: string;
    subject: string | null;
    text: string | null;
    quoted: number;
    forwarded: string | null;
    htmlOnly: boolean;
    truncated: boolean;
    files: { words: string; lost: boolean }[];
    fileCount: number;
    verdict: string | null;
  }[];
  audit: { id: number; at: string; by: string | null; action: string; detail: string | null }[];
};

const AUDIT_WORDS: Record<string, string> = { on: "Switched on", off: "Switched off", right: "Right by email", address: "Address looked up" };

/** How long ago, as a few words, for a time a minute or more old ("just now" before). */
const when = (iso: string) => (Date.now() - new Date(iso).getTime() < 60_000 ? "just now" : formatRelativeTime(iso));

/**
 * A time as "3 minutes ago", the date and time in its tooltip. Worked out again in the browser, which may be a
 * second later or in another time zone than the server that rendered it: that difference is expected.
 */
function Ago({ iso, className, bare }: { iso: string; className?: string; bare?: boolean }) {
  return (
    <time dateTime={iso} title={formatDateTime(iso)} className={className} suppressHydrationWarning>
      {bare ? formatRelativeTime(iso).replace(/ ago$/, "") : when(iso)}
    </time>
  );
}

/**
 * Settings → Email: requests to this server by email. The address and the switch, who has an email right, the log of
 * what came and what was (would be) done, and the changes made here. While this step only logs, it says so on top.
 */
export function MailPanel({ data, filter }: { data: MailPanelData; filter: LogFilter }) {
  const router = useRouter();
  const [pending, start] = useTransition();

  // fresh every half minute while the tab is seen (the reader writes every minute)
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, 30_000);
    return () => clearInterval(t);
  }, [router]);

  const toggle = () =>
    start(async () => {
      const r = await switchMailAction(!data.enabled);
      if ("error" in r) toast.error(r.error);
      else toast.success(data.enabled ? "Email requests off" : "Email requests on: mail from now on is logged");
      router.refresh();
    });

  const lookUp = () =>
    start(async () => {
      const r = await lookUpAddressAction();
      if ("error" in r) toast.error(r.error);
      router.refresh();
    });

  const stale = data.enabled && !data.lastError && data.polledAt && data.stale;

  return (
    <TooltipProvider delay={300}>
      <div className="mr">
        <header className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Email</h1>
          <p className="mr-lead">
            People can send requests to this server by email. Only those you give a right (below, in a project&apos;s Access tab or in Users)
            count; everyone else&apos;s mail is ignored. Off until you switch it on.
          </p>
        </header>

        <p className="mr-trial" role="note">
          <FlaskConical aria-hidden />
          <span>
            <strong>Trial: mail is only logged. Nothing is created yet.</strong> No requests, comments, agents, codes or replies: the log says
            what each mail would do.
          </span>
        </p>

        <section className="mr-card" aria-label="Address and switch">
          <div className="mr-row">
            <span className="mr-row-label">This server&apos;s address</span>
            <div className="mr-row-body">
              {data.address ? (
                <>
                  <code className="mr-address">{data.address}</code>
                  <CopyButton text={data.address} />
                </>
              ) : (
                <>
                  <span className="mr-muted">Not looked up yet.</span>
                  <Button size="sm" variant="outline" onClick={lookUp} disabled={pending}>
                    <Search /> Look it up
                  </Button>
                </>
              )}
              <p className="mr-hint">
                Each project has its own: the name, then +project, as {data.address ? <code>{data.address.replace("@", "+shop@")}</code> : "name+shop@…"}
                . Mail to the plain address goes to the sender&apos;s project when they have only one.
              </p>
            </div>
          </div>
          <div className="mr-row">
            <span className="mr-row-label" id="mr-switch-label">
              Read mail
            </span>
            <div className="mr-row-body">
              <button
                type="button"
                role="switch"
                aria-checked={data.enabled}
                aria-labelledby="mr-switch-label"
                className="mr-switch"
                onClick={toggle}
                disabled={pending}
              >
                <span className="mr-switch-knob" />
              </button>
              <span className="mr-switch-word">{data.enabled ? "On" : "Off"}</span>
              {pending && <RefreshCw className="size-3.5 animate-spin text-muted-foreground" aria-label="Working" />}
              <p className="mr-status" aria-live="polite">
                {data.enabled ? (
                  <>
                    {data.polledAt ? <>Checked <Ago iso={data.polledAt} /></> : "Not checked yet"}
                    {data.enabledAt && <> · on since <Ago iso={data.enabledAt} /></>}
                    {" · "}today {data.today.all} {data.today.all === 1 ? "mail" : "mails"}
                    {data.today.refused ? `, ${data.today.refused} refused or held` : ""}
                    {data.today.strangers ? `, ${data.today.strangers} from strangers` : ""}
                  </>
                ) : (
                  "Off: nothing is asked of Genie, and mail sent now is never read, even once you switch it on."
                )}
              </p>
              {data.enabled && data.lastError && (
                <p className="mr-error" role="alert">
                  {data.errorAt ? <>Last check failed <Ago iso={data.errorAt} />: </> : "Last check failed: "}
                  {data.lastError} It tries again by itself, less often while it fails.
                </p>
              )}
              {stale && (
                <p className="mr-warn">
                  Not checked for <Ago iso={data.polledAt!} bare />: the live admin reads every minute. Is it running?
                </p>
              )}
              {data.enabled && data.envOff && <p className="mr-warn">MAIL_REQUESTS=off is set for this admin: it doesn&apos;t read here.</p>}
              {data.enabled && !data.readHere && !data.envOff && <p className="mr-small">The live admin reads it; this one only shows the log.</p>}
            </div>
          </div>
        </section>

        <section className="mr-section" aria-labelledby="mr-rights">
          <h2 className="mr-h2" id="mr-rights">
            Who has an email right ({data.rights.length})
          </h2>
          {data.rights.length === 0 ? (
            <p className="mr-empty">
              Nobody yet. Give someone a right in a project&apos;s Access tab (people outside) or in{" "}
              <Link className="underline underline-offset-2" href="/settings/users">
                Users
              </Link>{" "}
              (people who sign in here).
            </p>
          ) : (
            <ul className="mr-list">
              {data.rights.map((r) => (
                <li key={`${r.kind}-${r.id}`} className="mr-person">
                  <span className="mr-person-name">{r.name}</span>
                  <span className="mr-person-where">{r.email ?? "no address"}</span>
                  <span className="mr-person-where">
                    {r.kind === "admin" ? (
                      <Link className="underline underline-offset-2" href="/settings/users">
                        every project (a user here)
                      </Link>
                    ) : (
                      <Link className="underline underline-offset-2" href={`/projects/${encodeURIComponent(r.project ?? "")}/access`}>
                        {r.project}
                      </Link>
                    )}
                    {r.address && (
                      <>
                        {" · "}
                        <code>{r.address}</code>
                      </>
                    )}
                  </span>
                  <span className="mr-person-right" data-none={r.effective ? undefined : ""}>
                    {r.effective ? MAIL_ROLE_LABELS[r.effective] : "Nothing for now"}
                    {r.effective !== r.set && (
                      <span className="block text-xs text-muted-foreground">
                        set: {MAIL_ROLE_LABELS[r.set]}
                        {r.role === "read" ? "; they can only look" : r.kind === "portal" && r.set === "delegate" ? "; users of this server only, for now" : ""}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="mr-section" aria-labelledby="mr-log">
          <div className="mr-section-head">
            <h2 className="mr-h2" id="mr-log">
              Log
            </h2>
            <nav className="mr-filter" aria-label="Show">
              {LOG_FILTERS.map((f) => (
                <Link key={f} href={f === "all" ? "/settings/email" : `/settings/email?show=${f}`} aria-current={f === filter ? "page" : undefined} scroll={false}>
                  {LOG_FILTER_LABELS[f]}
                </Link>
              ))}
            </nav>
          </div>
          {data.log.length === 0 ? (
            <p className="mr-empty">{filter !== "all" ? "Nothing of this kind." : data.enabled ? "Nothing yet: mail sent to the address from now on shows here." : "Nothing yet. Switch it on to start logging."}</p>
          ) : (
            <ul className="mr-list">
              {data.log.map((e) => (
                <LogEntry key={e.id} e={e} />
              ))}
            </ul>
          )}
          <p className="mr-small">
            Strangers&apos; mail is kept {KEEP_STRANGERS_DAYS} days, without its text; the rest {KEEP_DAYS} days. The newest 100 show here.
            {data.strangersDropped > 0 ? ` ${data.strangersDropped} more from strangers today were only counted.` : ""}
          </p>
        </section>

        {data.audit.length > 0 && (
          <section className="mr-section" aria-labelledby="mr-audit">
            <h2 className="mr-h2" id="mr-audit">
              Changes
            </h2>
            <ul className="mr-list">
              {data.audit.map((a) => (
                <li key={a.id} className="mr-audit">
                  <Ago iso={a.at} className="mr-entry-when" />
                  <span className="min-w-0 flex-1 break-words">
                    {AUDIT_WORDS[a.action] ?? a.action}
                    {a.detail ? <span className="text-muted-foreground">: {a.detail}</span> : null}
                  </span>
                  {a.by && <span className="mr-small">{a.by}</span>}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </TooltipProvider>
  );
}

function LogEntry({ e }: { e: MailPanelData["log"][number] }) {
  const has = e.text || e.forwarded !== null || e.files.length > 0 || e.quoted > 0 || e.verdict || e.htmlOnly;
  const from = e.who ? `${e.who}${e.from ? ` · ${e.from}` : ""}` : (e.from ?? "unknown sender");
  return (
    <li className="mr-entry" data-state={e.state}>
      <div className="mr-entry-top">
        <Ago iso={e.at} className="mr-entry-when" />
        <span className="mr-entry-what">
          {e.taskId ? (
            <Link className="underline underline-offset-2" href={e.project ? `/projects/${encodeURIComponent(e.project)}/tasks?task=${e.taskId}` : "#"}>
              {e.words}
            </Link>
          ) : (
            e.words
          )}
        </span>
        <Tip text={e.kind === "person" ? "Proven by Genie's sender check" : e.kind === "unproven" ? "Claimed, not proven: anyone can write any address" : "Not anyone with a right here"}>
          <span className="mr-entry-from" tabIndex={0}>
            {from}
          </span>
        </Tip>
      </div>
      {e.subject && <p className="mr-entry-subject">“{e.subject}”</p>}
      {has && (
        <details>
          <summary>Details</summary>
          <div className="mr-entry-body">
            {e.text ? <p className="mr-entry-text">{e.text}</p> : e.kind === "person" || e.kind === "unproven" ? <p className="mr-muted">No words of their own.</p> : null}
            {e.truncated && <p className="mr-small">Cut short by Genie: the mail was longer.</p>}
            {e.quoted > 0 && <p className="mr-small">{e.quoted === 1 ? "1 quoted line" : `${e.quoted} quoted lines`} (earlier mail) left out.</p>}
            {e.forwarded !== null && (
              <div>
                <p className="mr-small">Forwarded, written by others: information only.</p>
                {e.forwarded ? <p className="mr-entry-forwarded">{e.forwarded}</p> : null}
              </div>
            )}
            {e.htmlOnly && <p className="mr-small">Its words were only in HTML: what&apos;s above was made from it.</p>}
            {e.files.length > 0 ? (
              <ul className="mr-entry-files">
                {e.files.map((f, i) => (
                  <li key={i} className="mr-entry-file" data-lost={f.lost ? "" : undefined}>
                    {f.words}
                  </li>
                ))}
              </ul>
            ) : e.fileCount > 0 ? (
              <p className="mr-small">{e.fileCount === 1 ? "1 file" : `${e.fileCount} files`} (not listed for strangers).</p>
            ) : null}
            {e.verdict && <p className="mr-small">Sender check: {e.verdict}.</p>}
          </div>
        </details>
      )}
    </li>
  );
}

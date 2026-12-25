"use client";

import { Copy, Download, Link2, UserX } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { inviteAction, relinkAction, revokeAction, setMailRoleAction, setOneAtATimeAction, setRoleAction, setSharingAction, setSigninAction } from "@/app/projects/[slug]/access/actions";
import { MailRightButton, MailRightForm, ProjectAddress } from "@/components/mail-requests/mail-right";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BASE_PATH } from "@/lib/config";
import { formatRelativeTime } from "@/lib/format";
import { portalMailRight, type MailRole } from "@/lib/mail-requests/core";
import { PORTAL_ROLE_HELP, PORTAL_ROLE_LABELS, PORTAL_ROLES, type PortalRole } from "@/lib/portal/core";

type User = { id: number; name: string; email: string | null; role: string; createdBy: string | null; createdAt: string; lastSeenAt: string | null; revokedAt: string | null };
type Audit = { id: number; at: string; action: string; taskId: number | null; detail: string | null; ip: string | null; who: string | null };
type Sharing = { showLive: boolean; showDev: boolean; liveLogs: boolean; devLogs: boolean; devRestart: boolean };
/** What each switch would show, as things stand: the live URL, the test version's path(s), where live logs come from. */
type Shown = { live: string | null; dev: string[]; liveLogSources: string[] };
/** People's rights by email (not ready before migration 0040), whether mail is read, and the project's address. */
type Mail = { ready: boolean; enabled: boolean; roles: Record<number, MailRole | null>; address: string | null };
/** Its apps for those signed in to the admin only (src/lib/project-signin.ts; not ready before migration 0058). */
type Signin = { ready: boolean; on: boolean };

const ACTIONS: Record<string, string> = {
  ticket: "filed a request",
  comment: "commented",
  start: "started an agent",
  chat: "asked the chat",
  message: "wrote to",
  delete: "deleted their request",
  restart: "restarted the test version",
  skip: "skipped the planning of their request",
  plan: "Plan ready (the planning conversation finished)",
  approve: "Plan approved",
  sendback: "Plan sent back",
  limited: "was slowed down (too many)",
  invited: "Invited",
  role: "Role changed",
  revoked: "Access ended",
  relinked: "New link",
  mail: "Right by email changed",
};

function RoleSelect({ value, onChange, disabled, id }: { value: string; onChange: (r: PortalRole) => void; disabled?: boolean; id?: string }) {
  return (
    <select
      id={id}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as PortalRole)}
      title={PORTAL_ROLE_HELP[value as PortalRole]}
      className="h-8 rounded-md border bg-background px-2 text-sm"
    >
      {PORTAL_ROLES.map((r) => (
        <option key={r} value={r}>
          {PORTAL_ROLE_LABELS[r]}
        </option>
      ))}
    </select>
  );
}

/**
 * A project's Access tab: the people who may manage it from outside the server, through the project portal
 * (/portal). Each has a link of their own (shown once), a role, and can be cut off; below, what they did.
 */
export function AccessPanel({ slug, users, audit, sharing, shown, oneAtATime, signin, mail }: { slug: string; users: User[]; audit: Audit[]; sharing: Sharing; shown: Shown; oneAtATime: boolean; signin: Signin; mail: Mail }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<PortalRole>("ticket");
  // the link just made, with whose it is: it can't be shown again
  const [link, setLink] = useState<{ who: string; url: string } | null>(null);
  // whose right by email is being edited (its form under their row)
  const [mailOf, setMailOf] = useState<number | null>(null);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied");
    } catch {
      toast.error("Couldn't copy: select it and copy it by hand");
    }
  };
  const after = () => router.refresh();

  const invite = () =>
    start(async () => {
      const r = await inviteAction(slug, { name, email, role });
      if ("error" in r) {
        toast.error(r.error);
        return;
      }
      setLink({ who: name.trim(), url: r.link });
      setName("");
      setEmail("");
      after();
    });

  return (
    <div className="max-w-4xl space-y-8">
      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-semibold">Outside access</h2>
          <p className="text-sm text-muted-foreground">
            People you invite manage this project from{" "}
            <a className="underline underline-offset-2" href={`${BASE_PATH}/portal`} target="_blank" rel="noreferrer">
              the portal
            </a>
            , without an account on this server: they see its tickets in plain words, ask for changes and ask questions about it. Never the code, the
            terminals or the other projects: someone on several of your projects gets a link from each, and the portal keeps them all. Someone
            who can start work starts an agent on the project, as you do from Tasks: give that only to people you&apos;d give the project itself to.
          </p>
        </div>
        <form
          className="flex flex-wrap items-end gap-3 rounded-lg border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            invite();
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="portal-name">Name</Label>
            <Input id="portal-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ana" maxLength={80} required className="h-8 w-44" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="portal-email">Email (a note for you)</Label>
            <Input id="portal-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="optional" className="h-8 w-56" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="portal-role">Access</Label>
            <div>
              <RoleSelect id="portal-role" value={role} onChange={setRole} />
            </div>
          </div>
          <Button type="submit" size="sm" disabled={pending || !name.trim()}>
            Invite
          </Button>
          <p className="basis-full text-xs text-muted-foreground">{PORTAL_ROLE_HELP[role]}</p>
        </form>

        {link && (
          <div className="space-y-2 rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3">
            <p className="text-sm">
              <strong>{link.who}</strong>&apos;s link. Send it to them yourself: it is shown this once, and whoever has it has their access.
            </p>
            <div className="flex gap-2">
              <Input readOnly value={link.url} className="h-8 font-mono text-xs" onFocus={(e) => e.target.select()} />
              <Button size="sm" variant="outline" onClick={() => copy(link.url)}>
                <Copy className="size-4" /> Copy
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setLink(null)}>
                Done
              </Button>
            </div>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">People ({users.filter((u) => !u.revokedAt).length})</h2>
        <ProjectAddress address={mail.address} ready={mail.ready} enabled={mail.enabled} />
        {users.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nobody outside has access to this project.</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {users.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className={`truncate text-sm font-medium ${u.revokedAt ? "text-muted-foreground line-through" : ""}`}>
                    {u.name}
                    {u.email && <span className="ml-2 font-normal text-muted-foreground">{u.email}</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {u.revokedAt
                      ? `Access ended ${formatRelativeTime(u.revokedAt)}`
                      : u.lastSeenAt
                        ? `Last here ${formatRelativeTime(u.lastSeenAt)}`
                        : "Hasn't opened the link yet"}
                    {" · "}invited {formatRelativeTime(u.createdAt)}
                    {u.createdBy ? ` by ${u.createdBy}` : ""}
                  </p>
                </div>
                {!u.revokedAt && mail.ready && (
                  <MailRightButton
                    role={mail.roles[u.id] ?? null}
                    effective={mail.roles[u.id] && !portalMailRight({ mailRole: mail.roles[u.id], role: u.role, revoked: false }) ? "nothing while they can only look" : null}
                    open={mailOf === u.id}
                    disabled={pending}
                    onToggle={() => setMailOf(mailOf === u.id ? null : u.id)}
                  />
                )}
                {!u.revokedAt && (
                  <RoleSelect
                    value={u.role}
                    disabled={pending}
                    onChange={(r) =>
                      start(async () => {
                        await setRoleAction(slug, u.id, r);
                        after();
                      })
                    }
                  />
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  title="A new link for them: the one they have stops working"
                  onClick={() => {
                    if (!confirm(`Make a new link for ${u.name}? The one they have stops working${u.revokedAt ? ", and their access comes back" : ""}.`)) return;
                    start(async () => {
                      const r = await relinkAction(slug, u.id);
                      if ("error" in r) toast.error(r.error);
                      else setLink({ who: u.name, url: r.link });
                      after();
                    });
                  }}
                >
                  <Link2 className="size-4" /> New link
                </Button>
                {!u.revokedAt && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    className="text-destructive"
                    onClick={() => {
                      if (!confirm(`End ${u.name}'s access? Their link stops working at once.`)) return;
                      start(async () => {
                        await revokeAction(slug, u.id);
                        after();
                      });
                    }}
                  >
                    <UserX className="size-4" /> End access
                  </Button>
                )}
                {mailOf === u.id && !u.revokedAt && (
                  <MailRightForm
                    name={u.name}
                    email={u.email}
                    role={mail.roles[u.id] ?? null}
                    canDelegate={false}
                    onClose={() => setMailOf(null)}
                    onSave={async (r, address) => {
                      const res = await setMailRoleAction(slug, u.id, { role: r, email: address });
                      if ("error" in res) return res.error;
                      after();
                      return null;
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Who can open its apps</h2>
        <ul className="divide-y rounded-lg border">
          <li className="flex items-start gap-3 px-3 py-2">
            <input
              id="signin-required"
              type="checkbox"
              className="mt-1"
              checked={signin.on}
              disabled={pending || !signin.ready}
              onChange={(e) => {
                const on = e.target.checked;
                start(async () => {
                  const r = await setSigninAction(slug, on);
                  if (r.ok) toast.success(on ? "Its apps are now for those signed in only" : "Its apps are public again");
                  else toast.error(r.message);
                  after();
                });
              }}
            />
            <label htmlFor="signin-required" className="min-w-0 flex-1 cursor-pointer">
              <span className="block text-sm font-medium">Only for those signed in to this admin</span>
              <span className="block text-xs text-muted-foreground">
                {signin.ready
                  ? <>Off, anyone with the address opens its apps at /projects/{slug}, as before. On, nginx asks this admin first and sends anyone not signed in to its login, so the people you invite to the portal can&apos;t open them either. For a dev server or anything not meant for the public; a site with a public page (a status page) or a login of its own for its users stays off. Its apps run by a command are behind the sign-in either way. Saving reloads nginx.</>
                  : "Not ready on this server: its database change (migration 0058) hasn't run yet. Every project's apps are public until then."}
              </span>
            </label>
          </li>
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">How its tickets are worked</h2>
        <ul className="divide-y rounded-lg border">
          <li className="flex items-start gap-3 px-3 py-2">
            <input
              id="one-at-a-time"
              type="checkbox"
              className="mt-1"
              checked={oneAtATime}
              disabled={pending}
              onChange={(e) => {
                const on = e.target.checked;
                start(async () => {
                  await setOneAtATimeAction(slug, on);
                  after();
                });
              }}
            />
            <label htmlFor="one-at-a-time" className="min-w-0 flex-1 cursor-pointer">
              <span className="block text-sm font-medium">One ticket at a time</span>
              <span className="block text-xs text-muted-foreground">
                While a ticket is in progress and its agent is still there, no other is claimed (agents&apos; claim_task), delegated (the Tasks tab) or started from the portal: the answer names the one under way. All of the project&apos;s tickets, not only the portal&apos;s. For a project with one dev run and a release to test: agents work in order, nothing lands on top of a half-built change.
              </span>
            </label>
          </li>
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">What the portal shows</h2>
        <p className="text-sm text-muted-foreground">
          Besides the requests and the chat: where the project can be seen, and its logs. Each is off until you turn it on, for everyone with access.
        </p>
        <ul className="divide-y rounded-lg border">
          {(
            [
              {
                key: "showLive",
                label: "The live site's address",
                hint: shown.live ? shown.live : "None set: the Production tab's URL goes here.",
              },
              {
                key: "showDev",
                label: "The test version on this server",
                hint: shown.dev.length ? shown.dev.join(", ") : "No app has a port yet (the Scripts tab): there's nothing to link to.",
              },
              {
                key: "liveLogs",
                label: "The live site's log",
                hint: shown.liveLogSources.length ? `What ${shown.liveLogSources.join(" and ")} reports from production: errors, failed builds, by issue.` : "Nothing collects it yet: link the project to Vercel or Railway first.",
              },
              {
                key: "devLogs",
                label: "The test version's log",
                hint: "The output of the dev run on this server, its last lines. Obvious secrets are masked, but a log can say a lot: for people you trust.",
              },
              {
                key: "devRestart",
                label: "Let them restart the test version",
                hint: shown.dev.length
                  ? "A button on the portal, for the people who can file requests: it stops the dev run, clears its build cache (.next) and starts it again, for when the test version is stuck. A few times an hour each."
                  : "No app has a port yet (the Scripts tab): there's no dev run to restart.",
              },
            ] as { key: keyof Sharing; label: string; hint: string }[]
          ).map((row) => (
            <li key={row.key} className="flex items-start gap-3 px-3 py-2">
              <input
                id={`share-${row.key}`}
                type="checkbox"
                className="mt-1"
                checked={sharing[row.key]}
                disabled={pending}
                onChange={(e) => {
                  const on = e.target.checked;
                  start(async () => {
                    await setSharingAction(slug, { [row.key]: on });
                    after();
                  });
                }}
              />
              <label htmlFor={`share-${row.key}`} className="min-w-0 flex-1 cursor-pointer">
                <span className="block text-sm font-medium">{row.label}</span>
                <span className="block text-xs break-all text-muted-foreground">{row.hint}</span>
              </label>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Chrome side panel</h2>
        <p className="text-sm text-muted-foreground">
          The portal works in any browser, and Chrome can install it as an app (its address bar&apos;s Install button). The Spiridush Portal extension
          puts it in Chrome&apos;s side panel and adds the page the person is on (address and screenshot) to a request. Until it is in the Chrome Web
          Store, it loads from chrome://extensions with Developer mode on (Load unpacked): fine for you, not for a non-technical user.
        </p>
        <Button size="sm" variant="outline" nativeButton={false} render={<a href={`${BASE_PATH}/api/portal-extension`} download />}>
          <Download className="size-4" /> Download the extension
        </Button>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Activity</h2>
        {audit.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing yet.</p>
        ) : (
          <ul className="divide-y rounded-lg border text-sm">
            {audit.map((a) => (
              <li key={a.id} className="flex flex-wrap items-baseline gap-x-2 px-3 py-1.5">
                <span className="w-24 shrink-0 text-xs text-muted-foreground" title={new Date(a.at).toLocaleString()}>
                  {formatRelativeTime(a.at)}
                </span>
                <span className="min-w-0 flex-1 break-words">
                  {a.who ? <strong>{a.who} </strong> : null}
                  {ACTIONS[a.action] ?? a.action}
                  {a.taskId ? ` (#${a.taskId})` : ""}
                  {a.detail ? <span className="text-muted-foreground">: {a.detail}</span> : null}
                </span>
                {a.ip && <span className="text-xs text-muted-foreground">{a.ip}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

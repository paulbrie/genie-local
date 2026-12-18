"use client";

import { Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useState, useTransition } from "react";
import { toast } from "sonner";

import { addUserAction, removeUserAction, setUserEnabledAction, setUserMailRoleAction, setUserRoleAction } from "@/app/settings/users/actions";
import { CopyButton, MailRightButton, MailRightForm } from "@/components/mail-requests/mail-right";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AdminUser } from "@/db/schema";
import { confirmDialog } from "@/lib/ask";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import type { MailRole } from "@/lib/mail-requests/core";

/** Users' rights by email (null before migration 0040: "not ready"), and the server's address when known. */
type MailRights = { ready: boolean; roles: Record<number, MailRole | null>; mailbox: string | null };

/**
 * Users' roles (migration 0044; not ready before): an admin answers the Chief of Staff's decisions and sets roles, a
 * member sees them read-only. `canSet`: the one looking is an admin; `me`: their own row, whose admin role they keep.
 */
type Roles = { ready: boolean; of: Record<number, "admin" | "member">; canSet: boolean; me: number | null };

/** The Users page: add a person (email + name), enable / disable, remove; their role; their right by email. */
export function UsersManager({ users, mail, roles }: { users: AdminUser[]; mail: MailRights; roles: Roles }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [isPending, startTransition] = useTransition();
  // the user whose right by email is being edited (its form in a row under theirs)
  const [editing, setEditing] = useState<number | null>(null);

  function add(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const res = await addUserAction({ email, name });
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success(`Added ${email.trim().toLowerCase()}`);
      setEmail("");
      setName("");
    });
  }

  function setRole(u: AdminUser, role: "admin" | "member") {
    startTransition(async () => {
      const r = await setUserRoleAction(u.id, role);
      if (!r.ok) {
        toast.error(r.error);
        return;
      }
      toast.success(`${u.name} is ${role === "admin" ? "an admin" : "a member"} now`);
      router.refresh();
    });
  }

  function toggle(u: AdminUser) {
    startTransition(async () => {
      await setUserEnabledAction(u.id, !u.enabled);
      toast.success(`${u.enabled ? "Disabled" : "Enabled"} ${u.email}`);
    });
  }

  async function remove(u: AdminUser) {
    if (
      !(await confirmDialog(`Remove ${u.email}? They won't be able to sign in with Google here.`, {
        title: "Remove this user?",
        confirmLabel: "Remove",
        destructive: true,
      }))
    ) {
      return;
    }
    startTransition(async () => {
      await removeUserAction(u.id);
      toast.success(`Removed ${u.email}`);
    });
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardContent>
          <form onSubmit={add} className="flex flex-wrap items-end gap-3">
            <div className="min-w-56 flex-1 space-y-1">
              <Label htmlFor="user-email">Google account email</Label>
              <Input
                id="user-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                autoComplete="off"
                required
              />
            </div>
            <div className="min-w-44 flex-1 space-y-1">
              <Label htmlFor="user-name">Name</Label>
              <Input id="user-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" required />
            </div>
            <Button type="submit" disabled={isPending}>
              <Plus className="size-4" /> Add
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            <strong className="font-medium text-foreground">By email</strong>: whether a user&apos;s mail to this server
            {mail.mailbox ? (
              <>
                {" "}(<code className="text-xs">{mail.mailbox}</code>
                <span className="mx-1 inline-block align-middle">
                  <CopyButton text={mail.mailbox} />
                </span>
                , or +project before the @)
              </>
            ) : null}{" "}
            becomes a request, on any project. Off for everyone until you set it; the log is in{" "}
            <Link className="underline underline-offset-2" href="/settings/email">
              Settings → Email
            </Link>
            . It goes by the user&apos;s address: whoever owns it gets the right.
          </p>
          <p className="text-sm text-muted-foreground">
            <strong className="font-medium text-foreground">Role</strong>: an admin answers the Chief of Staff&apos;s
            decisions and sets roles; a member sees the decisions and can&apos;t answer them. Both have the rest of the
            admin, its terminals included. Someone added from now on is a member until an admin makes them one; the
            shared password login is always an admin.
          </p>
          {users.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No users yet: nobody can sign in with Google here until you add them.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Email</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead>Last login</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>By email</TableHead>
                  <TableHead className="text-right">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {users.map((u) => (
                  <Fragment key={u.id}>
                    <TableRow className={u.enabled ? undefined : "text-muted-foreground"}>
                      <TableCell className="text-xs">{u.email}</TableCell>
                      <TableCell>{u.name}</TableCell>
                      <TableCell>
                        {u.enabled ? (
                          <span className="font-medium text-emerald-700 dark:text-emerald-400">Enabled</span>
                        ) : (
                          <span>Disabled</span>
                        )}
                      </TableCell>
                      <TableCell title={u.lastLoginAt ? formatDateTime(u.lastLoginAt) : undefined}>
                        {u.lastLoginAt ? formatRelativeTime(u.lastLoginAt) : "never"}
                      </TableCell>
                      <TableCell>
                        {!roles.ready ? (
                          <span className="text-xs text-muted-foreground">not ready</span>
                        ) : roles.canSet && roles.me !== u.id ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isPending}
                            onClick={() => setRole(u, roles.of[u.id] === "admin" ? "member" : "admin")}
                            title={roles.of[u.id] === "admin" ? "Make a member: sees the decisions, can't answer them" : "Make an admin: answers the Chief of Staff's decisions"}
                          >
                            {roles.of[u.id] === "admin" ? "Admin" : "Member"}
                          </Button>
                        ) : (
                          <span>{roles.of[u.id] === "admin" ? "Admin" : "Member"}</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {mail.ready ? (
                          <MailRightButton
                            role={mail.roles[u.id] ?? null}
                            effective={u.enabled || !mail.roles[u.id] ? null : "nothing while disabled"}
                            open={editing === u.id}
                            onToggle={() => setEditing(editing === u.id ? null : u.id)}
                          />
                        ) : (
                          <span className="text-xs text-muted-foreground">not ready</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap">
                        <Button size="sm" variant="outline" disabled={isPending} onClick={() => toggle(u)}>
                          {u.enabled ? "Disable" : "Enable"}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ml-1"
                          disabled={isPending}
                          onClick={() => void remove(u)}
                          aria-label={`Remove ${u.email}`}
                          title="Remove"
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </TableCell>
                    </TableRow>
                    {editing === u.id && (
                      <TableRow className="hover:bg-transparent">
                        <TableCell colSpan={7} className="whitespace-normal">
                          <MailRightForm
                            name={u.name}
                            email={u.email}
                            role={mail.roles[u.id] ?? null}
                            canDelegate
                            fixedEmail
                            className="mr-editor-in-table"
                            onClose={() => setEditing(null)}
                            onSave={async (role) => {
                              const r = await setUserMailRoleAction(u.id, role);
                              if (!r.ok) return r.error;
                              router.refresh();
                              return null;
                            }}
                          />
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

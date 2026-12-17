"use client";

import { Check, Copy, Mail } from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ADDRESS_WARNING, DELEGATE_ADMINS_ONLY, MAIL_ROLE_HELP, MAIL_ROLE_LABELS, normalizeAddress, type MailRole } from "@/lib/mail-requests/core";

import "./mail-requests.css";

/** A tooltip whose trigger is `children`'s own element, described to screen readers (the shared tooltip). */
export function Tip({ text, children }: { text: React.ReactNode; children: React.ReactElement }) {
  const id = useId();
  return (
    <Tooltip>
      <TooltipTrigger render={children} aria-describedby={id} />
      <TooltipContent id={id} role="tooltip" className="mr-tip">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/** Copies `text`, saying so; a small icon button, its label in a tooltip. */
export function CopyButton({ text, label = "Copy the address" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      toast.success("Copied");
      setTimeout(() => setDone(false), 1500);
    } catch {
      toast.error("Couldn't copy: select it and copy it by hand");
    }
  };
  return (
    <Tip text={label}>
      <Button type="button" size="icon-sm" variant="outline" onClick={copy} aria-label={label}>
        {done ? <Check /> : <Copy />}
      </Button>
    </Tip>
  );
}

/** The project's address, or what to do to have one. */
export function ProjectAddress({ address, ready, enabled }: { address: string | null; ready: boolean; enabled: boolean }) {
  if (!ready) return <p className="mr-small">By email: not ready on this server yet (its database change hasn&apos;t run).</p>;
  return (
    <div className="mr-project-address">
      <Mail className="size-4 text-muted-foreground" aria-hidden />
      {address ? (
        <>
          <span className="mr-muted">Requests by email to</span>
          <code className="mr-address">{address}</code>
          <CopyButton text={address} />
          {!enabled && (
            <span className="mr-small">
              Not read yet: email is off in{" "}
              <Link className="underline underline-offset-2" href="/settings/email">
                Settings → Email
              </Link>
              .
            </span>
          )}
        </>
      ) : (
        <span className="mr-muted">
          Requests by email: the address shows once it&apos;s looked up in{" "}
          <Link className="underline underline-offset-2" href="/settings/email">
            Settings → Email
          </Link>
          .
        </span>
      )}
    </div>
  );
}

const OPTIONS: (MailRole | "off")[] = ["off", "ticket", "delegate"];

type RightProps = {
  name: string;
  email: string | null;
  role: MailRole | null;
  /** What the right gives now, when less than set (a portal person who can only look). */
  effective?: string | null;
  canDelegate: boolean;
  /** The address can't be changed here (an admin user's is their sign-in address). */
  fixedEmail?: boolean;
  disabled?: boolean;
  onSave: (role: MailRole | null, email: string) => Promise<string | null>;
};

/** "By email: Can ask": the button that opens a person's editor; its tooltip says what the right does. */
export function MailRightButton({ role, effective, open, disabled, onToggle }: { role: MailRole | null; effective?: string | null; open: boolean; disabled?: boolean; onToggle: () => void }) {
  return (
    <Tip text={role ? `${MAIL_ROLE_HELP[role]}${effective ? ` For now: ${effective}.` : ""}` : "Their mail is ignored. Click to give them a right by email."}>
      <button type="button" className="mr-right-button" data-on={role ? "" : undefined} aria-expanded={open} disabled={disabled} onClick={onToggle}>
        <Mail aria-hidden />
        By email: {role ? MAIL_ROLE_LABELS[role] : "Off"}
        {effective ? " *" : ""}
      </button>
    </Tip>
  );
}

/**
 * A person's right by email: their address (checked: one plain address), the right, and the warning that whoever
 * owns the address gets it. `delegate` ("Can ask and start work") only when `canDelegate` (admin users, for now),
 * else listed but not offered, saying why.
 */
export function MailRightForm({ name, email, role, canDelegate, fixedEmail, onSave, onClose, className }: RightProps & { onClose: () => void; className?: string }) {
  const [value, setValue] = useState<MailRole | "off">(role ?? "off");
  const [address, setAddress] = useState(email ?? "");
  const [busy, setBusy] = useState(false);
  const ids = { address: useId(), right: useId(), warn: useId(), why: useId() };
  const valid = value === "off" || normalizeAddress(address) !== null;

  const save = async () => {
    setBusy(true);
    const error = await onSave(value === "off" ? null : value, address);
    setBusy(false);
    if (error) {
      toast.error(error);
      return;
    }
    toast.success(value === "off" ? `${name}: email off` : `${name}: ${MAIL_ROLE_LABELS[value]} by email`);
    onClose();
  };

  return (
    <form
      className={className ? `mr-editor ${className}` : "mr-editor"}
      aria-label={`${name}'s right by email`}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="mr-editor-field" data-grow>
        <Label htmlFor={ids.address}>{name}&apos;s address</Label>
        <Input
          id={ids.address}
          type="email"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          readOnly={fixedEmail}
          placeholder="name@example.com"
          className="h-8"
          aria-invalid={!valid || undefined}
          aria-describedby={ids.warn}
          autoComplete="off"
          autoFocus={!fixedEmail}
        />
      </div>
      <div className="mr-editor-field">
        <Label htmlFor={ids.right}>By email</Label>
        <div>
          <select id={ids.right} className="mr-select" value={value} onChange={(e) => setValue(e.target.value as MailRole | "off")} aria-describedby={ids.why} autoFocus={fixedEmail}>
            {OPTIONS.map((o) => (
              <option key={o} value={o} disabled={o === "delegate" && !canDelegate}>
                {MAIL_ROLE_LABELS[o]}
                {o === "delegate" && !canDelegate ? " (users of this server only, for now)" : ""}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="mr-editor-actions">
        <Button type="submit" size="sm" disabled={busy || !valid}>
          Save
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
      <p id={ids.why} className="mr-hint">
        {MAIL_ROLE_HELP[value]}
        {!canDelegate ? ` ${DELEGATE_ADMINS_ONLY}` : ""}
      </p>
      {value !== "off" && (
        <p id={ids.warn} className="mr-warn">
          {valid ? ADDRESS_WARNING : "That isn't one plain address (name@example.com)."}
        </p>
      )}
    </form>
  );
}

/** The button and, opened, the form below it (in a list whose rows wrap: the form takes a line of its own). */
export function MailRightEditor(props: RightProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <MailRightButton role={props.role} effective={props.effective} open={open} disabled={props.disabled} onToggle={() => setOpen((o) => !o)} />
      {open && <MailRightForm {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

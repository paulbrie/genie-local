"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import { setAppCommandAction } from "@/app/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { RunProposal } from "@/lib/app-command-core";

import "./app-command.css";

/**
 * The command an app with no package.json runs (src/lib/app-command-core.ts): what's set, or what its folder suggests.
 * Nothing runs from here: Save (or Use it) stores the command, which then shows as the `start` script above, with
 * Run, Stop, Restart and its logs. The page refreshes from the action (revalidatePath).
 */
export function AppCommandForm({
  projectSlug,
  appId,
  command,
  proposal,
  suggestedPort,
  port,
  mount,
  unused = false,
}: {
  projectSlug: string;
  appId: number;
  /** what's set (apps.run_command), or null */
  command: string | null;
  /** what the folder suggests, when nothing is set */
  proposal: RunProposal | null;
  /** a port to give with the proposal, when the app has none */
  suggestedPort: number | null;
  port: number | null;
  /** its path through nginx, e.g. /projects/rts */
  mount: string;
  /** it has a package.json now: its scripts run, the command doesn't (its route is still the command's until cleared) */
  unused?: boolean;
}) {
  const [editing, setEditing] = useState(command === null);
  const [value, setValue] = useState(command ?? proposal?.command ?? "");
  const [isPending, startTransition] = useTransition();

  function save(next: string | null, withPort: number | null) {
    startTransition(async () => {
      try {
        const res = await setAppCommandAction(projectSlug, appId, next, withPort);
        if (res.ok) {
          toast.success(next === null ? "Command cleared — nginx reloaded" : "Command saved — Run it from the start script");
          setEditing(next === null);
          if (next === null) setValue(proposal?.command ?? "");
        } else {
          toast.error(res.message);
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
    });
  }

  const usingProposal = proposal !== null && value.trim() === proposal.command;
  const portToGive = port === null ? suggestedPort : null;

  return (
    <div className="appcmd">
      <div className="appcmd-label">Run command{unused ? "" : " · no package.json"}</div>
      {unused && (
        <p className="appcmd-warn">
          It has a package.json now: its scripts run, not this command. Clear it to route the app as before.
        </p>
      )}
      {!editing && command !== null ? (
        <div className="appcmd-row">
          <code className="appcmd-code">{command}</code>
          <Button size="sm" variant="outline" className="h-7" disabled={isPending} onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Button size="sm" variant="outline" className="h-7" disabled={isPending} onClick={() => save(null, null)}>
            Clear
          </Button>
        </div>
      ) : (
        <>
          {proposal && command === null && (
            <p className="appcmd-note">
              Suggested from {proposal.reason}
              {portToGive !== null ? `, on port ${portToGive}` : ""}. Nothing runs until you save it and click Run.
            </p>
          )}
          <div className="appcmd-row">
            <Input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && value.trim()) save(value, usingProposal ? portToGive : null);
              }}
              placeholder="e.g. node server.js"
              className="appcmd-input"
              aria-label={`Run command for ${projectSlug}`}
              spellCheck={false}
            />
            <Button
              size="sm"
              variant="outline"
              className="h-7"
              disabled={isPending || !value.trim()}
              onClick={() => save(value, usingProposal ? portToGive : null)}
            >
              {isPending ? "Saving…" : usingProposal && command === null ? "Use it" : "Save"}
            </Button>
            {command !== null && (
              <Button
                size="sm"
                variant="ghost"
                className="h-7"
                disabled={isPending}
                onClick={() => {
                  setValue(command);
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
            )}
          </div>
          {proposal && !proposal.readsPort && usingProposal && (
            <p className="appcmd-warn">
              It doesn&apos;t read PORT: give the app the port it listens on{proposal.port ? ` (${proposal.port})` : ""}.
            </p>
          )}
        </>
      )}
      <p className="appcmd-note">
        Runs with sh in the app&apos;s folder, PORT set to its port. Opened at {mount}/ with the prefix stripped, for
        people signed in to the admin only.
      </p>
    </div>
  );
}

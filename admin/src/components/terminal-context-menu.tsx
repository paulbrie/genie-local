"use client";

import { Crown, SquareTerminal, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { killSession } from "@/components/terminal-dock";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { BASE_PATH } from "@/lib/config";
import { CHIEF_TITLE, chiefFirst } from "@/lib/chief-of-staff";
import { liveTerminals, openTerminal, setLiveTerminals } from "@/store/terminals";
import { confirmDialog } from "@/lib/ask";

/**
 * Make `name` the Chief of Staff (`on`; the one before stops being it) or take it off (lib/chief-of-staff.ts): kept on
 * its tmux session, for every browser. The lists show it at once; false (and a toast) when the server refused.
 */
export async function setChiefOfStaff(name: string, on: boolean): Promise<boolean> {
  try {
    const res = await fetch(`${BASE_PATH}/api/terminals/${encodeURIComponent(name)}/chief`, { method: on ? "PUT" : "DELETE" });
    const json = (await res.json().catch(() => ({}))) as { chief?: string | null; error?: string };
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    const chief = json.chief ?? null;
    setLiveTerminals(chiefFirst(liveTerminals.getValue().map((t) => ({ ...t, chief: t.name === chief })), (t) => t.chief));
    return true;
  } catch (e) {
    toast.error(`Couldn't ${on ? `make ${name} the ${CHIEF_TITLE}` : `take ${name} off as ${CHIEF_TITLE}`}: ${(e as Error).message}`);
    return false;
  }
}

/**
 * Right-click on a terminal in the sidebar (and Home's Terminals widget, the Terminals page): Open it, make it the
 * Chief of Staff or take it off, or Kill it (its tmux session, and whatever runs in it, a Claude session included),
 * after a confirm.
 */
export function TerminalContextMenu({
  name,
  claude,
  chief = false,
  onNavigate,
  children,
}: {
  name: string;
  /** a Claude session runs in it: said in the confirm */
  claude: boolean;
  /** it's the Chief of Staff now */
  chief?: boolean;
  onNavigate: () => void;
  children: React.ReactNode;
}) {
  async function kill() {
    const what = claude ? "The Claude session in it ends" : "Running processes will stop";
    if (!(await confirmDialog(`Delete terminal "${name}"? ${what}.`, { confirmLabel: "Delete", destructive: true }))) return;
    // Gone from the sidebar now, not at the next poll.
    if (await killSession(name)) setLiveTerminals(liveTerminals.getValue().filter((t) => t.name !== name));
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        <ContextMenuLabel className="truncate">{name}</ContextMenuLabel>
        <ContextMenuItem
          onClick={() => {
            openTerminal(name);
            onNavigate();
          }}
        >
          <SquareTerminal /> Open
        </ContextMenuItem>
        <ContextMenuItem
          onClick={() => void setChiefOfStaff(name, !chief)}
          title={
            chief
              ? "It stops coming first and having a row of its own"
              : "First in every list of terminals, with a row of its own in the sidebar; one at a time"
          }
        >
          <Crown /> {chief ? `Remove as ${CHIEF_TITLE}` : `Set as ${CHIEF_TITLE}`}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onClick={() => void kill()}>
          <Trash2 /> Delete terminal…
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

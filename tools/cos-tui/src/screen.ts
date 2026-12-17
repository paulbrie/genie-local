// Reading a Claude Code screen, as the admin does (lib/terminals.ts classify): whether it is mid-turn, at its prompt,
// or blocked on a choice (a permission, a plan to approve, a question with options), and the lines of that choice.
// Pure, so screen.test.ts runs it directly.

import { clean } from "./clean.ts";

const WORKING = /esc to interrupt/i;
// the `❯` pointing at a numbered option, a "do you want to proceed", the folder-trust dialog
const CHOICE = /❯\s+\d+\.\s|Do you want to proceed|Would you like to proceed|I trust this folder|Enter to confirm · Esc to cancel/i;

export type ScreenState = "working" | "prompt" | "ready";

/** What a Claude Code screen shows: working, a choice that waits, or its ready prompt. */
export function screenState(content: string): ScreenState {
  const text = clean(content);
  if (WORKING.test(text)) return "working";
  if (CHOICE.test(text)) return "prompt";
  return "ready";
}

/** The lines of a choice on screen, from the box or question above its options down: at most `max`, cleaned. */
export function promptLines(content: string, max = 14): string[] {
  const lines = clean(content)
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  // from the last horizontal rule or box top above the choice, else the last `max` lines
  let start = Math.max(0, lines.length - max);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) {
    if (/^\s*[╭┌─━]{3,}/.test(lines[i]) || /^\s*[─━]{10,}\s*$/.test(lines[i])) {
      start = Math.max(i, lines.length - max);
      break;
    }
  }
  return lines
    .slice(start)
    .map((l) => l.replace(/^[│┃|]\s?|\s?[│┃|]$/g, "").replace(/[╭╮╰╯─━┌┐└┘]{3,}/g, "").trimEnd())
    .filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim()));
}

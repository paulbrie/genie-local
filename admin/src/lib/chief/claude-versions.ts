// Pure and client-safe: the specific Claude versions the Chief of Staff can run on, besides Claude Code's aliases
// (opus, sonnet, … which follow the CLI's own default for that family). One list: the picker, the validation and the
// saved preference all read it, so free text never reaches `claude --model`.

export const CLAUDE_VERSIONS = [
  { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
] as const;

export type ClaudeVersion = (typeof CLAUDE_VERSIONS)[number]["id"];

export const isClaudeVersion = (v: unknown): v is ClaudeVersion =>
  typeof v === "string" && CLAUDE_VERSIONS.some(m => m.id === v);

export const claudeVersionLabel = (id: ClaudeVersion) => CLAUDE_VERSIONS.find(m => m.id === id)!.label;

/** What Claude Code's alias resolves to on this server, where known (Claude Code 2.1.358: opus is 5.5). */
export const ALIAS_DEFAULT: Partial<Record<string, string>> = { opus: "5.5" };

/** The picker's text for an alias: it follows Claude Code's default for the family. */
export const aliasOptionLabel = (alias: string, name: string) =>
  `Claude ${name} (Claude Code's default${ALIAS_DEFAULT[alias] ? `, ${ALIAS_DEFAULT[alias]} here` : ""})`;

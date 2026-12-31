// Types for parse.mjs (plain JS: the browser and the local-genie MCP server import it).

export type MentionToken = { start: number; end: number; query: string; quoted: boolean };
export type ParsedMention = { start: number; end: number; raw: string; path: string };
export function isMentionSecret(rel: string): boolean;
export function isMentionable(p: string): boolean;
export function formatMention(p: string, opts?: { open?: boolean }): string;
export function parseMentions(text: string): ParsedMention[];
export function mentionedPaths(text: string, max?: number): string[];
export function activeMention(text: string, caret: number): MentionToken | null;
export function insertMention(text: string, tok: MentionToken, chosen: string, isDir: boolean): { text: string; caret: number };

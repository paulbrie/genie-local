// Types for core.mjs (plain JS so the local-genie MCP server can import it).

export * from "./parse.mjs";

export type MentionBases = { projectsRoot: string; genieRoot: string; genieName: string; genieAliases?: string[] };
export const DEFAULT_GENIE_NAME: string;
export const LEGACY_GENIE_NAMES: string[];
export function isGenieName(name: string, bases: MentionBases): boolean;
export type ResolvedMention = { abs: string; kind: "file" | "dir"; root: string; rel: string };

export function mentionBases(env?: Record<string, string | undefined>): MentionBases;
export function rootOfName(name: string, bases?: MentionBases): Promise<string | null>;
export function resolveMention(mention: string, opts?: { project?: string | null; bases?: MentionBases }): Promise<ResolvedMention | null>;


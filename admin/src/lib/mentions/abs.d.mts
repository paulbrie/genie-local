// Types for abs.mjs.
export type AbsResolved = { abs: string; kind: "file" | "dir"; root: string; rel: string };
export function isAbsMention(p: string): boolean;
export function absRoots(env?: Record<string, string | undefined>): string[];
export function expandHome(p: string, env?: Record<string, string | undefined>): string | null;
export function absHasSecret(abs: string, env?: Record<string, string | undefined>): boolean;
export function cleanAbs(p: string, env?: Record<string, string | undefined>): string | null;
export function resolveAbsMention(p: string, opts?: { env?: Record<string, string | undefined> }): Promise<AbsResolved | null>;

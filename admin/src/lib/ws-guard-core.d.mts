// Types for ws-guard-core.mjs (plain JS so server/ws-guard.mjs can import it).

export const UPSTREAM_HEADER: string;
export const HEALTH_PATH: string;
export const MAX_HEAD: number;
export type RequestHead = { method: string; target: string; version: string; headers: string[] };
export function headEnd(buf: Buffer): number;
export function parseRequestHead(text: string): RequestHead | null;
export function headerValue(headers: string[], name: string): string | null;
export function parseUpstream(value: string | null | undefined): { port: number; strip: string | null } | null;
export function stripTarget(target: string, prefix: string | null): string | null;
export function upstreamHead(req: RequestHead, target: string): string;
export function readAnswer(buf: Buffer): "more" | "not-http" | "too-big" | { end: number; status: number };
export function guardAnswer(status: number, body: string, type?: string): Buffer;
export function failureText(kind: string, port: number, ms: number): string;
export function pathOf(target: string): string;
export function recentlySilent(silentAt: Map<string, number>, key: string, now: number, ttlMs: number): boolean;

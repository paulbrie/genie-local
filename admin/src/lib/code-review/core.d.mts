// Types for core.mjs (kept as plain JS so the git hook can import it).

export type Severity = "high" | "medium" | "low";

export type ReviewSettings = {
  enabled: boolean;
  branches: string[];
  blockAt: Severity | "never";
  who: "both" | "agents" | "people";
  effort: "low" | "medium" | "high";
  skip: string[];
  timeoutSec: number;
  deepsec: boolean;
};

/** A review's finding: Claude's, or deepsec's (`source`). */
export type Finding = { severity: Severity; file: string; line?: number; title: string; detail: string; source?: "deepsec" };

export type PushLine = { localRef: string; localSha: string; remoteRef: string; branch: string; remoteSha: string | null };

export const SEVERITIES: Severity[];
export const DEFAULT_SETTINGS: ReviewSettings;
export const FINDINGS_SCHEMA: object;
export function withDefaults(s: Partial<ReviewSettings> | null | undefined): ReviewSettings;
export function globToRegExp(glob: string): RegExp;
export function branchSelected(branch: string, patterns: string[]): boolean;
export function pusherSelected(who: ReviewSettings["who"], isAgent: boolean): boolean;
export function parsePushLines(stdin: string): PushLine[];
export function verdictFor(findings: Finding[], blockAt: ReviewSettings["blockAt"]): "blocked" | "warned" | "passed";
export function reviewPrompt(o: { project: string; branch: string; commits: string[]; truncated: boolean }): string;
export function diffStats(diff: string): { files: number; added: number; removed: number };
export function describeReviewStep(block: unknown, repo?: string): string | null;
export function pushBudgetMs(settings: ReviewSettings | null | undefined): number;
export function deepsecFiles(changed: string[], skip: string[], max?: number): { files: string[]; of: number };
export function deepsecThinking(effort: ReviewSettings["effort"]): "low" | "medium" | "high";
export function deepsecFindings(records: unknown[], runId: string): Finding[];
export function deepsecRunId(output: string): string | null;
export function describeDeepsecLine(line: string): string | null;

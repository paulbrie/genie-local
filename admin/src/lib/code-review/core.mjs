// Review before push: the decisions, kept pure and in plain Node ESM so the git hook (scripts/review-hook.mjs) and the
// admin (src/lib/code-review) share them and the tests cover them. What a review is, where its settings and results
// live, and how the hook is installed: see src/lib/code-review/index.ts.

/** Severities, worst first. A setting's `blockAt` blocks a push with a finding this bad or worse. */
export const SEVERITIES = ["high", "medium", "low"];

/** The settings a repo starts with when review is turned on for it. */
export const DEFAULT_SETTINGS = {
  enabled: false,
  // which pushed branches are reviewed: globs, `*` within a segment and `**` across; "!pattern" leaves one out
  branches: ["main", "master"],
  // "high" | "medium" | "low": block at this severity or worse; "never": only warn
  blockAt: "high",
  // whose pushes: "both" | "agents" (Claude sessions) | "people"
  who: "both",
  // how hard Claude looks: "low" | "medium" | "high"
  effort: "medium",
  // files left out of the diff
  skip: ["package-lock.json", "**/package-lock.json", "*.lock", "**/*.lock", "pnpm-lock.yaml", "**/dist/**", "**/*.min.js", "**/*.map"],
  // past this the push goes through, with a note
  timeoutSec: 240,
  // also a security scan of the changed files with deepsec (tools/deepsec), alongside Claude's review
  deepsec: false,
};

export function withDefaults(s) {
  return { ...DEFAULT_SETTINGS, ...(s ?? {}) };
}

/** A glob as a RegExp: `**` any path, `*` within a segment, `?` one character. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      // "**/" also matches nothing, so "**/x" matches "x"
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i++;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Whether a branch is reviewed: it matches a pattern and no "!pattern". No patterns: none. */
export function branchSelected(branch, patterns) {
  const ins = patterns.filter((p) => p && !p.startsWith("!"));
  const outs = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  return ins.some((p) => globToRegExp(p).test(branch)) && !outs.some((p) => globToRegExp(p).test(branch));
}

/** Whether this pusher is one the settings review: agents run in a Claude session (CLAUDECODE is set). */
export function pusherSelected(who, isAgent) {
  return who === "both" || (who === "agents" ? isAgent : !isAgent);
}

const ZERO = /^0+$/;

/**
 * git's pre-push stdin ("<local ref> <local sha> <remote ref> <remote sha>" a line) as the pushes to look at:
 * deletions dropped, the branch named from the remote ref. `remoteSha` is null for a new branch.
 */
export function parsePushLines(stdin) {
  const out = [];
  for (const line of stdin.split("\n")) {
    const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
    if (!localSha || !remoteRef || ZERO.test(localSha)) continue; // a deletion: nothing to review
    out.push({
      localRef,
      localSha,
      remoteRef,
      branch: remoteRef.replace(/^refs\/heads\//, ""),
      remoteSha: !remoteSha || ZERO.test(remoteSha) ? null : remoteSha,
    });
  }
  return out;
}

/** What a review's findings mean for the push under these settings: "blocked", "warned" or "passed". */
export function verdictFor(findings, blockAt) {
  if (!findings.length) return "passed";
  if (blockAt === "never") return "warned";
  const limit = SEVERITIES.indexOf(blockAt);
  return findings.some((f) => SEVERITIES.indexOf(f.severity) !== -1 && SEVERITIES.indexOf(f.severity) <= limit) ? "blocked" : "warned";
}

/** The structured answer asked of Claude. */
export const FINDINGS_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: SEVERITIES },
          file: { type: "string" },
          line: { type: "integer" },
          title: { type: "string" },
          detail: { type: "string" },
        },
        required: ["severity", "file", "title", "detail"],
      },
    },
  },
  required: ["summary", "findings"],
};

/** The instructions for one review: the diff itself comes on stdin. */
export function reviewPrompt({ project, branch, commits, truncated }) {
  return [
    `You are reviewing a push to the branch "${branch}" of the project "${project}", before it leaves this server.`,
    `The commits: ${commits.map((c) => `"${c}"`).join(", ") || "(none listed)"}.`,
    "The full diff is on standard input. You can read the repository's files (Read, Grep, Glob) for context; the working tree may have moved on since these commits.",
    "Report only real defects a reviewer would block or flag: bugs, crashes, data loss, security holes, broken builds, leaked secrets, clear regressions. No style, naming or taste, no praise.",
    "Severity: high = it breaks something or is unsafe if it ships; medium = likely wrong in some case; low = worth a look.",
    "Give each finding the file and line in the new version, a one-line title and the concrete failure in the detail. An empty list is a fine answer.",
    truncated ? "The diff was cut short for size: say so in the summary, and don't guess about what you can't see." : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** What a diff touches: its files, and the lines it adds and removes (in its hunks, not its headers). */
export function diffStats(diff) {
  let files = 0, added = 0, removed = 0, inHunk = false;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      files++;
      inHunk = false;
    } else if (l.startsWith("@@")) inHunk = true;
    else if (inHunk && l.startsWith("+")) added++;
    else if (inHunk && l.startsWith("-")) removed++;
  }
  return { files, added, removed };
}

/**
 * What Claude is doing in a review, in a few words, from one block of its streamed answer (a file read, a search, its
 * own aside, the findings written up), paths shown from `repo`; null for what isn't worth showing.
 */
export function describeReviewStep(block, repo = "") {
  const rel = (p) => {
    const s = String(p ?? "");
    return repo && s.startsWith(`${repo}/`) ? s.slice(repo.length + 1) : s;
  };
  if (block?.type === "text") {
    const t = block.text?.trim();
    return t && !t.startsWith("{") && !t.startsWith("```") ? t.replace(/\s+/g, " ").slice(0, 200) : null;
  }
  if (block?.type !== "tool_use") return null;
  const a = block.input ?? {};
  switch (block.name) {
    case "Read":
      return `Reading ${rel(a.file_path) || "a file"}`;
    case "Grep":
      return `Searching for ${JSON.stringify(String(a.pattern ?? "").slice(0, 60))}${a.path && rel(a.path) !== repo ? ` in ${rel(a.path)}` : ""}`;
    case "Glob":
      return `Looking for ${String(a.pattern ?? "files").slice(0, 60)}`;
    case "StructuredOutput": {
      const n = Array.isArray(a.findings) ? a.findings.length : 0;
      return n ? `Writing up ${n} finding${n === 1 ? "" : "s"}` : "Writing up: nothing found";
    }
    default:
      return null;
  }
}

/**
 * How long a push may take when its review can run (the hook waits up to `timeoutSec` for a free review slot, then
 * gives Claude as long), with a minute to spare; without one, two minutes.
 */
export function pushBudgetMs(settings) {
  return settings?.enabled ? (2 * settings.timeoutSec + 60) * 1000 : 120_000;
}

// ── deepsec (https://deepsec.sh): a security scan of the changed files, alongside Claude's review ──

/** The files a push changed that deepsec looks at, at most `max` (each one is an investigation of its own). */
export function deepsecFiles(changed, skip, max = 25) {
  const out = changed.map((f) => f.trim()).filter((f) => f && !skip.some((g) => globToRegExp(g).test(f)));
  return { files: out.slice(0, max), of: out.length };
}

const DEEPSEC_SEVERITY = { CRITICAL: "high", HIGH: "high", MEDIUM: "medium", HIGH_BUG: "medium", BUG: "low", LOW: "low" };

/** How hard deepsec's agent thinks, from the review's effort. */
export const deepsecThinking = (effort) => (effort === "low" ? "low" : effort === "high" ? "high" : "medium");

/**
 * deepsec's findings from one run (`runId`), as the review's: from its file records (data/<project>/files/<path>.json),
 * the findings that run produced, a severity of ours (critical and high → high, medium and high-bug → medium, bug and
 * low → low), the fix after what's wrong, marked as deepsec's.
 */
export function deepsecFindings(records, runId) {
  const out = [];
  for (const r of records) {
    if (!r || !Array.isArray(r.findings)) continue;
    const ran = Array.isArray(r.analysisHistory) && r.analysisHistory.at(-1)?.runId === runId;
    for (const f of r.findings) {
      if (f.producedByRunId ? f.producedByRunId !== runId : !ran) continue;
      const detail = [String(f.description ?? "").trim(), f.recommendation ? `Fix: ${String(f.recommendation).trim()}` : "", f.confidence === "low" ? "(deepsec isn't sure of this one: low confidence.)" : ""];
      out.push({
        severity: DEEPSEC_SEVERITY[f.severity] ?? "low",
        file: r.filePath,
        ...(Array.isArray(f.lineNumbers) && f.lineNumbers.length ? { line: Math.min(...f.lineNumbers) } : {}),
        title: String(f.title ?? f.vulnSlug ?? "deepsec finding"),
        detail: detail.filter(Boolean).join("\n\n"),
        source: "deepsec",
      });
    }
  }
  return out.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
}

const ANSI = /\x1b\[[0-9;]*m/g;

/** The run deepsec's output names ("Run: <id>"), or null. */
export function deepsecRunId(output) {
  return /Run:\s+(\d{14}-[0-9a-f]+)/.exec(String(output).replace(ANSI, ""))?.[1] ?? null;
}

/** What deepsec is doing, from a line of its output, for the review's progress; null for what isn't worth showing. */
export function describeDeepsecLine(line) {
  const l = String(line).replace(ANSI, "").trim();
  let m;
  if ((m = /^tool:\s*(\w+):\s*(.+)$/.exec(l))) return `deepsec · ${m[1] === "Read" ? "reading" : m[1] === "Grep" ? "searching" : m[1] === "Bash" ? "running" : m[1].toLowerCase()} ${m[2].slice(0, 120)}`;
  if ((m = /^Investigation complete \(([\d.]+)s/.exec(l))) return `deepsec · a file done in ${Math.round(Number(m[1]))} s`;
  if ((m = /^Batch (\d+)\/(\d+) complete: .*?(\d+) findings?/.exec(l))) return `deepsec · batch ${m[1]} of ${m[2]} done: ${m[3]} finding${m[3] === "1" ? "" : "s"} so far`;
  if ((m = /^Scanning (\d+) file/.exec(l))) return `deepsec · scanning ${m[1]} file${m[1] === "1" ? "" : "s"}`;
  return null;
}
